import { wait, type Client } from "./client.ts";
import { POLYGON_USDC } from "./conversion.ts";
import { directTransfer } from "./direct.ts";
import type { components } from "./generated/api.ts";
import { checkOwnWallet } from "./protocol/cctp.ts";
import { ASTER_CHAIN_ID, CHAINS, groupable, insist, minimumReceived, same, uint, venueStep, WALLET_SWAP_MIN_BPS } from "./protocol/protocol.ts";
import { partFloor, relayEndpoint, sameRecipient } from "./protocol/relay.ts";
import { array, isRecord, record, required } from "./protocol/validation.ts";
import { amendPart, answered, bridge, countedPart, inTime, MovePending, narrowing, providersQuery, reservePart, sameEndpoint, waitForBridge, type Bridge, type BridgeOptions, type MoveRequest } from "./bridge.ts";
import { RouteAbandoned } from "./grouped.ts";
import { route as runRoute, type RouteOptions, type RouteRequest } from "./route.ts";
import type { BeforeSigning, Signer } from "./signer.ts";
import { QuoteUnavailable } from "./book.ts";
import { exclusive, pinned, type SignatureStore } from "./store.ts";
import { transfer, transferOutKey, TransferPending, unsignedReservation, type TransferIntent } from "./transfer.ts";
import { markRefused, withdraw, withdrawalRefused } from "./withdraw.ts";

export { bridge, MovePending, waitForBridge, type Bridge, type BridgeInput, type BridgeOptions, type MoveRequest } from "./bridge.ts";

export type Move = components["schemas"]["Move"];
type Route = components["schemas"]["Route"];

/** `fast` leaves out routes over five minutes; both modes then take what delivers the most. */
export type MoveMode = components["schemas"]["MoveMode"];

export type MoveOptions = Omit<RouteOptions, "store" | "onIntent" | "onStage" | "grouped"> & Pick<BridgeOptions, "store" | "lighterOwner"> & {
  /** Starts the bridge only once a hop route ended, so one wallet never signs both at once. */
  sequential?: boolean | undefined;
  /** Default `fast`; a stored plan keeps its own. */
  mode?: MoveMode | undefined;
  /**
   * Bridge providers the move may take: `relay`, `cctp_fast`, `cctp_standard`, `across` (any other throws before any request); all when
   * omitted. Stored with the plan: a later run naming others is warned and ignored. `[]` leaves the move to LaMarge's makers,
   * the rest unallocated as `unsupported`. Aster and Lighter origins need `relay`.
   */
  providers?: readonly string[] | undefined;
};

export type MovePlan = {
  route: Route | null; budget: string; unallocated: string; reason: string | null;
  /** Why no bridge leaves the origin, whatever the amount. */
  blocked: string | null;
  /** The plan's bridge provider. Null: `relay`, or each allowed provider in turn when narrowed. */
  provider?: string | null | undefined;
  /** Quoted bridge fees in the destination token; null when no bridge was priced. */
  fees?: { provider: string; gas: string | null; origin: string } | null | undefined;
  /** `MoveOptions.providers` in the SDK's order; absent when not narrowed. */
  providers?: string[] | undefined;
};
/** Bridge refusals no later run changes: their amount is unallocated. Any other is retried. */
const LASTING = new Set(["insufficient_liquidity", "below_minimum", "unsupported", "slippage", "hyperliquid_mode", "disabled", "slow", "gas_short"]);
/** Those that refuse every bridge from the origin. */
const BLOCKING = new Set(["hyperliquid_mode", "unsupported", "disabled"]);

/** Stored as a narrowed plan's missing provider, so that an SDK reading no narrowing refuses it rather than fall back to Relay. */
const NO_PROVIDER = "none";

const text = (value: unknown) => value === null || typeof value === "string";
const isFees = (value: unknown) => value === undefined || value === null
  || isRecord(value) && typeof value.provider === "string" && text(value.gas) && typeof value.origin === "string";
