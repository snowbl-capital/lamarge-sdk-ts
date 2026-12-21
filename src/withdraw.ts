import { LaMargeError, type Client } from "./client.ts";
import type { components } from "./generated/api.ts";
import { checkPaymentRefund, checkRefundLocks, type EscrowLock } from "./protocol/consents.ts";
import { ASTER_CHAIN_ID, ASTER_WITHDRAW_CHAINS, asterWithdrawalEnvelope, CHAINS, checkAsterRequest, checkTransfer, differs, insist, isOpTyped, isPinnedEscrow, readVenueTransfer, same, signedAt, type Dex, type TransferTyped } from "./protocol/protocol.ts";
import { address, array, hex, record, required } from "./protocol/validation.ts";
import { signItems, signTyped, type BeforeSigning, type Hex, type Signer } from "./signer.ts";
import { exclusive, memoryStore, transferTypedData, type SignatureStore } from "./store.ts";

export type Withdrawal = components["schemas"]["Withdrawal"];

/** `asterChain`: the chain id an Aster withdrawal was asked to go to, BSC by default. */
export async function signWithdrawal(signer: Signer, typed: TransferTyped, venue: string, destination: string, amount: bigint, at: number, beforeSigning?: BeforeSigning, send = false, dex?: Dex, asterChain?: number): Promise<Hex> {
  checkTransfer(typed, venue, signer.address, destination, amount, send, at, dex, asterChain);
  await beforeSigning?.({ kind: "withdrawal", venue, destination, amount, typed });
  return signTyped(signer, typed);
}

/**
 * Stores a withdrawal's signature under `key` before its first submission and submits it again after a restart
 * (`resumed`), checked at its own signing time. The caller deletes the record.
 */
export async function submitWithdrawal(options: {
  key: string; context?: Record<string, unknown>; venue: string; signer: Signer; destination: string; amount: bigint; store: SignatureStore; signal?: AbortSignal | undefined;
  prepare: () => Promise<TransferTyped>; submit: (typed: TransferTyped, signature: `0x${string}`, resumed: boolean) => Promise<Withdrawal>; beforeSigning?: BeforeSigning | undefined;
  now?: (() => number) | undefined; send?: boolean | undefined; dex?: Dex; asterChain?: number | undefined;
}): Promise<{ result: Withdrawal; saved: Record<string, unknown> }> {
  const { key, venue, signer, destination, amount, store, signal, send = false, dex, asterChain } = options;
  const stored: unknown = await store.load(key);
  let saved = stored === undefined || record(stored).typed === undefined ? undefined : { typed: transferTypedData(record(stored).typed), signature: hex(record(stored).signature) };
  const resumed = saved !== undefined;
  if (!saved) {
    const typed = await options.prepare();
    saved = { typed, signature: await signWithdrawal(signer, typed, venue, destination, amount, (options.now ?? Date.now)() / 1000, options.beforeSigning, send, dex, asterChain) };
    signal?.throwIfAborted();
    await store.save(key, { ...options.context, ...saved });
  }
  checkTransfer(saved.typed, venue, signer.address, destination, amount, send, signedAt(saved.typed), dex, asterChain);
  const kept = { ...options.context, ...saved };
  return { result: await options.submit(saved.typed, saved.signature, resumed), saved: kept };
}

function withdrawalOf(value: unknown): Withdrawal {
  const row = record(value);
  const text = (name: string) => { const field = row[name]; insist(typeof field === "string", "Unreadable stored withdrawal"); return field; };
  const optional = (name: string) => row[name] === null ? null : text(name);
  return { id: text("id"), venue: text("venue"), kind: text("kind"), amount: text("amount"), destination: text("destination"), from_dex: row.from_dex === "xyz" ? "xyz" : null, state: text("state"),
    venue_ref: optional("venue_ref"), error: optional("error"), created_at: text("created_at"), relayed_at: optional("relayed_at") };
}

const FINAL = new Set(["relayed", "refused"]);

/** A refusal that leaves the withdrawal's signature unusable: the same id is never submitted again. */
export const withdrawalRefused = (error: unknown): error is LaMargeError =>
  error instanceof LaMargeError && (error.code === "VENUE_REJECTED" || error.code === "WITHDRAWAL_EXPIRED");

/** Marks withdrawal journal `key` refused for `reason`, keeping what it holds. */
export async function markRefused(store: SignatureStore, key: string, reason: string): Promise<void> {
  await store.save(key, { ...record(await store.load(key) ?? {}), refused: reason });
}

export interface WithdrawalRequest {
  /** Persist it before the first call: the same id finds this withdrawal again, never a second one. */
  id: string;
  venue: string;
  amount: bigint;
  /** `signer`, the linked address; `wallet`, its venue wallet; `account`, a send to `recipient`. */
  to: "wallet" | "signer" | "account";
  /** With `to: "account"`: another account on the same venue. On Polymarket, its Perps owner (signer) address. */
  recipient?: string;
  /** `xyz`: a standard Hyperliquid account pays from trade.xyz, not perps. */
  dex?: "xyz" | undefined;
  /** The move this withdrawal to the signer feeds a bridge for. */
  move_id?: string | undefined;
  /** Aster withdrawal to signer only: a chain of `GET /v1/withdrawals/chains` (56, 42161, 1), each with its own limit and fee; BSC by default. */
  chain_id?: number | undefined;
  /** Aster withdrawal to signer only: the highest fee accepted on top of `amount`; a higher one is never signed. */
  max_fee?: bigint | undefined;
}

