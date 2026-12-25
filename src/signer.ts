import { requireSigningDomains, type DeploymentManifest, ESCROW_DEPLOYMENTS } from "./protocol/deployments.ts";
import { convert, insist, same, type SignItem, type TransferTyped } from "./protocol/protocol.ts";
import { address, isRecord, record } from "./protocol/validation.ts";
import type { Answer } from "./client.ts";
import type { components } from "./generated/api.ts";
import type { SignatureStore } from "./store.ts";

export type Hex = `0x${string}`;
export interface TypedDataRequest {
  domain: { name: string; version?: string; chainId: number; verifyingContract?: Hex };
  types: Record<string, { name: string; type: string }[]>;
  primaryType: string;
  message: Record<string, unknown>;
}

/** A request's `attestation`, for a signer holding the key apart from the app to check with `verifyAttestation`. */
export interface SignContext { attestation?: components["schemas"]["TakeAttestation"] | components["schemas"]["SetupAttestation"] }

/**
 * Whatever holds the key: a viem `LocalAccount` fits as is (paying from GMX also needs `sendTransaction`); a browser
 * wallet wraps its client. The SDK hands it only data its checks accepted.
 */
export interface Signer {
  readonly address: Hex;
  signMessage(request: { message: string }, context?: SignContext): Promise<Hex>;
  signTypedData(request: TypedDataRequest, context?: SignContext): Promise<Hex>;
  /**
   * Sends a transaction from `address`: calls `sent` with its hash once broadcast, resolves with it once mined, rejects if
   * refused or reverted. Needed for GMX funding, USDC conversion and wallet bridges; the owner pays gas.
   */
  sendTransaction?(request: { chainId: number; to: Hex; data: Hex }, sent?: (hash: Hex) => void | Promise<void>): Promise<Hex>;
  /**
   * Readies the wallet for `chainId` (e.g. switches network) before a short-lived request is issued or a bridge deposit
   * fenced. The function it may resolve with undoes it when nothing is signed or sent; it must be a no-op if already undone.
   */
  prepare?(chainId: number): Promise<(() => void) | void>;
}
/** Thrown by a signer that knows a transaction was never broadcast: the SDK reports it unsent, as a wallet refusal. */
export class TransactionNotSent extends Error {
  override readonly name = "TransactionNotSent";
}

/** A quote key that may sign elsewhere (`Quoter.prepareLines`). */
export type QuoteSigner = Pick<Signer, "address"> & Partial<Pick<Signer, "signTypedData">>;

/** Wallet payload: omit EIP712Domain from types and Polymarket op metadata; include a contract only when the domain has one. */
export function typedDataRequest(typed: TransferTyped): TypedDataRequest {
  const { EIP712Domain: _, ...types } = typed.types;
  const { domain } = typed;
  return {
    domain: "verifyingContract" in domain ? { ...domain, verifyingContract: address(domain.verifyingContract) } : domain,
    types,
    primaryType: typed.primaryType,
    message: record(convert(types, typed.primaryType, typed.message)),
  };
}

export async function signTyped(signer: Partial<Pick<Signer, "signTypedData">>, typed: TransferTyped, context?: SignContext): Promise<Hex> {
  insist(signer.signTypedData, "This signer cannot sign typed data");
  return context?.attestation ? signer.signTypedData(typedDataRequest(typed), context) : signer.signTypedData(typedDataRequest(typed));
}

export const signText = (signer: Pick<Signer, "signMessage">, message: string, context?: SignContext): Promise<Hex> =>
  context ? signer.signMessage({ message }, context) : signer.signMessage({ message });

/**
 * Called after validation, before new signatures; throwing aborts signing. Stored signatures bypass it.
 * Grouped routes are shown whole first, then each unsigned request with `route: true`.
 */
