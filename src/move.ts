import { wait, type Client } from "./client.ts";
import { POLYGON_USDC } from "./conversion.ts";
import { directTransfer } from "./direct.ts";
import type { components } from "./generated/api.ts";
import { CHAINS, insist, minimumReceived, same, uint, VENUE_SETTLED, WALLET_SWAP_MIN_BPS } from "./protocol/protocol.ts";
import { partFloor, sameRecipient } from "./protocol/relay.ts";
import { isRecord, record, required } from "./protocol/validation.ts";
import { amendPart, answered, bridge, countedPart, inTime, MovePending, reservePart, sameEndpoint, waitForBridge, type Bridge, type BridgeOptions, type MoveRequest } from "./bridge.ts";
import { route as runRoute, type RouteOptions } from "./route.ts";
import type { BeforeSigning, Signer } from "./signer.ts";
import { QuoteUnavailable } from "./book.ts";
import { exclusive, pinned, type SignatureStore } from "./store.ts";
import { transfer, transferOutKey, TransferPending, unsignedReservation, type TransferIntent } from "./transfer.ts";
import { withdraw } from "./withdraw.ts";

export { bridge, MovePending, waitForBridge, type Bridge, type BridgeInput, type BridgeOptions, type MoveRequest } from "./bridge.ts";

export type Move = components["schemas"]["Move"];
type Route = components["schemas"]["Route"];

export type MoveOptions = Omit<RouteOptions, "store" | "onIntent" | "onStage" | "grouped"> & Pick<BridgeOptions, "store" | "lighterOwner"> & {
  /** Starts the bridge once a hop route ended rather than once its first payment is accepted, so one wallet never signs both at once. */
  sequential?: boolean | undefined;
};

export type MovePlan = {
  route: Route | null; budget: string; unallocated: string; reason: string | null;
  /** Why the quote said no bridge leaves the origin at all, whatever the amount. */
  blocked: string | null;
};
/** Bridge refusals no later run changes: what they leave is unallocated. Any other, as `provider_unavailable`, is retried. */
const LASTING = new Set(["insufficient_liquidity", "below_minimum", "unsupported", "slippage", "hyperliquid_mode", "disabled"]);
/** Of those, the ones that refuse every bridge from the origin. */
const BLOCKING = new Set(["hyperliquid_mode", "unsupported", "disabled"]);

const text = (value: unknown) => value === null || typeof value === "string";
const isPlan = (value: unknown): value is MovePlan => isRecord(value) && (value.route === null || isRecord(value.route))
  && typeof value.budget === "string" && typeof value.unallocated === "string" && text(value.reason) && text(value.blocked);

/** `quoteMove`'s query for a move's terms. */
export const moveQuery = ({ from, to, ...terms }: Omit<MoveRequest, "client_move_id">) => ({
  from: from.venue, ...from.chain_id ? { from_chain_id: from.chain_id } : {}, ...from.token ? { from_token: from.token } : {},
  to: to.venue, ...to.chain_id ? { to_chain_id: to.chain_id } : {}, ...to.token ? { to_token: to.token } : {}, amount_in: terms.amount_in, min_out: terms.min_out,
  payer: terms.payer, recipient: terms.recipient, ...terms.max_fee_bps === undefined ? {} : { max_fee_bps: terms.max_fee_bps },
});

/** The move's plan from its first quote: LaMarge's part, and what neither part carries for a lasting reason. */
async function planFor(client: Client, request: MoveRequest, signal: AbortSignal | undefined): Promise<MovePlan> {
  const quote = await client.call("quoteMove", { query: moveQuery(request), signal });
  const budget = quote.lamarge?.budget ?? "0", refusal = quote.bridge_unavailable;
  insist(uint(budget) + uint(quote.bridge?.amount_in ?? "0") + uint(quote.unallocated) === uint(request.amount_in), "The move's plan does not add up to its amount_in");
  // A passing refusal keeps the rest for the bridge, which is tried once LaMarge's part ran.
  const passing = refusal !== null && !LASTING.has(refusal);
  return { route: quote.lamarge?.route ?? null, budget, unallocated: passing ? "0" : quote.unallocated, reason: passing ? null : quote.unallocated_reason ?? refusal,
    blocked: refusal !== null && BLOCKING.has(refusal) ? refusal : null };
}

/**
 * The plan a move follows: its first quote, kept in `store` under its pinned request, read back by every later run. `moveFunds`
 * reads it first; a caller choosing signers from its LaMarge route reads it the same way beforehand.
 */
