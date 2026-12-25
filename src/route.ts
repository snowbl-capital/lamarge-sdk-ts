import { conversionInput, type ConversionInput } from "./conversion.ts";
import { requireWalletFunding } from "./wallet.ts";
import { wait, type Client } from "./client.ts";
import { fresh, prefunded } from "./funds.ts";
import { CHAINS, FINAL_FILL_STATES, groupable, insist, OWNER_WITHDRAWS, same, venueStep, VENUE_SETTLED } from "./protocol/protocol.ts";
import { destined, destinationOf, toWallet, type Destination } from "./protocol/intents.ts";
import { required } from "./protocol/validation.ts";
import { MAX_PARTS } from "./book.ts";
import type { Signer } from "./signer.ts";
import type { Fill } from "./take.ts";
import { consent, fundingSource, replacement, sendsFrom, transfer, TransferPending, unsignedReservation, type Funding, type TransferIntent, type TransferOptions, type TransferStage } from "./transfer.ts";
import { RouteAbandoned, signRoute } from "./grouped.ts";

export interface RouteRequest {
  /** Persist it before the first call: the first transfer goes under it, the second under it and `.2`. */
  client_transfer_id: string;
  from: string;
  via: string;
  to: string;
  amount_in: string;
  min_out: string;
  /** The second take as planned: what it pays on `via`, the least it delivers on `to`, and its highest taker fee. */
  then: { amount_in: string; min_out: string; max_fee_bps?: number | undefined };
  /** As `TransferRequest.recipient`, on `to`. On `via`, the signer (or `RouteOptions.viaSigner`) receives and pays. */
  recipient: string;
  /** As `TransferRequest.destination`, for the second take; the first always delivers into the account on `via`. */
  destination?: Destination | undefined;
  /** The first take's highest taker fee, in basis points; omitted: none. */
  max_fee_bps?: number | undefined;
  /** How the first transfer pays; the second pays from the account on `via`. */
  funding: Funding;
  conversion?: ConversionInput | undefined;
  /** `xyz`: a standard Hyperliquid account's first withdrawal leaves trade.xyz. */
  from_dex?: "xyz" | undefined;
  transfer_id?: string | undefined;
  /** The second transfer, as `onIntent` last named it. */
  then_transfer_id?: string | undefined;
  /** The move the route is LaMarge's part of. */
  move_id?: string | undefined;
}

/** `settling`: a route signed at once runs to its end, nothing left to sign. */
export type RouteStage = TransferStage | "relaying" | "continuing" | "settling";

export type RouteOptions = Omit<TransferOptions, "onStage"> & {
  onStage?: ((stage: RouteStage) => void) | undefined;
  /** The account linked on `via`, when another than the signer: it receives the first take and pays the second. */
  viaSigner?: Signer | undefined;
  /** Requires signing the route at once (`beforeSigning` sees it whole); otherwise throws `RouteAbandoned`, and the caller may go leg by leg. */
  grouped?: boolean | undefined;
  /** `then.min_out` is a floor: a smaller second take still asks for all of it, less what a grouped route's own second take delivered, not a share. */
  keepFloor?: boolean | undefined;
};

/** What the first take delivered on `via`, when, and whether it stayed in escrow (grouped); null while a part can still deliver. */
function delivered(fills: Fill[]) {
  if (!fills.every(fill => fill.maker_leg === "CLAIMED" || FINAL_FILL_STATES.has(fill.state))) return null;
  const claimed = fills.filter(fill => fill.maker_leg === "CLAIMED");
  return { received: claimed.reduce((sum, fill) => sum + BigInt(fill.amount_out), 0n), released: Math.max(0, ...claimed.map(fill => Date.parse(fill.maker_claimed_at ?? "") || 0)),
    kept: claimed.length > 0 && claimed.every(fill => fill.maker_destination === "escrow") };
}