/**
 * Withdraws exactly `amount` from the signer's Hyperliquid, Polymarket or Aster account, or with `to: "account"` sends it to
 * `recipient` there. Running the same request again with the same `store` returns the outcome or resubmits the same
 * signature; after a refusal use a new id. Aster charges its fee on top and also needs the envelope signed.
 */
export async function withdraw(client: Client, signer: Signer, request: WithdrawalRequest,
  options: { store?: SignatureStore | undefined; signal?: AbortSignal | undefined; beforeSigning?: BeforeSigning | undefined; now?: (() => number) | undefined } = {}): Promise<Withdrawal> {
  const { id, venue, amount, to, dex, move_id, chain_id, max_fee } = request;
  const { store = memoryStore(), signal } = options;
  const send = to === "account";
  insist(venue === "hyperliquid" || venue === "polymarket" || venue === "aster" && to !== "wallet", `Withdrawals from ${venue} are not supported here`);
  insist(chain_id === undefined || venue === "aster" && to === "signer", "chain_id applies only to an Aster withdrawal to signer");
  insist(chain_id === undefined || ASTER_WITHDRAW_CHAINS[chain_id] !== undefined, `Aster does not withdraw to chain ${String(chain_id)}`);
  insist(max_fee === undefined || venue === "aster" && to === "signer" && max_fee >= 0n, "max_fee applies only to an Aster withdrawal to signer");
  const asterChain = venue === "aster" && !send ? chain_id ?? ASTER_CHAIN_ID : undefined;
  insist(send === (request.recipient !== undefined), "recipient is required with to: account, and only then");
  insist(!send || !same(request.recipient, signer.address), "A send goes to another account");
  insist(!dex || venue === "hyperliquid", "dex applies only to Hyperliquid");
  const key = `withdrawal:${id}`;
  return exclusive(store, key, async () => {
    const context = { venue, amount: amount.toString(), to, signer: signer.address.toLowerCase(), ...(to === "account" ? { recipient: required(request.recipient).toLowerCase() } : {}), ...(dex ? { dex } : {}), ...(move_id ? { move_id } : {}), ...(asterChain === undefined ? {} : { chain_id: asterChain }),
      ...(max_fee === undefined ? {} : { max_fee: max_fee.toString() }) };
    const stored: unknown = await store.load(key);
    if (stored !== undefined) {
      const known = record(stored);
      insist(Object.entries(context).every(([name, value]) => known[name] === value), `Withdrawal ${id} names another withdrawal`);
      if (typeof known.refused === "string") throw new Error(`Withdrawal ${id} was refused (${known.refused}); use a new id`);
      const outcome = known.result === undefined ? undefined : withdrawalOf(known.result);
      if (outcome && FINAL.has(outcome.state)) return outcome;
    }
    const balance = (await client.call("getBalances", { signal })).find(row => row.venue === venue);
    insist(balance && same(balance.address, signer.address), "Linked account changed; refresh before signing");
    const destination = required(to === "account" ? request.recipient : to === "wallet" ? balance.venue_wallet : signer.address, "No linked destination wallet");
    const body = { venue, amount: amount.toString(), to, ...(to === "account" ? { recipient: destination } : {}), ...(dex ? { dex } : {}), ...(asterChain === undefined ? {} : { chain_id: asterChain }) };
    const post = (typed: TransferTyped, signature: Hex, envelope?: { signer: string; nonce: string; signature: string }) =>
      client.call("postWithdrawal", { body: { venue, typed_data: typed, signature, ...(envelope ? { envelope } : {}), ...(move_id ? { move_id } : {}) }, signal, retry: true });
    try {
      const { result, saved } = await submitWithdrawal({
        key, context, venue, signer, destination, amount, store, signal, beforeSigning: options.beforeSigning, now: options.now, send, dex, asterChain,
        prepare: async () => {
          const typed = transferTypedData((await client.call("postWithdrawalPrepare", { body, signal })).typed_data);
          if (max_fee !== undefined) {
            const read = readVenueTransfer(typed, venue);
            insist(read.cost - read.amount <= max_fee, differs("fee"));
          }
          return typed;
        },
        submit: async (typed, signature, resumed) => {
          if (asterChain === undefined) return post(typed, signature);
          // A resumed withdrawal may already be recorded: only one the server has not seen needs a fresh envelope.
          if (resumed) {
            try { return await post(typed, signature); } catch (error) {
              if (!(error instanceof LaMargeError && error.code === "VALIDATION_ERROR" && /envelope/.test(error.message))) throw error;
            }
          }
          insist(!isOpTyped(typed), "Unsupported signing request");
          const nonce = String(BigInt(Math.floor((options.now ?? Date.now)())) * 1000n);
          const envelope = asterWithdrawalEnvelope(typed, signature, nonce);
          checkAsterRequest(envelope, asterChain);
          await options.beforeSigning?.({ kind: "withdrawal", venue, destination, amount, typed: envelope });
          return post(typed, signature, { signer: signer.address, nonce, signature: await signTyped(signer, envelope) });
        },
      });
      await store.save(key, { ...saved, result });
      return result;
    } catch (error) {
      if (withdrawalRefused(error)) await markRefused(store, key, error.code);
      throw error;
    }
  });
}