export async function movePlan(client: Client, request: MoveRequest, store: SignatureStore, signal?: AbortSignal): Promise<MovePlan> {
  const key = `move:${request.client_move_id}`;
  // One reader at a time, apart from `moveFunds`' own lock it is called under: concurrent first runs share one quote.
  return exclusive(store, `${key}:plan`, async () => {
    await pinned(store, `${key}:request`, request, "Stored move request changed");
    const saved: unknown = await store.load(`${key}:plan`);
    insist(saved === undefined || isPlan(saved), "Unreadable stored plan");
    if (isPlan(saved)) return saved;
    const plan = await planFor(client, request, signal);
    await store.save(`${key}:plan`, plan);
    return plan;
  });
}

/** What one run of a move shares with its steps. */
type Step = {
  client: Client; signer: Signer; request: MoveRequest; moveId: string; store: SignatureStore; signal: AbortSignal | undefined; beforeSigning: BeforeSigning | undefined;
  lighterOwner: string | undefined; now: () => number; sleep: (ms: number) => Promise<void>; pollMs: number; arrivalWaitMs: number;
};

const fillsOf = async (client: Client, intent: TransferIntent, signal: AbortSignal | undefined) =>
  intent.take_id ? (await client.call("getV1TakesId", { path: { id: intent.take_id }, signal })).take.fills : [];

/**
 * Whether an unpaid part's transfer is cancelled before its funds are counted: neither taken, cancelled nor funded by a
 * withdrawal, nor converting. LaMarge keeps a transfer whose conversion is prepared or sent until the conversion resolves.
 */
function dismissable(intent: TransferIntent): boolean {
  const converting = intent.conversion !== null && intent.conversion !== undefined && ["prepared", "pending"].includes(intent.conversion.state ?? "prepared");
  return !intent.take_id && !intent.cancelled_at && !intent.withdrawal && !converting;
}

/** What the LaMarge part's transfers moved to the payer's wallet, once every one of them ended unpaid; otherwise `error` again. */
async function release({ client, store, moveId, signal }: Step, known: string | undefined, error: unknown): Promise<bigint> {
  if (error instanceof TransferPending) throw error;
  const ids = new Set([...(await client.call("getMove", { path: { id: moveId }, signal })).transfers.map(part => part.id), ...known ? [known] : []]);
  // Refused before a transfer existed: nothing of it can ever be signed.
  if (ids.size === 0) { if (answered(error)) return 0n; throw error; }
  let moved = 0n;
  for (const id of ids) {
    let intent = await client.call("getTransfer", { path: { id }, signal });
    if (dismissable(intent)) {
      // A refusal or a lost answer cancels nothing this run counts on: the move ends on the error that stopped it.
      try { await client.call("cancelTransfer", { path: { id }, signal }); } catch { throw error; }
      intent = await client.call("getTransfer", { path: { id }, signal });
    }
    const out: unknown = await store.load(transferOutKey(id));
    const sentOut = out === undefined ? 0n : record(out).mined === true ? BigInt(String(record(out).amount)) : null;
    const ended = intent.take_id ? intent.take_final === true : intent.cancelled_at !== null;
    const settled = !intent.withdrawal || ["relayed", "refused"].includes(intent.withdrawal.state);
    if (!ended || !settled || sentOut === null || intent.conversion && intent.conversion.state !== "expired" || !(await fillsOf(client, intent, signal)).every(unsignedReservation)) throw error;
    moved += (intent.withdrawal?.state === "relayed" ? BigInt(intent.withdrawal.amount) : 0n) + sentOut;
  }
  return moved;
}