export type Signing =
  | { kind: "take"; input: components["schemas"]["TakeInput"]; prepared: Answer<"postTake">; route?: true }
  | { kind: "withdrawal"; venue: string; destination: string; amount: bigint; typed: TransferTyped; route?: true }
  | { kind: "setup"; venue: string; step: Answer<"postVenueSetupStep"> }
  | { kind: "conversion"; step: "approve" | "convert"; amount: bigint; minOut: bigint }
  /** A transaction, not a signature: GMX Account funds to the signer's own address on Arbitrum. */
  | { kind: "transfer_out"; venue: "gmx"; amount: bigint }
  /** `signed`: what a resumed route already signed, never asked again. */
  | { kind: "route"; preparation: Answer<"prepareGroupedRoute">; second: Answer<"getTransfer">; signed: { first: boolean; withdrawal: boolean; second: boolean } }
  /** A checked external bridge's HyperCore signatures, or a wallet's approval or deposit. `venue`: where the funds leave, `wallet` on a chain without one (`bridge.from.chain_id` names it). */
  | { kind: "bridge"; step: "sign" | "approve" | "deposit"; venue: string; bridge: components["schemas"]["Bridge"]; /** `sign`: the nonce mapping is already signed, only the send remains. */ mapped?: true };
export type BeforeSigning = (signing: Signing) => void | Promise<void>;

export const attested = (item: object): SignContext | undefined => {
  const attestation = "attestation" in item ? item.attestation : undefined;
  return isProof(attestation) ? { attestation } : undefined;
};
const isProof = (value: unknown): value is NonNullable<SignContext["attestation"]> => isRecord(value) && typeof value.signature === "string";

/** An item as recovery compares it: without its attestation, which changes whenever LaMarge signs it again. */
export const withoutAttestation = (items: unknown): unknown =>
  Array.isArray(items) ? items.map((item: unknown) => isRecord(item) ? (({ attestation: _, ...rest }) => rest)(item) : item) : items;

export interface SignedItem { kind: string; fill_id?: string; signature: Hex }

export const signedItem = (item: { kind: string; fill_id?: string | undefined }, signature: Hex): SignedItem =>
  ({ kind: item.kind, ...(item.fill_id === undefined ? {} : { fill_id: item.fill_id }), signature });

/** A checked bundle, signed item by item once every domain is a pinned deployment. */
export async function signItems(signer: QuoteSigner, items: readonly SignItem[], manifest: DeploymentManifest = ESCROW_DEPLOYMENTS): Promise<SignedItem[]> {
  requireSigningDomains(items, manifest);
  insist(items.every(item => same(item.signer, signer.address)), "This key cannot sign for a different linked account");
  insist(signer.signTypedData, "Prepare unsigned and submit the collected contract signature");
  const signed: SignedItem[] = [];
  for (const item of items) signed.push(signedItem(item, await signTyped(signer, item.typed_data, attested(item))));
  return signed;
}

function caused(error: unknown, test: (error: Record<string, unknown>) => boolean): boolean {
  const seen = new Set<unknown>();
  while (isRecord(error) && !seen.has(error)) {
    if (test(error)) return true;
    seen.add(error);
    error = error.cause;
  }
  return false;
}

/** Only an explicit wallet refusal proves the prompt sent nothing; transport errors do not. */
const walletRefused = (error: unknown) => caused(error, cause => cause.code === 4001);
export const notSent = (error: unknown) => caused(error, cause => cause instanceof TransactionNotSent);

/** Sends `transaction`, handing `sent` its hash once broadcast and once mined; `refused` runs only if certainly never broadcast. */
export async function sendJournalled(signer: Signer, transaction: { chainId: number; to: Hex; data: Hex },
  sent: (hash: Hex) => void | Promise<void>, refused: () => void | Promise<void>): Promise<void> {
  insist(signer.sendTransaction, "This wallet cannot send transactions");
  let broadcast = false;
  const seen = async (hash: Hex) => { broadcast = true; await sent(hash); };
  try {
    await seen(await signer.sendTransaction(transaction, seen));
  } catch (error) {
    if (!broadcast && (walletRefused(error) || notSent(error))) await refused();
    throw error;
  }
}

/** An approval journalled under `key` before it is sent, then its hash; forgotten only if certainly never broadcast. */
export async function sendApproval(signer: Signer, store: SignatureStore, key: string, transaction: { chainId: number; to: Hex; data: Hex }): Promise<void> {
  await store.save(key, true);
  await sendJournalled(signer, transaction, hash => store.save(key, hash), () => store.delete(key));
}
