import { LaMargeError, type Answer, type Client } from "./client.ts";
import type { components } from "./generated/api.ts";
import { checkAsterTakeIntent, checkLighterTakeIntent, checkMinimumReceived, checkTakeIntent, signableUntil, takePaymentKind, toWallet } from "./protocol/intents.ts";
import { COLLATERAL_ROUTE, lighterAccountOwner, transferMessage, USDC_ASSET } from "./protocol/lighter.ts";
import { ASTER_TRANSFER_CHAIN_ID, asterTransfer, AT_ONCE_SEND_MARGIN_SECONDS, AT_ONCE_SIGNING_SECONDS, checkAsterRequest, insist, ROUTE_PAY_WINDOW_SECONDS, same, type Dex, type Typed } from "./protocol/protocol.ts";
import { fromHex, isAddress, isRecord, record, required } from "./protocol/validation.ts";
import { MAX_PARTS } from "./book.ts";
import { attested, signedItem, signItems, signText, signTyped, withoutAttestation, type BeforeSigning, type SignedItem, type Signer } from "./signer.ts";
import { canonical, memoryStore, signedItems, type SignatureStore } from "./store.ts";
import { readWalletFunding } from "./wallet.ts";
import { signWithdrawal } from "./withdraw.ts";

export type Fill = Answer<"getFills">[number];
export type TakeInput = components["schemas"]["TakeInput"];
export type Balance = Answer<"getBalances">[number];
type Prepared = Answer<"postTake">;
type Item = Prepared["to_sign"][number];
type LighterItem = components["schemas"]["LighterTransferItem"];
type AsterItem = components["schemas"]["AsterTransferItem"];
// Kinds are open strings, so the union narrows through these guards.
const isLighter = (item: Item): item is LighterItem => item.kind === "lighter_transfer";
const isAster = (item: Item): item is AsterItem => item.kind === "aster_transfer";
export const takeKey = (id: string) => `take:${id}`;
/** Epoch seconds: the server's submission cutoff for a take signed with its withdrawal. */
export const atOnceCutoff = (prepared: Prepared) => signableUntil(prepared) - AT_ONCE_SEND_MARGIN_SECONDS;
export const signableAtOnce = (prepared: Prepared, at: number) => atOnceCutoff(prepared) - AT_ONCE_SIGNING_SECONDS > at;

export interface TakeOptions {
  store?: SignatureStore | undefined;
  signal?: AbortSignal | undefined;
  /** A fresh read of the taker's balances, when the caller already has one. */
  balances?: Balance[] | undefined;
  /** A take prepared earlier, to sign and submit. */
  prepared?: Prepared | undefined;
  /** The account that must receive on `input.to`; the linked one otherwise, or with a wallet destination `input.recipient`. */
  recipient?: string | undefined;
  /** Runs on the checked payment before it is first signed, never before submitting a stored one: a check that throws stops the take. */
  beforeSigning?: BeforeSigning | undefined;
  /** The clock the payment's windows are checked against, in milliseconds. */
  now?: (() => number) | undefined;
  /** Runs the whole take inside it, from preparing to submitting: a lock other processes or browser tabs share, so none abandons a take still being signed. */
  lock?: (<T>(run: () => Promise<T>) => Promise<T>) | undefined;
  /** A transfer's prepared withdrawal the take was prepared against: signed before the payment, to the signer, and submitted with it. */
  withdrawal?: { amount: string; typed_data: Typed; dex?: Dex } | undefined;
}

/** How a payment is checked and signed: at `at` seconds, `payWindow` its longest window, `route` when it is part of a
 * route signed at once; `now`, in seconds, for a request issued again right before it is signed. */
interface PaymentOptions { at: number; now?: (() => number) | undefined; signal?: AbortSignal | undefined; before?: BeforeSigning | undefined; payWindow?: number | undefined; route?: boolean | undefined }

/** Issuing the Aster request again had no readable answer: LaMarge may have issued it. Nothing was signed; signing
 * again recovers the request LaMarge holds, so what was already signed is kept for it. */
export class AsterRequestUncertain extends Error { override name = "AsterRequestUncertain"; }
const CHANGED = "The take's Aster request changed meanwhile; review the take again";

/**
 * The take's Aster request issued again by LaMarge, from the one held: a superseded one (a lost answer, another
 * tab) is answered with the current one, issued again once. Another change meanwhile is a conflict, never signed.
 */