export type ChainReaders = Record<number, { readContract(request: { address: `0x${string}`; abi: readonly unknown[]; functionName: string; args: readonly unknown[]; blockTag?: "finalized" | "latest" }): Promise<unknown> }>;

const LOCKS = [{ type: "function", name: "locks", stateMutability: "view",
  inputs: [{ name: "owner", type: "address" }, { name: "offerId", type: "bytes32" }, { name: "swapId", type: "bytes32" }],
  outputs: [{ name: "amount", type: "uint256" }, { name: "hashlock", type: "bytes32" }, { name: "recipient", type: "address" }, { name: "refundAt", type: "uint64" }, { name: "state", type: "uint8" }, { name: "dex", type: "uint32" }] }] as const;
const DIGEST = [{ type: "function", name: "refundPaymentDigest", stateMutability: "view",
  inputs: [{ name: "consent", type: "tuple", components: [{ name: "payer", type: "address" }, { name: "swapId", type: "bytes32" }, { name: "deadline", type: "uint256" }] }],
  outputs: [{ type: "bytes32" }] }] as const;
const ZERO = `0x${"0".repeat(64)}` as const;

function lockOf(value: unknown): EscrowLock {
  const fields = array(value);
  insist(fields.length === 6, "Unreadable escrow lock");
  const [amount, hashlock, recipient, refundAt, state, dex] = fields;
  insist(typeof amount === "bigint" && typeof hashlock === "string" && typeof recipient === "string" && typeof refundAt === "bigint" && typeof state === "number" && typeof dex === "number", "Unreadable escrow lock");
  return [amount, hashlock, recipient, refundAt, state, dex];
}

export type RefundFill = Pick<components["schemas"]["Fill"], "id" | "role" | "maker_leg" | "payment_leg" | "t2" | "from_venue" | "to_venue" | "maker_recipient"
  | "maker_owner" | "payer" | "swap_id" | "order_id" | "amount_in" | "hashlock" | "deliver_by" | "delivery_hash">;

/** Read the payment at the block LaMarge acts on from the pinned escrow and require its consent ABI before an in-venue refund. */
export async function checkEscrowLocks(fill: RefundFill, deadline: number, readers: ChainReaders, escrows: Readonly<Record<string, string | undefined>>): Promise<void> {
  const reader = (venue: string) => required(readers[required(CHAINS[venue], "Unknown venue").id], `No reader for ${venue}'s chain`);
  const escrow = (venue: string) => {
    const named = escrows[venue];
    insist(isPinnedEscrow(venue, named), "API deployment differs from the reviewed deployment");
    return address(named);
  };
  // At the block LaMarge acts on: Arbitrum's escrow acts at its head, the others at finality.
  const blockTag = fill.from_venue === "gmx" ? "latest" : "finalized";
  const [payment] = await Promise.all([
    reader(fill.from_venue).readContract({ address: escrow(fill.from_venue), abi: LOCKS, functionName: "locks", args: [address(fill.payer), ZERO, hex(fill.swap_id)], blockTag }),
    reader(fill.from_venue).readContract({ address: escrow(fill.from_venue), abi: DIGEST, functionName: "refundPaymentDigest", args: [{ payer: address(fill.payer), swapId: hex(fill.swap_id), deadline: BigInt(deadline) }] }),
  ]);
  checkRefundLocks(fill, lockOf(payment));
}

/** As the maker of a fill abandoned inside its venue, refunds the taker's locked payment before `t2`. Needs a reader of the paying chain. */
export async function refundPayment(client: Client, signer: Signer, fill: RefundFill, readers: ChainReaders, signal?: AbortSignal): Promise<void> {
  const prepared = await client.call("preparePaymentRefund", { path: { id: fill.id }, signal });
  checkPaymentRefund(fill, prepared);
  const escrows = { [fill.from_venue]: required(prepared.to_sign[0]).typed_data.domain.verifyingContract };
  await checkEscrowLocks(fill, prepared.deadline, readers, escrows);
  const [signed] = await signItems(signer, prepared.to_sign);
  await checkEscrowLocks(fill, prepared.deadline, readers, escrows);
  await client.call("submitPaymentRefund", { path: { id: fill.id }, body: { deadline: prepared.deadline, signature: required(signed).signature }, signal, retry: true });
}