const isPlan = (value: unknown): value is MovePlan => isRecord(value) && (value.route === null || isRecord(value.route))
  && typeof value.budget === "string" && typeof value.unallocated === "string" && text(value.reason) && text(value.blocked) && (value.provider === undefined || text(value.provider))
  && isFees(value.fees) && (value.providers === undefined || Array.isArray(value.providers) && value.providers.every(provider => typeof provider === "string"));

/** `quoteMove`'s query with `moveFunds`' defaults, so that a preview shows the plan a run executes. */
export const moveQuery = ({ from, to, ...terms }: Omit<MoveRequest, "client_move_id">, mode: MoveMode = "fast", providers?: readonly string[]) => ({
  from: from.venue, ...from.chain_id ? { from_chain_id: from.chain_id } : {}, ...from.token ? { from_token: from.token } : {},
  to: to.venue, ...to.chain_id ? { to_chain_id: to.chain_id } : {}, ...to.token ? { to_token: to.token } : {}, amount_in: terms.amount_in, min_out: terms.min_out,
  payer: terms.payer, recipient: terms.recipient, ...terms.max_fee_bps === undefined ? {} : { max_fee_bps: terms.max_fee_bps }, mode,
  providers: providersQuery(providers && narrowing(providers)),
});

async function planFor(client: Client, request: MoveRequest, mode: MoveMode | undefined, narrowed: string[] | undefined, signal: AbortSignal | undefined): Promise<MovePlan> {
  const quote = await client.call("quoteMove", { query: moveQuery(request, mode, narrowed), signal });
  const budget = quote.lamarge?.budget ?? "0", refusal = quote.bridge_unavailable;
  insist(uint(budget) + uint(quote.bridge?.amount_in ?? "0") + uint(quote.unallocated) === uint(request.amount_in), "The move's plan does not add up to its amount_in");
  insist(!quote.bridge || !narrowed || narrowed.includes(quote.bridge.provider), "The move's plan takes a bridge provider it was not narrowed to");
  // A passing refusal keeps the rest for the bridge, tried again after LaMarge's part.
  const passing = refusal !== null && !LASTING.has(refusal);
  return { route: quote.lamarge?.route ?? null, budget, unallocated: passing ? "0" : quote.unallocated, reason: passing ? null : quote.unallocated_reason ?? refusal,
    blocked: refusal !== null && BLOCKING.has(refusal) ? refusal : null, provider: quote.bridge?.provider ?? null, fees: quote.bridge?.fees ?? null,
    ...narrowed ? { providers: narrowed } : {} };
}

/** The move's plan: its first quote, stored with its request and reused by every later run. `providers` narrows a new plan only. */
export async function movePlan(client: Client, request: MoveRequest, store: SignatureStore, signal?: AbortSignal, mode?: MoveMode, providers?: readonly string[]): Promise<MovePlan> {
  checkOwnWallet(request);
  const key = `move:${request.client_move_id}`, narrowed = providers && narrowing(providers);
  return exclusive(store, `${key}:plan`, async () => {
    await pinned(store, `${key}:request`, request, "Stored move request changed");
    const saved: unknown = await store.load(`${key}:plan`);
    insist(saved === undefined || isPlan(saved), "Unreadable stored plan");
    if (isPlan(saved)) {
      // The stored narrowing wins: a run never changes the providers a move may take.
      if (narrowed !== undefined && JSON.stringify(saved.providers ?? null) !== JSON.stringify(narrowed)) {
        console.warn(`${request.client_move_id}: move planned with other bridge providers: keeping the plan's`);
      }
      return saved.provider === NO_PROVIDER ? { ...saved, provider: null } : saved;
    }
    const plan = await planFor(client, request, mode, narrowed, signal);
    await store.save(`${key}:plan`, plan.providers && !plan.provider ? { ...plan, provider: NO_PROVIDER } : plan);
    return plan;
  });
}

type Step = {
  client: Client; signer: Signer; request: MoveRequest; moveId: string; store: SignatureStore; signal: AbortSignal | undefined; beforeSigning: BeforeSigning | undefined;
  lighterOwner: string | undefined; now: () => number; sleep: (ms: number) => Promise<void>; pollMs: number; arrivalWaitMs: number;
  /** Bridge providers to try in turn; empty when narrowed to LaMarge's makers. */
  providers: readonly string[];
  narrowed: readonly string[] | undefined;
};