async function reissuedAster(client: Client, prepared: Prepared, held: AsterItem, signal?: AbortSignal): Promise<Prepared> {
  // Retried as the held nonce makes it a compare-and-set: a repeat after a lost answer only recovers the current request.
  const uncertain = (cause?: unknown) => new AsterRequestUncertain("The Aster request could not be issued again; try again", { cause });
  const call = async (nonce: number) => {
    let answer: Answer<"reissueAsterRequest">;
    try { answer = await client.call("reissueAsterRequest", { path: { id: prepared.take.id }, body: { nonce }, signal, retry: true }); } catch (error) {
      // Only LaMarge's refusal is definitive; no answer, or an unreadable one, may hide a request issued.
      if (error instanceof LaMargeError && error.status >= 400 && error.status < 500 && error.status !== 429) throw error;
      throw uncertain(error);
    }
    // An unreadable body reads as null: what it answered is unknown.
    const read: unknown = answer;
    if (!isRecord(read) || typeof read.matched !== "boolean" || !Array.isArray(read.to_sign) || !isRecord(read.take)) throw uncertain();
    return answer;
  };
  // In microseconds, exactly as the request carries it.
  const nonceOf = (item: AsterItem) => Number(required(/(?:^|&)nonce=(\d{16})(?:&|$)/.exec(asterTransfer(item.typed_data).msg))[1]);
  let answer = await call(nonceOf(held));
  if (!answer.matched) {
    const current = required(answer.to_sign[0]);
    insist(isAster(current), CHANGED);
    answer = await call(nonceOf(current));
  }
  insist(answer.matched && answer.take.id === prepared.take.id, CHANGED);
  const { matched: _, ...fresh } = answer;
  return fresh;
}

/** The take's signatures, and the take as they sign it: an Aster request issued again replaces the prepared one. */
export async function signPayment(client: Client, prepared: Prepared, input: TakeInput, signer: Signer, payer: Pick<Balance, "address" | "venue_wallet">, recipient: string, options: PaymentOptions): Promise<{ signed: SignedItem[]; prepared: Prepared }> {
  const { take, to_sign } = prepared;
  const { at, signal, before } = options;
  insist((take.funding ?? "venue") === (input.funding ?? "venue") && take.fills.every(fill => (fill.funding ?? "venue") === (input.funding ?? "venue")), "Take funding changed");
  const checked = async () => {
    if (input.funding === "wallet") {
      const funds = await readWalletFunding(client, input.from, payer.address, at * 1000, signal, take.id);
      insist(BigInt(funds.spendable_wallet) + BigInt(funds.spendable_available) >= BigInt(input.amount_in), "Wallet funds do not cover the take");
    }
    await before?.({ kind: "take", input, prepared, ...(options.route ? { route: true as const } : {}) }); };
  insist(to_sign.every(entry => entry.kind === takePaymentKind(input.from)), "The signing request differs from the take's venue");
  checkMinimumReceived(take, input);
  const item = required(to_sign[0]);
  // A Lighter account is an index: Lighter itself says whose it is, LaMarge's record of it doesn't.
  if (input.to === "lighter") {
    const [index, ...others] = new Set(take.fills.map(fill => fill.delivery_to));
    insist(others.length === 0 && typeof index === "string" && /^\d+$/.test(index) && same(await lighterAccountOwner(Number(index), signal, client.fetch), recipient), "The take delivers to another account than yours");
  }
  if (isLighter(item)) {
    checkLighterTakeIntent(to_sign, take.fills, input, payer.address, recipient, Number(payer.venue_wallet), at);
    const terms = item.typed_data;
    const [maker, own] = await Promise.all([lighterAccountOwner(terms.to_account_index, signal, client.fetch), lighterAccountOwner(terms.from_account_index, signal, client.fetch)]);
    insist(same(maker, required(take.fills[0]).maker_recipient), "The Lighter transfer pays another account than the maker's");
    insist(same(own, payer.address), "The Lighter transfer pays from another account than yours");
    const message = transferMessage({
      from: terms.from_account_index, apiKey: terms.api_key_index, to: terms.to_account_index, asset: USDC_ASSET, fromRoute: COLLATERAL_ROUTE, toRoute: COLLATERAL_ROUTE,
      amount: BigInt(terms.amount), fee: BigInt(terms.usdc_fee), memo: fromHex(terms.memo), expiredAt: 0, nonce: terms.nonce,
    });
    await checked();
    return { signed: [signedItem(item, await signText(signer, message, attested(item)))], prepared };
  }
  if (isAster(item) && prepared.aster_reissue) {
    // The request's life starts once issued: review and the wallet's network come first, then it is issued and signed.
    await checked();
    const undo = await signer.prepare?.(ASTER_TRANSFER_CHAIN_ID);
    let signed = false;
    try {
      const fresh = await reissuedAster(client, prepared, item, signal);
      const issued = required(fresh.to_sign[0]);
      insist(fresh.to_sign.length === 1 && isAster(issued), "The signing request differs from the take's venue");
      checkMinimumReceived(fresh.take, input);
      checkAsterTakeIntent(fresh.to_sign, fresh.take.fills, input, payer.address, recipient, options.now?.() ?? Date.now() / 1000);
      checkAsterRequest(issued.typed_data, ASTER_TRANSFER_CHAIN_ID);
      signal?.throwIfAborted();
      const signature = await signTyped(signer, issued.typed_data, attested(issued));
      signed = true;
      return { signed: [signedItem(issued, signature)], prepared: fresh };
    } finally {
      // Unsigned for any reason, the preparation is undone; a wallet request that undid it already makes this nothing.
      if (!signed && undo) undo();
    }
  }
  if (isAster(item)) {
    checkAsterTakeIntent(to_sign, take.fills, input, payer.address, recipient, at);
    checkAsterRequest(item.typed_data, ASTER_TRANSFER_CHAIN_ID);
    await checked();
    return { signed: [signedItem(item, await signTyped(signer, item.typed_data, attested(item)))], prepared };
  }
  const typed = to_sign.filter((entry): entry is Exclude<Item, LighterItem | AsterItem> => !isLighter(entry) && !isAster(entry));
  checkTakeIntent(typed, take.fills, input, payer.address, recipient, at, options.payWindow);
  await checked();
  return { signed: await signItems(signer, typed), prepared };
}