/** Moves `amount` from a Polymarket or GMX origin to the signer's wallet there; what it credited once executed, 0 when refused. */
async function toWallet(step: Step, venue: string, amount: bigint): Promise<bigint> {
  const { client, signer, request, moveId, store, signal, beforeSigning, now } = step;
  const ref = venue === "gmx" ? "gmx" : "withdrawal";
  await reservePart(store, request, { ref, amount: amount.toString(), from: "origin" });
  for (const deadline = now() + step.arrivalWaitMs; ; await step.sleep(step.pollMs)) {
    let state: string;
    if (venue === "polymarket") {
      const id = `${moveId}.w`, journal: unknown = await store.load(`withdrawal:${id}`);
      try {
        state = journal !== undefined && typeof record(journal).refused === "string" ? "refused"
          : (await withdraw(client, signer, { id, venue, amount, to: "signer", move_id: moveId }, { store, signal, beforeSigning, now })).state;
      } catch (error) {
        if (!(answered(error) && ["VENUE_REJECTED", "WITHDRAWAL_EXPIRED"].includes(error.code))) throw error;
        state = "refused";
      }
    } else {
      const token = required(CHAINS.gmx).token;
      state = (await directTransfer(client, signer, { move_id: moveId, client_operation_id: `${moveId}.g`, venue: "gmx", kind: "withdrawal", owner: signer.address, recipient: signer.address,
        token, amount: amount.toString(), min_out: amount.toString() }, { store, signal, now, beforeSigning: () => beforeSigning?.({ kind: "transfer_out", venue: "gmx", amount }) })).state;
    }
    if (state === "relayed" || state === "confirmed") { await amendPart(store, request, ref, { credit: amount.toString() }); return amount; }
    if (["refused", "failed", "expired"].includes(state)) { await amendPart(store, request, ref, { released: true }); return 0n; }
    if (now() >= deadline) throw new MovePending(moveId, "withdrawal");
  }
}

type Leg = { id: string; amount: bigint; fromWallet: boolean };

/** A bridge for `leg`, a new attempt after one that ended with nothing debited; a lasting refusal as its reason. */
async function place(step: Step, leg: Leg, wallet: { chain_id: number; token: string } | null): Promise<Bridge | string> {
  const { client, signer, request, moveId, store, signal, beforeSigning, now } = step;
  for (let attempt = 0; attempt < 4; attempt++) {
    const input = { terms: request, client_bridge_id: attempt ? `${leg.id}.${attempt}` : leg.id, amount_in: leg.amount.toString(), from_wallet: leg.fromWallet ? required(wallet) : null };
    const run = () => bridge(client, signer, moveId, input, { store, signal, beforeSigning, now, lighterOwner: step.lighterOwner });
    let current: Bridge;
    try {
      current = await run();
    } catch (error) {
      // Refused at creation, nothing quoted: a lasting refusal is unallocated, a passing one waits for another run.
      const why = answered(error) ? error.reason ?? (error.code === "SLIPPAGE" ? "slippage" : undefined) : undefined;
      if (why && LASTING.has(why)) return why;
      if (answered(error) && error.code === "VENUE_UNAVAILABLE") throw new MovePending(moveId, "bridge", { cause: error });
      throw error;
    }
    // An unsigned quote past its deadline counts until the API reads it expired.
    if (current.state === "prepared" && !inTime(current, now())) {
      await waitForBridge(client, current.id, { signal, pollMs: step.pollMs });
      current = await run();
    }
    if (current.state !== "failed" && current.state !== "expired") return current;
  }
  return "bridge_failed";
}

const ESCROW_VENUES = ["hyperliquid", "polymarket", "gmx"];
/** The LaMarge venue an endpoint maps to: an account's own, or the escrow venue on a wallet's chain (none on BSC). */
export const moveVenue = (endpoint: MoveRequest["from"]) => endpoint.venue === "wallet" ? ESCROW_VENUES.find(venue => CHAINS[venue]?.id === endpoint.chain_id) : endpoint.venue;
const PAYING = new Set(["PREPARED", "RESERVED"]);
/** The least a take to a wallet on `to` delivers so that its recipient receives `least`: Polygon's bound inverted, rounded up. */
function deliveryFloor(to: string, least: bigint): bigint {
  const bps = BigInt(WALLET_SWAP_MIN_BPS), out = to === "polymarket" ? (least * 10_000n + bps - 1n) / bps : least;
  insist(minimumReceived(to, out) >= least, "Invalid delivery floor");
  return out;
}

/**
 * Moves `amount_in` from `from` to `to`: LaMarge's makers first, as far as they fill at the floor rate, then an external
 * bridge for the rest, every part attached to one move and counted against `amount_in` in the store. The bridge starts
 * once LaMarge's debit is fixed: after the first take's payment is accepted, or once it executed when the bridge leaves a
 * wallet. A Polymarket or GMX origin first withdraws to the signer's wallet. A LaMarge part that ends unpaid frees its
 * share; what its funding withdrawal moved is bridged from the wallet, and from a Polymarket or GMX origin the rest of that
 * share stays there, unallocated as `lamarge_unpaid`. Run the same request with the same store to resume.
 */