const fillsOf = async (client: Client, intent: TransferIntent, signal: AbortSignal | undefined) =>
  intent.take_id ? (await client.call("getV1TakesId", { path: { id: intent.take_id }, signal })).take.fills : [];

/** A route signed at once ended without its first payment: nothing left the origin. */
class RouteUnpaid extends Error { override readonly name = "RouteUnpaid"; }

/** Whether an unpaid part's transfer is cancelled before its funds are counted (not while converting). */
function dismissable(intent: TransferIntent): boolean {
  const converting = intent.conversion !== null && intent.conversion !== undefined && ["prepared", "pending"].includes(intent.conversion.state ?? "prepared");
  return !intent.take_id && !intent.cancelled_at && !intent.withdrawal && !converting;
}

/** Whether transfer `id` has nothing signed, its take then released so that the move ends on this run rather than at its expiry. */
async function unsignedReserved({ client, signal }: Step, id: string): Promise<boolean> {
  const intent = await client.call("getTransfer", { path: { id }, signal });
  if (!(await fillsOf(client, intent, signal)).every(unsignedReservation)) return false;
  // A refused release leaves the take to its expiry: the move ends on a later run.
  if (intent.take_id && !intent.take_final) await client.call("deleteTake", { path: { id: intent.take_id }, signal }).catch(() => null);
  return true;
}