/** Validate before signing; persist before submission so restarts replay identical bytes. `signer` must pay on `input.from`. */
export async function take(client: Client, signer: Signer, input: TakeInput, options: TakeOptions = {}): Promise<Fill[]> {
  const { lock, ...unlocked } = options;
  if (lock) return lock(() => take(client, signer, input, unlocked));
  const { store = memoryStore(), signal, withdrawal } = options;
  input = { ...input, max_parts: input.max_parts ?? MAX_PARTS };
  insist(input.funding !== "wallet" || !withdrawal, "Wallet funding cannot withdraw from a venue");
  insist(!withdrawal || BigInt(withdrawal.amount) > 0n && BigInt(withdrawal.amount) <= BigInt(input.amount_in), "The withdrawal differs from the take it funds");
  // A wallet delivery goes to the address the take names: no account on `to` is read or needed.
  const wallet = toWallet(input);
  insist(!wallet || isAddress(input.recipient), "Invalid recipient");
  const balances = options.balances ?? await client.call("getBalances", { signal });
  const payer = input.funding === "wallet" ? { address: input.payer ?? signer.address, venue_wallet: null } : balances.find(balance => balance.venue === input.from);
  const recipient = wallet ? input.recipient : balances.find(balance => balance.venue === input.to)?.address;
  insist(payer && recipient, wallet ? "Link the paying venue first" : "Link both venues first");
  insist(options.recipient === undefined || same(recipient, options.recipient), "Linked account changed; review the transfer again");
  insist(same(payer.address, signer.address), "The signer is not the account paying on this venue");
  // Retried as its client id makes it idempotent: a payment it waits for is soon signed or settled.
  const prepared = options.prepared ?? await client.call("postTake", { body: input, signal, retry: true });
  const { take: reserved, to_sign } = prepared;
  if (!to_sign.length || input.transfer_intent_id && reserved.fills.some(fill => !["PREPARED", "RESERVED"].includes(fill.state))) return reserved.fills;
  const key = takeKey(reserved.id);
  // Kept with the request it signs: the same signature never goes with another request.
  const loaded: unknown = await store.load(key);
  const kept = loaded === undefined ? undefined : record(loaded);
  let signatures = signedItems(kept?.items);
  if (signatures && kept) insist(canonical(withoutAttestation(kept.to_sign)) === canonical(withoutAttestation(to_sign)) && canonical(kept.withdrawal) === canonical(withdrawal?.typed_data), "The take's payment differs from the one already signed");
  if (!signatures) {
    try {
      // Each request is checked at its own signing time: a wallet may hold the first one open.
      const at = () => (options.now ?? Date.now)() / 1000;
      const inTime = () => insist(!withdrawal || signableAtOnce(prepared, at()), "Too little time is left to sign the take");
      inTime();
      const moved = withdrawal && await signWithdrawal(signer, withdrawal.typed_data, input.from, signer.address, BigInt(withdrawal.amount), at(), options.beforeSigning, false, withdrawal.dex);
      inTime();
      const paid = await signPayment(client, prepared, input, signer, payer, recipient, { at: at(), now: at, signal, before: options.beforeSigning, payWindow: withdrawal ? ROUTE_PAY_WINDOW_SECONDS : undefined });
      signatures = moved ? [...paid.signed, { kind: "margin_move", signature: moved }] : paid.signed;
      signal?.throwIfAborted();
      // Kept with the request it signed, the one issued again if it was.
      await store.save(key, { items: signatures, to_sign: paid.prepared.to_sign, ...withdrawal ? { withdrawal: withdrawal.typed_data } : {} });
    } catch (error) {
      // A transfer's own recovery decides what happens to its reservation, except one made for these signatures alone.
      if (!input.transfer_intent_id || withdrawal) await client.call("deleteTake", { path: { id: reserved.id } }).catch(() => null);
      throw error;
    }
  }
  try {
    const { fills } = await client.call("postTakeSignatures", { path: { id: reserved.id }, body: { signatures }, signal, retry: true });
    // Kept until the answer reads as one: a lost or unreadable answer leaves the signature to submit again.
    insist(Array.isArray(fills), "Unreadable answer to the payment");
    await store.delete(key);
    return fills;
  } catch (error) {
    // Expired: none of its signatures was accepted, so they can never be used.
    if (error instanceof LaMargeError && error.code === "TAKE_EXPIRED") await store.delete(key);
    throw error;
  }
}
