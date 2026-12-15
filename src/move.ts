import { wait, type Client } from "./client.ts";
import { POLYGON_USDC } from "./conversion.ts";
import { directTransfer } from "./direct.ts";
import type { components } from "./generated/api.ts";
import { ASTER_CHAIN_ID, CHAINS, insist, minimumReceived, same, uint, WALLET_SWAP_MIN_BPS } from "./protocol/protocol.ts";
import { partFloor, relayEndpoint, sameRecipient } from "./protocol/relay.ts";
import { array, isRecord, record, required } from "./protocol/validation.ts";
import { amendPart, answered, bridge, countedPart, inTime, MovePending, narrowing, providersQuery, reservePart, sameEndpoint, waitForBridge, type Bridge, type BridgeOptions, type MoveRequest } from "./bridge.ts";
import { route as runRoute, type RouteOptions } from "./route.ts";
import type { BeforeSigning, Signer } from "./signer.ts";
import { QuoteUnavailable } from "./book.ts";
import { exclusive, pinned, type SignatureStore } from "./store.ts";
import { transfer, transferOutKey, TransferPending, unsignedReservation, type TransferIntent } from "./transfer.ts";
import { withdraw } from "./withdraw.ts";

export { bridge, MovePending, waitForBridge, type Bridge, type BridgeInput, type BridgeOptions, type MoveRequest } from "./bridge.ts";

export type Move = components["schemas"]["Move"];
type Route = components["schemas"]["Route"];

/** How the plan ranks LaMarge's makers and bridges: `fast` leaves out routes over five minutes, then both take what delivers the most. */
export type MoveMode = components["schemas"]["MoveMode"];

export type MoveOptions = Omit<RouteOptions, "store" | "onIntent" | "onStage" | "grouped"> & Pick<BridgeOptions, "store" | "lighterOwner"> & {
  /** Starts the bridge once a hop route ended rather than once its first payment is accepted, so one wallet never signs both at once. */
  sequential?: boolean | undefined;
  /** The first quote's mode, `fast` when omitted; a stored plan keeps its own. */
  mode?: MoveMode | undefined;
  /**
   * Narrows the bridge providers the move may take, among those this SDK carries out (`relay`, `cctp_fast`, `cctp_standard`;
   * any other is refused before any request), every one when omitted: its plan and every bridge of the move. Stored with the
   * plan: a move already planned keeps its stored narrowing, none for a plan stored before narrowings, whatever a later run
   * names (a warning is logged when it names another; omitted, it says nothing). None (`[]`) leaves the move to LaMarge's
   * makers, the rest unallocated as `unsupported`. The venue origins (Aster, Lighter) extend Relay: named with it only.
   */
  providers?: readonly string[] | undefined;
};

export type MovePlan = {
  route: Route | null; budget: string; unallocated: string; reason: string | null;
  /** Why the quote said no bridge leaves the origin at all, whatever the amount. */
  blocked: string | null;
  /**
   * The bridge provider the plan takes; without one (none priced, or a plan stored before providers were named) `relay`, or with
   * a narrowing each provider it allows in turn.
   */
  provider?: string | null | undefined;
  /**
   * Its bridge's fees as quoted, in the destination token: the provider's, the payer's gas (null when not priced) and the
   * origin's (Aster's withdrawal fee). Null when it priced no bridge; absent from a plan stored before.
   */
  fees?: { provider: string; gas: string | null; origin: string } | null | undefined;
  /** The bridge providers the move was narrowed to (`MoveOptions.providers`), in the SDK's order; absent for every one it carries out. */
  providers?: string[] | undefined;
};
/** Bridge refusals no later run changes: what they leave is unallocated. Any other, as `provider_unavailable`, is retried. */
const LASTING = new Set(["insufficient_liquidity", "below_minimum", "unsupported", "slippage", "hyperliquid_mode", "disabled", "slow", "gas_short"]);
/** Of those, the ones that refuse every bridge from the origin. */
const BLOCKING = new Set(["hyperliquid_mode", "unsupported", "disabled"]);