/** What the LaMarge part's transfers moved to the payer's wallet once all ended unpaid; otherwise rethrows `error`. */
async function release({ client, store, moveId, signal }: Step, known: string | undefined, error: unknown): Promise<bigint> {
  if (error instanceof TransferPending) throw error;
  const ids = new Set([...(await client.call("getMove", { path: { id: moveId }, signal })).transfers.map(part => part.id), ...known ? [known] : []]);
  if (ids.size === 0) { if (answered(error)) return 0n; throw error; }
  let moved = 0n;
  for (const id of ids) {
    let intent = await client.call("getTransfer", { path: { id }, signal });
    if (dismissable(intent)) {
      // A refused or lost cancellation: the move ends on the original error.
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

/** Moves `amount` from a Polymarket or GMX origin to the signer's wallet there: what it credited, 0 when refused. */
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
        if (!withdrawalRefused(error)) throw error;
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

/** An Aster withdrawal moves whole millionths of its 18-decimal USDT, the six decimals its signed amount is checked in: one with more is never signed. Aster itself pays out eight. */
const ASTER_WITHDRAWAL_STEP = venueStep("aster");

/** The Aster withdrawal for part `amount` (the signed one, else the part, at most the withdrawable, less Aster's fee, floored), or a lasting reason. */
async function asterWithdrawal(step: Step, amount: bigint, plan: MovePlan): Promise<{ amount: bigint; fee: bigint } | string> {
  const { client, request, moveId, store, signal } = step;
  const signed: unknown = await store.load(`withdrawal:${moveId}.w`);
  if (signed !== undefined) {
    const known = record(signed);
    if (known.amount === undefined) return "withdrawal_refused";
    // Less than the part when the withdrawable capped it, possibly lower on a run deciding again after one that stopped before signing.
    const out = uint(known.amount), fee = uint(known.max_fee);
    insist(out + fee <= amount, "The move's Aster withdrawal changed");
    return { amount: out, fee };
  }
  // Without a priced bridge, Aster's fee cannot be checked.
  if (!plan.fees) return "provider_unavailable";
  const chains = await client.call("getWithdrawalChains", { query: { venue: "aster" }, signal });
  const bsc = chains.chains.find(chain => chain.chain_id === ASTER_CHAIN_ID);
  if (!bsc) return "withdrawal_refused";
  const fee = uint(bsc.fee), net = (part: bigint) => part > fee ? part - fee - (part - fee) % ASTER_WITHDRAWAL_STEP : 0n, out = net(amount);
  if (out === 0n) return "below_minimum";
  // Bridges deliver dollar stablecoins: what arrives must still cover the part's floor at one unit a dollar.
  const scale = 10n ** BigInt(required(CHAINS.aster).decimals - relayEndpoint(request.to, "destination").units);
  const priced = plan.fees ? uint(plan.fees.origin) * scale : null;
  const floor = partFloor(amount, uint(request.min_out), uint(request.amount_in));
  if (out / scale < floor || priced !== null && fee > priced) return "slippage";
  // Aster pays LaMarge's makers in whole millionths, each rounded up, so it may hold less than the part the plan counts.
  const allowed = net(uint(bsc.withdrawable)), capped = allowed < out ? allowed : out;
  if (capped === 0n || capped / scale < floor) return "withdrawal_refused";
  return { amount: capped, fee };
}

/** Withdraws from Aster to the signer's BSC wallet at most once per move, then follows its `arrival`: what arrived, Aster's fee, and whether this store signed it rather than following another store's withdrawal; or a lasting reason. */
async function asterToWallet(step: Step, part: bigint, decide: () => Promise<{ amount: bigint; fee: bigint } | string>): Promise<{ moved: bigint; fee: bigint; own: boolean } | string> {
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
      const journal: unknown = await store.load(key);
      const own = journal !== undefined && record(journal).amount !== undefined && await store.load(following) === undefined;
      return { moved, fee, own };
    }
    if (arrival?.state === "unseen") return ended("arrival_unseen");
    if (!arrival) {
      if (await store.load(following) !== undefined) return ended("withdrawal_refused");
      const journal: unknown = await store.load(key);
      const refused = journal === undefined ? undefined : record(journal).refused;
      if (typeof refused === "string") return ended(refused === "gas_short" ? "gas_short" : "withdrawal_refused");
      if (!decided) {
        const decision = await decide();
        if (typeof decision === "string") return decision;
        decided = decision;
        // The whole part, whatever the withdrawable leaves of it: every later run sees the same part.
        await reservePart(store, request, { ref: "withdrawal", amount: part.toString(), from: "origin" });
      }
      try {
        const { state } = await withdraw(client, signer, { id: `${moveId}.w`, venue: "aster", amount: decided.amount, to: "signer", move_id: moveId,
          chain_id: ASTER_CHAIN_ID, max_fee: decided.fee }, { store, signal, beforeSigning, now });
        if (state === "refused") return ended("withdrawal_refused");
      } catch (error) {
        if (withdrawalRefused(error)) return ended("withdrawal_refused");
        if (answered(error) && error.reason === "gas_short") {
          await markRefused(store, key, "gas_short");
          return ended("gas_short");
        }
        if (!(answered(error) && error.reason === "withdrawal_recorded")) throw error;
        await store.save(following, true);
      }
    }
    if (now() >= deadline) throw new MovePending(moveId, "withdrawal");
  }
}

/** The plan's Lighter transfer fee (`fees.origin`) in Lighter's units; null when no bridge was priced. */
function lighterFee(plan: MovePlan, request: MoveRequest): bigint | null {
  if (!plan.fees) return null;
  const scale = 10n ** BigInt(relayEndpoint(request.to, "destination").units - required(CHAINS.lighter).decimals);
  return uint(plan.fees.origin) / scale;
}

type Leg = { id: string; amount: bigint; fromWallet: boolean; originFee?: bigint };

type Wallet = { chain_id: number; token: string } | null;

/** A bridge for `leg`, or a lasting refusal, trying the next provider only after `unsupported` with nothing created. */
async function place(step: Step, leg: Leg, wallet: Wallet): Promise<Bridge | string> {
  const key = `move:${step.request.client_move_id}:unrouted:${leg.id}`, unrouted = array(await step.store.load(key) ?? []).map(String);
  let last = "unsupported";
  for (const [index, provider] of step.providers.entries()) {
    if (unrouted.includes(provider)) continue;
    // The first provider keeps the leg's own id: stores hold it.
    const { placed, id } = await attempts(step, leg, index ? `${leg.id}.${provider}` : leg.id, provider, wallet);
    const created = await step.store.load(`bridge:${step.moveId}:${id}:identity`) !== undefined;
    if (placed !== "unsupported" || created || index === step.providers.length - 1) return placed;
    unrouted.push(provider);
    await step.store.save(key, unrouted);
    last = placed;
  }
  return last;
}

/** A bridge of `leg` through `provider`, retried while one ends with nothing debited. */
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
/** The LaMarge venue of an endpoint: its own, or the escrow venue on a wallet's chain (none on BSC). */
export const moveVenue = (endpoint: MoveRequest["from"]) => endpoint.venue === "wallet" ? ESCROW_VENUES.find(venue => CHAINS[venue]?.id === endpoint.chain_id) : endpoint.venue;
const PAYING = new Set(["PREPARED", "RESERVED"]);
/** The least a take to a wallet on `to` must deliver for its recipient to receive `least` (Polygon's swap bound, rounded up). */
function deliveryFloor(to: string, least: bigint): bigint {
  const bps = BigInt(WALLET_SWAP_MIN_BPS), out = to === "polymarket" ? (least * 10_000n + bps - 1n) / bps : least;
  insist(minimumReceived(to, out) >= least, "Invalid delivery floor");
  return out;
}

/**
 * Moves `amount_in` from `from` to `to`: LaMarge's makers as far as they fill at the floor rate, then an external bridge for
 * the rest, once LaMarge's debit is fixed. A Polymarket, GMX or Aster origin first withdraws to the signer's wallet. An
 * unpaid LaMarge part frees its share: what its funding withdrawal moved is bridged from the wallet, the rest stays
 * unallocated as `lamarge_unpaid`. A route from Lighter or Aster is signed at once (`RouteOptions.grouped`), its delivery
 * between kept in escrow; one LaMarge cannot group goes leg by leg, except through GMX, whose second take would need the
 * payer's own `transferOut` and its gas: it ends unpaid. Run the same request with the same store to resume.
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
    const from = moveVenue(request.from), chain = from ? CHAINS[from] : undefined;
    const wallet = chain ? { chain_id: chain.id, token: chain.token } : null;

    const lamarge = plan.route, freed: unknown = await store.load(`${key}:freed`);
    let withdrawn = typeof freed === "string" ? BigInt(freed) : null;
    const runLamarge = async (path: Route, accept: () => void) => {
      const to = required(moveVenue(request.to), "No LaMarge venue on the destination chain");
      const conversion = request.from.venue === "wallet" && same(request.from.token, POLYGON_USDC) ? { amount_in: plan.budget, min_out: path.amount_in } : undefined;
      const walletDestination = request.to.venue === "wallet";
      insist(from && path.from === from && path.to === to && (conversion !== undefined || path.amount_in === plan.budget) && (!walletDestination || same(request.to.token, CHAINS[to]?.walletToken)),
        "LaMarge's part differs from the move");
      // To a Polygon wallet, the pUSD floor must cover the USDC floor after the swap bound.
      const part = floor(uint(plan.budget)), least = walletDestination ? deliveryFloor(to, part) : part;
      const guarded: BeforeSigning = async signing => {
        if (walletDestination && signing.kind === "take" && signing.input.destination === "wallet") {
          insist(uint(signing.prepared.take.minimum_received?.amount ?? "0") >= part, "The take delivers less than the move's floor");
        }
        if (walletDestination && signing.kind === "route") {
          insist(uint(signing.preparation.second.take.minimum_received?.amount ?? "0") >= part, "The route delivers less than the move's floor");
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
      // The first take's floor is its pro-rata share; the second keeps the part's whole floor.
      const via = required(first).to, planned: RouteRequest = { ...common, via, min_out: partFloor(uint(required(first).amount_out), least, uint(path.amount_out)).toString(),
        then: { amount_in: second.amount_in, min_out: least.toString(), max_fee_bps: request.max_fee_bps }, then_transfer_id: await stored("then") };
      const run = async (grouped: boolean) => runRoute(client, signer, { ...planned, transfer_id: await stored("transfer") },
        { ...options, beforeSigning: guarded, keepFloor: true, grouped, onIntent: remember, onStage: stage => { if (stage === "relaying" && !options.sequential) accept(); } });
      // One already running leg by leg, as an earlier SDK ran them all, goes on so.
      const signing = await stored("signing") ?? (common.transfer_id === undefined && groupable(from, via) ? "at_once" : "leg_by_leg");
      if (signing === "at_once") {
        await store.save(`${key}:signing`, signing);
        try {
          const { first: paid } = await run(true);
          if (paid.length > 0 && paid.every(fill => fill.state === "EXPIRED" && fill.payment_leg === "NONE")) throw new RouteUnpaid("The route's first take was never paid");
          accept();
          return;
        } catch (error) {
          if (!(error instanceof RouteAbandoned)) throw error;
          if (via === "gmx" && await unsignedReserved(step, error.transferId)) throw error;
          await store.save(`${key}:signing`, "leg_by_leg");
        }
      }
      await run(false);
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
          withdrawn = ended.error instanceof RouteUnpaid ? 0n : await release(step, await stored("transfer"), ended.error).catch((error: unknown) => {
            throw error instanceof QuoteUnavailable ? new MovePending(move.id, "route", { cause: error }) : error;
          });
          await amendPart(store, request, "lamarge", { amount: withdrawn.toString(), credit: withdrawn.toString() });
          await store.save(`${key}:freed`, withdrawn.toString());
        } else if (request.from.venue !== "hyperliquid" && !move.closed_at) {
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
          unplaced(external, plan.blocked);
          legs.push({ id: `${move.id}.r`, amount: recovered, fromWallet: true });
        } else if (request.from.venue === "polymarket" || request.from.venue === "gmx" || request.from.venue === "aster") {
          // A freed share with no priced bridge stays on the origin.
          const counted = await countedPart(store, request, request.from.venue === "gmx" ? "gmx" : "withdrawal");
          const unpriced = counted !== undefined ? external - BigInt(counted) : lamarge && withdrawn !== null && uint(plan.budget) > withdrawn ? uint(plan.budget) - withdrawn : 0n;
          unplaced(unpriced, "lamarge_unpaid");
          const bridged = external - unpriced;
          if (request.from.venue === "aster") {
            const done = bridged > 0n ? await asterToWallet(step, bridged, () => asterWithdrawal(step, bridged, plan)) : { moved: 0n, fee: 0n, own: false };
            if (typeof done === "string") {
              unplaced(bridged, done);
              if (done === "arrival_unseen") reason = done;
            }
            // Below a millionth, past Aster's withdrawable, or another store's smaller withdrawal: the rest is left unallocated.
            const rest = typeof done === "string" || done.moved === 0n ? 0n : bridged - done.moved - done.fee;
            if (rest > 0n) unplaced(rest, rest < ASTER_WITHDRAWAL_STEP ? "below_minimum" : typeof done !== "string" && done.own ? "withdrawal_refused" : "withdrawal_recorded");
            const moved = typeof done === "string" ? 0n : done.moved;
            legs.push({ id: `${move.id}.b`, amount: moved + recovered, fromWallet: true, originFee: typeof done !== "string" && moved > 0n ? done.fee : 0n });
          } else {
            const moved = bridged === 0n ? 0n : await toWallet(step, request.from.venue, bridged);
            if (moved < bridged) unplaced(bridged, "withdrawal_refused");
            legs.push({ id: `${move.id}.b`, amount: moved + recovered, fromWallet: true });
          }
        } else if (request.from.venue === "lighter") {
          // Lighter's fee comes on top; the floor still covers the whole part.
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
            // Aster's withdrawal stays in the BSC wallet for a later move from there.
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
    // A second take no book pays the floor for waits on the intermediate venue.
    await running?.catch((error: unknown) => { throw error instanceof QuoteUnavailable ? new MovePending(move.id, "route", { cause: error }) : error; });
    return checkMove(await client.call("getMove", { path: { id: move.id }, signal }));
  });
}