async function lastContinuation(client: Client, first: TransferIntent, signal?: AbortSignal): Promise<TransferIntent | undefined> {
  let after: string | undefined;
  for (;;) {
    const page = await client.call("getTransfers", { query: { limit: 100, ...(after ? { after } : {}) }, signal });
    const found = page.data.find(intent => intent.previous_transfer_id === first.id);
    if (found || !page.has_more || !page.next_cursor || page.data.some(intent => intent.id === first.id)) return found;
    after = page.next_cursor;
  }
}

/**
 * Moves through `via` in two transfers: the second pays what the server leaves to continue with (`continuable`), its floor
 * pro rata, once `via` shows the delivery; signed by `viaSigner` (else `signer`). What the second can't take waits on `via`.
 * With `grouped`, a route paid inside a venue through an escrow venue is signed whole at once or throws `RouteAbandoned`.
 * Run the same request again, with `transfer_id`, to resume.
 */
export async function route(client: Client, signer: Signer, request: RouteRequest, options: RouteOptions = {}): Promise<{ first: Fill[]; second: Fill[] }> {
  const { signal, onStage, onIntent, viaSigner: hub = signer, pollMs = 2_000, arrivalWaitMs = 10 * 60_000, now = Date.now, sleep = (ms: number) => wait(ms, signal) } = options;
  const stage = (value: RouteStage) => { signal?.throwIfAborted(); onStage?.(value); };
  const read = (id: string) => client.call("getTransfer", { path: { id }, signal });
  const fillsOf = async (take: string) => (await client.call("getV1TakesId", { path: { id: take }, signal })).take.fills;
  const secondId = `${request.client_transfer_id}.2`;
  insist(secondId.length <= 64 && request.via !== request.from && request.via !== request.to, "Unexpected route");
  toWallet(request);
  if (request.funding !== "wallet") sendsFrom(request.from, signer);
  if (!request.transfer_id && request.funding === "wallet") await requireWalletFunding(client, request.from, signal);
  let first: TransferIntent = request.transfer_id
    ? await read(request.transfer_id)
    : await client.call("postTransfer", { body: { client_transfer_id: request.client_transfer_id, from: request.from, to: request.via, amount_in: request.amount_in, min_out: request.min_out,
      max_parts: MAX_PARTS, payer: signer.address, recipient: hub.address, ...conversionInput(request.conversion), ...request.funding === "wallet" ? { funding: "wallet" } : {}, then: { to: request.to, recipient: request.recipient, ...destined(request.destination), amount_in: request.then.amount_in,
        min_out: request.then.min_out, ...consent(request.then.max_fee_bps) }, ...consent(request.max_fee_bps), ...request.from_dex ? { from_dex: request.from_dex } : {}, ...request.move_id ? { move_id: request.move_id } : {} }, signal, retry: true });
  insist(request.transfer_id || (first.funding ?? "venue") === request.funding, "Route funding changed");
  const then = first.then;
  // Checked before anything is signed; only the route's end can be a wallet.
  insist(then && first.from === request.from && first.to === request.via && first.from_chain_id === CHAINS[request.from]?.id && first.to_chain_id === CHAINS[request.via]?.id
    && first.amount_in === request.amount_in && first.min_out === request.min_out && first.max_fee_bps === request.max_fee_bps && first.from_dex === request.from_dex && same(first.payer, signer.address) && same(first.recipient, hub.address)
    && destinationOf(first) === "venue" && then.to === request.to && same(then.recipient, request.recipient) && destinationOf(then) === destinationOf(request) && then.amount_in === request.then.amount_in
    && then.min_out === request.then.min_out && then.max_fee_bps === request.then.max_fee_bps && (request.move_id === undefined || first.move_id === request.move_id), "Transfer terms changed; review the original transfer");
  const signedAtOnce = options.grouped === true && groupable(request.from, request.via);
  // Named even when only followed, as after a lost store.
  if (signedAtOnce) await onIntent?.(first);
  if (signedAtOnce && !first.cancelled_at && (!first.grouped || first.grouped.state === "prepared")) {
    await signRoute(client, signer, hub, first, { floor: options.keepFloor ? BigInt(request.then.min_out) : undefined, store: options.store, signal, beforeSigning: options.beforeSigning, now, lock: options.lock });
    first = await read(first.id);
  }
  const grouped = first.grouped?.state === "committed" || first.grouped?.state === "closed" ? first.grouped : null;
  let fills: Fill[];
  if (grouped) {
    stage("settling");
    for (const deadline = now() + arrivalWaitMs; first.grouped?.state !== "closed";) {
      if (now() >= deadline) throw new TransferPending(first, "arrival_unconfirmed");
      await sleep(pollMs);
      first = await read(first.id);
    }
    fills = await fillsOf(grouped.first_take_id);
  } else {
    if (options.grouped === true) throw new RouteAbandoned(first.id, first.grouped?.state === "aborted" || first.cancelled_at ? "aborted" : "unavailable", first.grouped?.commit_by ?? null, now());
    // Sequential, the second transfer may pay from `via`'s own funds (from GMX, by its own transaction).
    sendsFrom(request.via, hub);
    fills = await transfer(client, signer, { client_transfer_id: first.client_transfer_id, from: request.from, to: request.via, amount_in: request.amount_in, min_out: request.min_out,
      recipient: hub.address, conversion: request.conversion, funding: request.funding, transfer_id: first.id, max_parts: first.max_parts, max_fee_bps: request.max_fee_bps, from_dex: request.from_dex, move_id: request.move_id }, { ...options, onStage: stage, onIntent: async intent => { first = intent; await onIntent?.(intent); } });
    stage("relaying");
  }
  const take = fills[0]?.take_id ?? first.take_id;
  const deadline = now() + arrivalWaitMs;
  let arrived = delivered(fills);
  while (!arrived) {
    if (now() >= deadline || !take) throw new TransferPending(first, "arrival_unconfirmed");
    await sleep(pollMs);
    fills = await fillsOf(take);
    arrived = delivered(fills);
  }
  // What a grouped route's own second take paid; what it left goes on through a successor.
  const routed = grouped ? (await read(grouped.second_transfer_id)).take_id : null;
  const paid = routed ? (await fillsOf(routed)).filter(fill => !unsignedReservation(fill)) : [];
  if (arrived.received === 0n) return { first: fills, second: paid };
  // From the caller's terms only: a share of `then.min_out`, or, with `keepFloor`, all of it less what already went on, never under that share.
  const onward = paid.reduce((sum, fill) => fill.maker_leg === "CLAIMED" ? sum + BigInt(fill.amount_out) : sum, 0n);
  const leastOut = (amount: bigint) => {
    const floor = BigInt(request.then.min_out), share = floor * amount / BigInt(request.then.amount_in);
    if (!options.keepFloor) return share;
    const capped = share < floor ? share : floor;
    return floor - onward > capped ? floor - onward : capped;
  };
  const continuing = (second: TransferIntent) => {
    insist(second.previous_transfer_id === first.id && second.from === request.via && second.to === request.to && same(second.recipient, request.recipient) && destinationOf(second) === destinationOf(request)
      && BigInt(second.amount_in) <= arrived.received && BigInt(second.min_out) >= leastOut(BigInt(second.amount_in)) && second.max_fee_bps === request.then.max_fee_bps,
    "Transfer terms changed; review the original transfer");
    stage("continuing");
    // Kept in escrow: pays from the available balance, never withdraws.
    return transfer(client, hub, { client_transfer_id: second.client_transfer_id, from: request.via, to: request.to, amount_in: second.amount_in, min_out: second.min_out,
      recipient: request.recipient, destination: request.destination, funding: arrived.kept ? "wallet" : "venue", transfer_id: second.id, max_parts: second.max_parts, max_fee_bps: request.then.max_fee_bps },
      { ...options, onStage: stage });
  };
  // A continuation already opened is followed, never opened again.
  let latest = request.then_transfer_id ? await read(request.then_transfer_id) : undefined;
  if (!latest || latest.cancelled_at || latest.id === grouped?.second_transfer_id) latest = await lastContinuation(client, first, signal) ?? latest;
  // A replacement goes on through the one it replaced, which knows it was funded.
  while (latest && !latest.cancelled_at && latest.client_transfer_id !== secondId && latest.client_transfer_id.startsWith("retry:")) latest = await read(latest.client_transfer_id.slice("retry:".length));
  if (latest && !latest.cancelled_at && latest.id !== grouped?.second_transfer_id) return { first: fills, second: [...paid, ...await continuing(latest)] };
  // One dismissed while paying from a recorded transferOut: its successor pays from that too, not from GMX.
  if (latest?.cancelled_at && latest.withdraw === "whole" && await fundingSource(client, latest, signal)) {
    const second = await client.call("postTransfer", { body: replacement(latest, `renew:${latest.id}`), signal, retry: true });
    return { first: fills, second: [...paid, ...await continuing(second)] };
  }
  // Null until `via`'s fee is known.
  let left: string | null = null;
  for (;;) {
    first = await read(first.id);
    left = first.continuable;
    if (left !== null) break;
    if (now() >= deadline) throw new TransferPending(first, "arrival_unconfirmed");
    await sleep(pollMs);
  }
  const step = venueStep(request.via), amount = BigInt(left) / step * step;
  // More would pay from the account's other funds.
  insist(amount <= arrived.received, "LaMarge leaves more to continue with than the first take delivered");
  // Under a venue step or 1% of the planned second take is rounding: it waits on `via`.
  if (amount === 0n || amount * 100n < BigInt(then.amount_in)) return { first: fills, second: paid };
  const minOut = leastOut(amount);
  // Wait for a read of `via` taken after the release that shows the delivery.
  for (;;) {
    const row = (await client.call("getBalances", { signal })).find(balance => balance.venue === request.via);
    insist(same(row?.address, hub.address), "Linked account changed; review the transfer again");
    const balance = required(row);
    let held: bigint | null, read: string | null | undefined;
    if (arrived.kept) [held, read] = [prefunded(balance, now()), balance.chain_read_at];
    else {
      const margin = balance.withdrawable === null || !fresh(balance.read_at, now()) ? null : BigInt(balance.withdrawable) - BigInt(balance.withdrawal_fee ?? 0);
      // From GMX the continuation pays from the GMX Account alone.
      const escrow = VENUE_SETTLED.has(request.via) || OWNER_WITHDRAWS.has(request.via) ? 0n : prefunded(balance, now()) ?? 0n;
      [held, read] = [margin === null ? null : margin + escrow, balance.read_at];
    }
    if ((Date.parse(read ?? "") || 0) > arrived.released && held !== null && held >= amount) break;
    if (now() >= deadline) throw new TransferPending(first, "arrival_unconfirmed");
    await sleep(pollMs);
  }
  const second = await client.call("postTransfer", { body: { client_transfer_id: latest ? `renew:${latest.id}` : secondId, from: request.via, to: request.to, amount_in: amount.toString(),
    min_out: minOut.toString(), max_parts: MAX_PARTS, payer: hub.address, recipient: request.recipient, ...destined(request.destination), previous_transfer_id: first.id, ...consent(request.then.max_fee_bps),
    // From GMX, it pays from the GMX Account the first take delivered into, never from the wallet.
    ...OWNER_WITHDRAWS.has(request.via) && !arrived.kept ? { withdraw: "whole" as const } : {} },
    signal, retry: true });
  return { first: fills, second: [...paid, ...await continuing(second)] };
}