export async function moveFunds(client: Client, signer: Signer, request: MoveRequest, options: MoveOptions): Promise<Move> {
  const { store, signal, beforeSigning, now = Date.now, pollMs = 2_000, arrivalWaitMs = 10 * 60_000, sleep = (ms: number) => wait(ms, signal) } = options;
  insist(same(request.payer, signer.address), "Move payer differs from signer");
  const key = `move:${request.client_move_id}`;
  const amountIn = uint(request.amount_in), floor = (part: bigint) => partFloor(part, uint(request.min_out), amountIn);
  return exclusive(store, key, async () => {
    const plan = await movePlan(client, request, store, signal);
    const checkMove = (move: Move) => {
      insist(move.client_move_id === request.client_move_id && sameEndpoint(move.from, request.from) && sameEndpoint(move.to, request.to) && move.amount_in === request.amount_in
        && move.min_out === request.min_out && same(move.payer, request.payer) && sameRecipient(move.recipient, request.recipient) && (move.max_fee_bps ?? undefined) === request.max_fee_bps, "Move terms changed");
      return move;
    };
    let move = checkMove(await client.call("createMove", { body: request, signal, retry: true }));
    const step: Step = { client, signer, request, moveId: move.id, store, signal, beforeSigning, lighterOwner: options.lighterOwner, now, sleep, pollMs, arrivalWaitMs };
    const stored = async (name: string) => { const value: unknown = await store.load(`${key}:${name}`); return typeof value === "string" ? value : undefined; };
    // No LaMarge venue on the origin chain (BSC): the move is the bridge's alone.
    const from = moveVenue(request.from), chain = from ? CHAINS[from] : undefined;
    // The payer's wallet on the origin chain, which a Polymarket or GMX withdrawal or an unpaid LaMarge part's funding reached.
    const wallet = chain ? { chain_id: chain.id, token: chain.token } : null;

    // The LaMarge part, through the existing transfer or route, its root attached to the move.
    const lamarge = plan.route, freed: unknown = await store.load(`${key}:freed`);
    let withdrawn = typeof freed === "string" ? BigInt(freed) : null;
    const runLamarge = async (path: Route, accept: () => void) => {
      const to = required(moveVenue(request.to), "No LaMarge venue on the destination chain");
      const conversion = request.from.venue === "wallet" && same(request.from.token, POLYGON_USDC) ? { amount_in: plan.budget, min_out: path.amount_in } : undefined;
      const walletDestination = request.to.venue === "wallet";
      insist(from && path.from === from && path.to === to && (conversion !== undefined || path.amount_in === plan.budget) && (!walletDestination || same(request.to.token, CHAINS[to]?.walletToken)),
        "LaMarge's part differs from the move");
      // Delivered to a Polygon wallet, the take's pUSD floor pays the part's native-USDC floor after the escrow's swap bound.
      const part = floor(uint(plan.budget)), least = walletDestination ? deliveryFloor(to, part) : part;
      // What a wallet receives is the take's `minimum_received`: it must cover the part's own floor before anything is signed.
      const guarded: BeforeSigning = async signing => {
        if (walletDestination && signing.kind === "take" && signing.input.destination === "wallet") {
          insist(uint(signing.prepared.take.minimum_received?.amount ?? "0") >= part, "The take delivers less than the move's floor");
        }
        await beforeSigning?.(signing);
      };
      const remember = (intent: TransferIntent) => store.save(`${key}:${intent.previous_transfer_id ? "then" : "transfer"}`, intent.id);
      const common = { client_transfer_id: `${move.id}.t`, from, to, amount_in: path.amount_in, recipient: request.to.venue === "lighter" ? options.lighterOwner ?? signer.address : request.recipient,
        destination: walletDestination ? "wallet" as const : undefined, funding: request.from.venue === "wallet" ? "wallet" as const : "venue" as const, conversion, max_fee_bps: request.max_fee_bps,
        move_id: move.id, transfer_id: await stored("transfer") };
      const [first, second] = path.legs;
      if (!second) {
        await transfer(client, signer, { ...common, min_out: least.toString() }, { ...options, beforeSigning: guarded, onIntent: remember });
        accept();
        return;
      }
      // The first take's floor is its share of the part's, as the route's expected output divides it; the second keeps the
      // part's whole floor whatever the first delivered.
      await runRoute(client, signer, { ...common, via: required(first).to, min_out: partFloor(uint(required(first).amount_out), least, uint(path.amount_out)).toString(),
        then: { amount_in: second.amount_in, min_out: least.toString(), max_fee_bps: request.max_fee_bps }, then_transfer_id: await stored("then") },
        { ...options, beforeSigning: guarded, keepFloor: true, onIntent: remember, onStage: stage => { if (stage === "relaying" && !options.sequential) accept(); } });
      accept();
    };
    let running: Promise<void> | undefined;
    try {
      if (lamarge && withdrawn === null) {
        await reservePart(store, request, { ref: "lamarge", amount: plan.budget, from: "origin" });
        let accept!: () => void;
        const accepted = new Promise<void>(resolve => { accept = resolve; });
        running = runLamarge(lamarge, accept);
        const ended = await Promise.race([accepted.then(() => null), running.then(() => null, (error: unknown) => ({ error }))]);
        if (ended) {
          running = undefined;
          // An unpaid part keeps only what its funding withdrawal took from the origin, now in the wallet.
          withdrawn = await release(step, await stored("transfer"), ended.error).catch((error: unknown) => {
            // A route waiting for a second take, started before the bridge when sequential.
            throw error instanceof QuoteUnavailable ? new MovePending(move.id, "route", { cause: error }) : error;
          });
          await amendPart(store, request, "lamarge", { amount: withdrawn.toString(), credit: withdrawn.toString() });
          await store.save(`${key}:freed`, withdrawn.toString());
        } else if (request.from.venue !== "hyperliquid" && !move.closed_at) {
          // A bridge from a wallet waits until LaMarge's payment has pulled its funds from there.
          const id = required(await stored("transfer"));
          for (const deadline = now() + arrivalWaitMs; (await fillsOf(client, await client.call("getTransfer", { path: { id }, signal }), signal)).some(fill => PAYING.has(fill.state));) {
            if (now() >= deadline) throw new MovePending(move.id, "payment");
            await sleep(pollMs);
          }
        }
      }

      if (!move.closed_at) {
        let unallocated = uint(plan.unallocated), reason = plan.reason;
        const unplaced = (amount: bigint, why: string) => { if (amount === 0n) return; unallocated += amount; reason ??= why; };
        const external = amountIn - unallocated - (lamarge ? withdrawn ?? uint(plan.budget) : 0n);
        const recovered = withdrawn ?? 0n;
        const legs: Leg[] = [];
        if (VENUE_SETTLED.has(request.from.venue)) unplaced(external, "unsupported");
        else if (plan.blocked) {
          // No bridge leaves this origin: a freed LaMarge share stays unallocated; only what reached the wallet is bridged.
          unplaced(external, plan.blocked);
          legs.push({ id: `${move.id}.r`, amount: recovered, fromWallet: true });
        } else if (request.from.venue === "polymarket" || request.from.venue === "gmx") {
          // The plan priced no bridge for a freed share: what of it never left the origin stays there, never withdrawn for a bridge LaMarge may refuse.
          // A withdrawal already counted keeps its amount.
          const counted = await countedPart(store, request, request.from.venue === "gmx" ? "gmx" : "withdrawal");
          const unpriced = counted !== undefined ? external - BigInt(counted) : lamarge && withdrawn !== null && uint(plan.budget) > withdrawn ? uint(plan.budget) - withdrawn : 0n;
          unplaced(unpriced, "lamarge_unpaid");
          const bridged = external - unpriced;
          const moved = bridged > 0n ? await toWallet(step, request.from.venue, bridged) : 0n;
          if (moved < bridged) unplaced(bridged, "withdrawal_refused");
          legs.push({ id: `${move.id}.b`, amount: moved + recovered, fromWallet: true });
        } else legs.push({ id: `${move.id}.b`, amount: external, fromWallet: false }, { id: `${move.id}.r`, amount: recovered, fromWallet: true });
        let prepared = false;
        for (const leg of legs) {
          if (leg.amount === 0n) continue;
          const placed = await place(step, leg, wallet);
          if (typeof placed === "string") unplaced(leg.amount, placed);
          else prepared ||= placed.state === "prepared";
        }
        if (prepared) throw new MovePending(move.id, "bridge");
        move = checkMove(await client.call("closeMove", { path: { id: move.id }, body: { unallocated: unallocated.toString(), unallocated_reason: unallocated > 0n ? reason : null }, signal, retry: true }));
      }
    } catch (error) {
      await running?.catch(() => undefined);
      throw error;
    }
    // A second take that no book pays the part's floor for waits on the intermediate venue.
    await running?.catch((error: unknown) => { throw error instanceof QuoteUnavailable ? new MovePending(move.id, "route", { cause: error }) : error; });
    return checkMove(await client.call("getMove", { path: { id: move.id }, signal }));
  });
}