/**
 * The provider a narrowed plan without one stores: an earlier version, which reads no narrowing and bridges a plan without a
 * provider through Relay, refuses it before any request.
 */
const NO_PROVIDER = "none";

const text = (value: unknown) => value === null || typeof value === "string";
const isFees = (value: unknown) => value === undefined || value === null
  || isRecord(value) && typeof value.provider === "string" && text(value.gas) && typeof value.origin === "string";
const isPlan = (value: unknown): value is MovePlan => isRecord(value) && (value.route === null || isRecord(value.route))
  && typeof value.budget === "string" && typeof value.unallocated === "string" && text(value.reason) && text(value.blocked) && (value.provider === undefined || text(value.provider))
  && isFees(value.fees) && (value.providers === undefined || Array.isArray(value.providers) && value.providers.every(provider => typeof provider === "string"));

/**
 * `quoteMove`'s query for a move's terms, under `mode`, `fast` when omitted: the mode `moveFunds` plans with by default, so a
 * preview shows the plan a run executes. It names the bridge providers this SDK carries out, as `providers` narrows them (as
 * `MoveOptions.providers`), and the venue origins it bridges from (Aster, Lighter) with Relay: the plan takes no other.
 */
export const moveQuery = ({ from, to, ...terms }: Omit<MoveRequest, "client_move_id">, mode: MoveMode = "fast", providers?: readonly string[]) => ({
  from: from.venue, ...from.chain_id ? { from_chain_id: from.chain_id } : {}, ...from.token ? { from_token: from.token } : {},
  to: to.venue, ...to.chain_id ? { to_chain_id: to.chain_id } : {}, ...to.token ? { to_token: to.token } : {}, amount_in: terms.amount_in, min_out: terms.min_out,
  payer: terms.payer, recipient: terms.recipient, ...terms.max_fee_bps === undefined ? {} : { max_fee_bps: terms.max_fee_bps }, mode,
  providers: providersQuery(providers && narrowing(providers)),
});

/** The move's plan from its first quote: LaMarge's part, the bridge's provider, and what neither part carries for a lasting reason. */
async function planFor(client: Client, request: MoveRequest, mode: MoveMode | undefined, narrowed: string[] | undefined, signal: AbortSignal | undefined): Promise<MovePlan> {
  // Always with a mode: a request naming none gets the plan from before modes, Relay only, nothing ranked.
  const quote = await client.call("quoteMove", { query: moveQuery(request, mode, narrowed), signal });
  const budget = quote.lamarge?.budget ?? "0", refusal = quote.bridge_unavailable;
  insist(uint(budget) + uint(quote.bridge?.amount_in ?? "0") + uint(quote.unallocated) === uint(request.amount_in), "The move's plan does not add up to its amount_in");
  insist(!quote.bridge || !narrowed || narrowed.includes(quote.bridge.provider), "The move's plan takes a bridge provider it was not narrowed to");
  // A passing refusal keeps the rest for the bridge, which is tried once LaMarge's part ran.
  const passing = refusal !== null && !LASTING.has(refusal);
  return { route: quote.lamarge?.route ?? null, budget, unallocated: passing ? "0" : quote.unallocated, reason: passing ? null : quote.unallocated_reason ?? refusal,
    blocked: refusal !== null && BLOCKING.has(refusal) ? refusal : null, provider: quote.bridge?.provider ?? null, fees: quote.bridge?.fees ?? null,
    ...narrowed ? { providers: narrowed } : {} };
}

/**
 * The plan a move follows: its first quote, kept in `store` under its pinned request, read back by every later run. `moveFunds`
 * reads it first; a caller choosing signers from its LaMarge route reads it the same way beforehand. `providers` narrows a plan not
 * stored yet (`MoveOptions.providers`); a stored plan keeps its own.
 */
export async function movePlan(client: Client, request: MoveRequest, store: SignatureStore, signal?: AbortSignal, mode?: MoveMode, providers?: readonly string[]): Promise<MovePlan> {
  const key = `move:${request.client_move_id}`, narrowed = providers && narrowing(providers);
  // One reader at a time, apart from `moveFunds`' own lock it is called under: concurrent first runs share one quote.
  return exclusive(store, `${key}:plan`, async () => {
    await pinned(store, `${key}:request`, request, "Stored move request changed");
    const saved: unknown = await store.load(`${key}:plan`);
    insist(saved === undefined || isPlan(saved), "Unreadable stored plan");
    if (isPlan(saved)) {
      // The stored narrowing wins, none for a plan stored before narrowings: a run never changes the providers its move's bridges may take.
      // A run naming none has no opinion: only one naming another is told.
      if (narrowed !== undefined && JSON.stringify(saved.providers ?? null) !== JSON.stringify(narrowed)) {
        console.warn(`Move ${request.client_move_id} was planned with another narrowing of its bridge providers: the plan keeps its own`);
      }
      return saved.provider === NO_PROVIDER ? { ...saved, provider: null } : saved;
    }
    const plan = await planFor(client, request, mode, narrowed, signal);
    await store.save(`${key}:plan`, plan.providers && !plan.provider ? { ...plan, provider: NO_PROVIDER } : plan);
    return plan;
  });
}

/** What one run of a move shares with its steps. */
type Step = {
  client: Client; signer: Signer; request: MoveRequest; moveId: string; store: SignatureStore; signal: AbortSignal | undefined; beforeSigning: BeforeSigning | undefined;
  lighterOwner: string | undefined; now: () => number; sleep: (ms: number) => Promise<void>; pollMs: number; arrivalWaitMs: number;
  /** The bridge providers to try in turn: the plan's; without one, Relay, or each its narrowing allows, none narrowed to LaMarge's makers. */
  providers: readonly string[];
  /** The bridge providers the move was narrowed to. */
  narrowed: readonly string[] | undefined;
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
    if (venue !== "gmx") {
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

/** Aster's payouts on BSC carry at most eight decimals: in its 18-decimal USDT, multiples of this. */
const ASTER_PAYOUT_STEP = 10n ** 10n;

/**
 * How an Aster origin withdraws the part `amount` to the signer's BSC wallet: the withdrawal signed for the move, if any, else the
 * part less Aster's BSC fee read now, floored to the eight decimals Aster pays out. A lasting reason, withdrawing nothing, when the plan priced no bridge, that fee alone breaks
 * the part's floor or exceeds the plan's, or the chain's withdrawable is short.
 */
async function asterWithdrawal(step: Step, amount: bigint, plan: MovePlan): Promise<{ amount: bigint; fee: bigint } | string> {
  const { client, request, moveId, store, signal } = step;
  const signed: unknown = await store.load(`withdrawal:${moveId}.w`);
  if (signed !== undefined) {
    const known = record(signed);
    // Refused before it was signed.
    if (known.amount === undefined) return "withdrawal_refused";
    // Signed once: that withdrawal, never another.
    const out = uint(known.amount), fee = uint(known.max_fee);
    insist(out + fee <= amount && amount - out - fee < ASTER_PAYOUT_STEP, "The move's Aster withdrawal changed");
    return { amount: out, fee };
  }
  // No bridge priced: Aster's fee could not be checked against the plan, and nothing may carry what reached the wallet.
  if (!plan.fees) return "provider_unavailable";
  const chains = await client.call("getWithdrawalChains", { query: { venue: "aster" }, signal });
  const bsc = chains.chains.find(chain => chain.chain_id === ASTER_CHAIN_ID);
  if (!bsc) return "withdrawal_refused";
  // Aster pays out at most eight decimals: the part less its fee, so floored, is what arrives, exactly.
  const fee = uint(bsc.fee), out = amount > fee ? amount - fee - (amount - fee) % ASTER_PAYOUT_STEP : 0n;
  if (out === 0n) return "below_minimum";
  // Bridges deliver dollar stablecoins: what arrives, at most one destination unit a dollar, must still cover the part's floor.
  const scale = 10n ** BigInt(required(CHAINS.aster).decimals - relayEndpoint(request.to, "destination").units);
  const priced = plan.fees ? uint(plan.fees.origin) * scale : null;
  if (out / scale < partFloor(amount, uint(request.min_out), uint(request.amount_in)) || priced !== null && fee > priced) return "slippage";
  if (out + fee > uint(bsc.withdrawable)) return "withdrawal_refused";
  return { amount: out, fee };
}

/**
 * Withdraws from Aster to the signer's BSC wallet once for the move, as `decide` says (the part less Aster's fee and that fee, or a
 * lasting reason not to), then follows the move's Aster withdrawal to its own arrival there (its `arrival`, the server's reading of
 * Aster's payout): what arrived and its fee, or a lasting reason. A withdrawal the move already shows, another store's included, is
 * followed without preparing or signing anything, as is one another store recorded meanwhile (`withdrawal_recorded`). A refusal
 * for the payer's BNB (`gas_short`) withdraws nothing; one never seen arriving ends the move (`arrival_unseen`) rather than wait.
 */
async function asterToWallet(step: Step, decide: () => Promise<{ amount: bigint; fee: bigint } | string>): Promise<{ moved: bigint; fee: bigint } | string> {
  const { client, signer, request, moveId, store, signal, beforeSigning, now } = step;
  const key = `withdrawal:${moveId}.w`, following = `${key}:following`;
  let decided: { amount: bigint; fee: bigint } | undefined;
  const ended = async (why: string) => { await amendPart(store, request, "withdrawal", { released: true }); return why; };
  for (const deadline = now() + step.arrivalWaitMs; ; await step.sleep(step.pollMs)) {
    const arrival = (await client.call("getMove", { path: { id: moveId }, signal })).withdrawals.find(part => part.arrival)?.arrival;
    if (arrival?.state === "arrived") {
      const moved = uint(arrival.amount), fee = uint(arrival.fee);
      await reservePart(store, request, { ref: "withdrawal", amount: (moved + fee).toString(), from: "origin" });
      await amendPart(store, request, "withdrawal", { credit: moved.toString() });
      return { moved, fee };
    }
    if (arrival?.state === "unseen") return ended("arrival_unseen");
    if (!arrival) {
      // The withdrawal another store recorded no longer shows: refused, nothing left Aster.
      if (await store.load(following) !== undefined) return ended("withdrawal_refused");
      const journal: unknown = await store.load(key);
      const refused = journal === undefined ? undefined : record(journal).refused;
      if (typeof refused === "string") return ended(refused === "gas_short" ? "gas_short" : "withdrawal_refused");
      if (!decided) {
        const decision = await decide();
        if (typeof decision === "string") return decision;
        decided = decision;
        await reservePart(store, request, { ref: "withdrawal", amount: (decided.amount + decided.fee).toString(), from: "origin" });
      }
      try {
        const { state } = await withdraw(client, signer, { id: `${moveId}.w`, venue: "aster", amount: decided.amount, to: "signer", move_id: moveId,
          chain_id: ASTER_CHAIN_ID, max_fee: decided.fee }, { store, signal, beforeSigning, now });
        if (state === "refused") return ended("withdrawal_refused");
      } catch (error) {
        if (answered(error) && ["VENUE_REJECTED", "WITHDRAWAL_EXPIRED"].includes(error.code)) return ended("withdrawal_refused");
        // Nothing was recorded: never signed again for this move.
        if (answered(error) && error.reason === "gas_short") {
          await store.save(key, { ...record(await store.load(key) ?? {}), refused: "gas_short" });
          return ended("gas_short");
        }
        if (!(answered(error) && error.reason === "withdrawal_recorded")) throw error;
        // Another store's withdrawal for the move: only followed from now on, never signed again.
        await store.save(following, true);
      }
    }
    if (now() >= deadline) throw new MovePending(moveId, "withdrawal");
  }
}

/** Lighter's transfer fee in the plan, in the origin's units: its bridge quote's `fees.origin`, in the destination's; none when it priced no bridge. */
function lighterFee(plan: MovePlan, request: MoveRequest): bigint | null {
  if (!plan.fees) return null;
  const scale = 10n ** BigInt(relayEndpoint(request.to, "destination").units - required(CHAINS.lighter).decimals);
  return uint(plan.fees.origin) / scale;
}

/** A bridge to place; `originFee`: what the origin charged on top (Aster's withdrawal, Lighter's transfer). */
type Leg = { id: string; amount: bigint; fromWallet: boolean; originFee?: bigint };

type Wallet = { chain_id: number; token: string } | null;

/**
 * A bridge for `leg` through the plan's providers in turn (`Step.providers`): the next only once the last answered it has no route
 * (`unsupported`) with nothing created, stored first and never asked again; a lasting refusal as its reason. None for a move
 * narrowed to LaMarge's makers: nothing is asked for.
 */
async function place(step: Step, leg: Leg, wallet: Wallet): Promise<Bridge | string> {
  const key = `move:${step.request.client_move_id}:unrouted:${leg.id}`, unrouted = array(await step.store.load(key) ?? []).map(String);
  let last = "unsupported";
  for (const [index, provider] of step.providers.entries()) {
    if (unrouted.includes(provider)) continue;
    // The first keeps the leg's own id, as before providers were tried in turn.
    const { placed, id } = await attempts(step, leg, index ? `${leg.id}.${provider}` : leg.id, provider, wallet);
    const created = await step.store.load(`bridge:${step.moveId}:${id}:identity`) !== undefined;
    if (placed !== "unsupported" || created || index === step.providers.length - 1) return placed;
    unrouted.push(provider);
    await step.store.save(key, unrouted);
    last = placed;
  }
  return last;
}

/** A bridge `base` of `leg` through `provider`, a new attempt after one that ended with nothing debited; with the last id asked. */
async function attempts(step: Step, leg: Leg, base: string, provider: string, wallet: Wallet): Promise<{ placed: Bridge | string; id: string }> {
  const { client, signer, request, moveId, store, signal, beforeSigning, now } = step;
  insist(!step.narrowed || step.narrowed.includes(provider), "Unsupported bridge provider");
  let id = base;
  for (let attempt = 0; attempt < 4; attempt++) {
    id = attempt ? `${base}.${attempt}` : base;
    const input = { terms: request, client_bridge_id: id, amount_in: leg.amount.toString(), from_wallet: leg.fromWallet ? required(wallet) : null,
      provider, ...leg.originFee === undefined ? {} : { origin_fee: leg.originFee.toString() } };
    const run = () => bridge(client, signer, moveId, input, { store, signal, beforeSigning, now, lighterOwner: step.lighterOwner });
    let current: Bridge;
    try {
      current = await run();
    } catch (error) {
      // Refused at creation, nothing quoted: a lasting refusal is unallocated, a passing one waits for another run.
      const why = answered(error) ? error.reason ?? (error.code === "SLIPPAGE" ? "slippage" : undefined) : undefined;
      if (why && LASTING.has(why)) return { placed: why, id };
      if (answered(error) && error.code === "VENUE_UNAVAILABLE") throw new MovePending(moveId, "bridge", { cause: error });
      throw error;
    }
    // An unsigned quote past its deadline counts until the API reads it expired.
    if (current.state === "prepared" && !inTime(current, now())) {
      await waitForBridge(client, current.id, { signal, pollMs: step.pollMs });
      current = await run();
    }
    if (current.state !== "failed" && current.state !== "expired") return { placed: current, id };
  }
  return { placed: "bridge_failed", id };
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
    const plan = await movePlan(client, request, store, signal, options.mode, options.providers);
    const checkMove = (move: Move) => {
      insist(move.client_move_id === request.client_move_id && sameEndpoint(move.from, request.from) && sameEndpoint(move.to, request.to) && move.amount_in === request.amount_in
        && move.min_out === request.min_out && same(move.payer, request.payer) && sameRecipient(move.recipient, request.recipient) && (move.max_fee_bps ?? undefined) === request.max_fee_bps, "Move terms changed");
      return move;
    };
    let move = checkMove(await client.call("createMove", { body: request, signal, retry: true }));
    const step: Step = { client, signer, request, moveId: move.id, store, signal, beforeSigning, lighterOwner: options.lighterOwner, now, sleep, pollMs, arrivalWaitMs,
      providers: plan.provider ? [plan.provider] : plan.providers ?? ["relay"], narrowed: plan.providers };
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
        if (plan.blocked) {
          // No bridge leaves this origin: a freed LaMarge share stays unallocated; only what reached the wallet is bridged.
          unplaced(external, plan.blocked);
          legs.push({ id: `${move.id}.r`, amount: recovered, fromWallet: true });
        } else if (request.from.venue === "polymarket" || request.from.venue === "gmx" || request.from.venue === "aster") {
          // The plan priced no bridge for a freed share: what of it never left the origin stays there, never withdrawn for a bridge LaMarge may refuse.
          // A withdrawal already counted keeps its amount.
          const counted = await countedPart(store, request, request.from.venue === "gmx" ? "gmx" : "withdrawal");
          const unpriced = counted !== undefined ? external - BigInt(counted) : lamarge && withdrawn !== null && uint(plan.budget) > withdrawn ? uint(plan.budget) - withdrawn : 0n;
          unplaced(unpriced, "lamarge_unpaid");
          const bridged = external - unpriced;
          if (request.from.venue === "aster") {
            // The part less Aster's fee reaches the BSC wallet, the bridge's floor still covering the whole part, once it arrived.
            const done = bridged > 0n ? await asterToWallet(step, () => asterWithdrawal(step, bridged, plan)) : { moved: 0n, fee: 0n };
            if (typeof done === "string") {
              unplaced(bridged, done);
              // Aster's payout may still land in the payer's BSC wallet: the move says so, whatever came before.
              if (done === "arrival_unseen") reason = done;
            }
            // Below Aster's eight decimals, or another store's smaller withdrawal: the rest stays on Aster.
            const rest = typeof done === "string" || done.moved === 0n ? 0n : bridged - done.moved - done.fee;
            if (rest > 0n) unplaced(rest, rest < ASTER_PAYOUT_STEP ? "below_minimum" : "withdrawal_recorded");
            const moved = typeof done === "string" ? 0n : done.moved;
            legs.push({ id: `${move.id}.b`, amount: moved + recovered, fromWallet: true, originFee: typeof done !== "string" && moved > 0n ? done.fee : 0n });
          } else {
            const moved = bridged === 0n ? 0n : await toWallet(step, request.from.venue, bridged);
            if (moved < bridged) unplaced(bridged, "withdrawal_refused");
            legs.push({ id: `${move.id}.b`, amount: moved + recovered, fromWallet: true });
          }
        } else if (request.from.venue === "lighter") {
          // Lighter's fee comes on top of the transfer to Relay: the transfer carries the part less the plan's fee, and the bridge's
          // floor still covers the whole part. Without a priced fee, nothing is sent.
          const fee = lighterFee(plan, request);
          if (fee === null) unplaced(external, "provider_unavailable");
          else if (external <= fee) unplaced(external, "below_minimum");
          else legs.push({ id: `${move.id}.b`, amount: external - fee, fromWallet: false, originFee: fee });
        } else legs.push({ id: `${move.id}.b`, amount: external, fromWallet: false }, { id: `${move.id}.r`, amount: recovered, fromWallet: true });
        let prepared = false;
        for (const leg of legs) {
          if (leg.amount === 0n) continue;
          const placed = await place(step, leg, wallet);
          if (typeof placed === "string") {
            unplaced(leg.amount + (leg.originFee ?? 0n), placed);
            // What Aster's withdrawal put in the payer's BSC wallet stays there, said so: a move from that wallet carries it later.
            if (request.from.venue === "aster" && leg.fromWallet) reason = "left_in_wallet";
          } else prepared ||= placed.state === "prepared";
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
