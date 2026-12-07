import { expect, test } from "bun:test";
import { bridge, type MoveRequest } from "./bridge.ts";
import { apiError, bridgeApi, countingSigner, mockApi, type Handler } from "./mock.test.ts";
import { moveFunds, movePlan, moveVenue, type Move } from "./move.ts";
import { CHAINS, EIP712Domain, minimumReceived, schemas } from "./protocol/protocol.ts";
import { POLYGON_FUNDING_CONVERTER, POLYGON_USDC } from "./conversion.ts";
import { RELAY, bridgeTransactions } from "./protocol/relay.ts";
import { address, record, required } from "./protocol/validation.ts";
import type { BeforeSigning, Hex } from "./signer.ts";
import { memoryStore } from "./store.ts";

const payer = `0x${"11".repeat(20)}` as const, hash = `0x${"22".repeat(32)}` as const, created = new Date().toISOString();
const pusd = required(CHAINS.polymarket).token, usdc = required(CHAINS.hyperliquid).token;
type Venue = MoveRequest["from"]["venue"];
const terms = (from: Venue, to: Venue, min_out = "99000000", amount_in = "100000000"): MoveRequest =>
  ({ client_move_id: "move-a", from: { venue: from }, to: { venue: to }, amount_in, min_out, payer, recipient: payer });
const lamarge = (from: string, to: string, amountIn: string, amountOut: string, destination = "venue") => ({ budget: amountIn, route: { from, to, amount_in: amountIn, amount_out: amountOut, capped: false,
  destination, minimum_received: null, legs: [{ from, to, amount_in: amountIn, amount_out: amountOut, parts: 1, taker_fee: "0", taker_fee_bps: 0 }] } });
const quote = (parts: { lamarge?: unknown; bridge?: string; unallocated?: string; reason?: string }) => ({
  lamarge: parts.lamarge ?? null, lamarge_unavailable: parts.lamarge ? null : "no_deposit",
  bridge: parts.bridge ? { provider: "relay", amount_in: parts.bridge, amount_out: parts.bridge, minimum_out: parts.bridge, account_credit: null, wallet_surplus: null, eta_seconds: 10 } : null,
  bridge_unavailable: parts.reason ?? null, unallocated: parts.unallocated ?? "0", unallocated_reason: parts.reason ?? null });

function scenario(request: MoveRequest, plan: ReturnType<typeof quote>, extra: Record<string, Handler> | ((server: ReturnType<typeof bridgeApi>) => Record<string, Handler>) = {}) {
  const server = bridgeApi({ ...request, id: "move-1" });
  const routes = typeof extra === "function" ? extra(server) : extra;
  const move: Move = { id: "move-1", client_move_id: request.client_move_id, from: request.from, to: request.to, amount_in: request.amount_in, min_out: request.min_out, payer, recipient: request.recipient,
    max_fee_bps: null, transfers: [], withdrawals: [], direct: [], bridges: [], closed_at: null, unallocated: null, unallocated_reason: null, state: "open", created_at: created };
  const view = () => ({ ...move, bridges: structuredClone(server.bridges) });
  const api = mockApi({
    "GET /v1/moves/quote": () => plan,
    "POST /v1/moves": () => view(),
    "GET /v1/moves/move-1": () => view(),
    "POST /v1/moves/move-1/close": body => { Object.assign(move, { closed_at: created, state: "settling", unallocated: body.unallocated, unallocated_reason: body.unallocated_reason }); return view(); },
    ...server.routes,
    ...routes,
  }, server.fallback);
  const sent: { chainId: number; to: Hex; data: Hex }[] = [];
  const signer = Object.assign(countingSigner(payer), { sendTransaction: async (tx: { chainId: number; to: Hex; data: Hex }, callback?: (hash: Hex) => void | Promise<void>) => {
    sent.push(tx);
    if (tx.to !== RELAY.depository) server.funds.allowance = 10n ** 30n;
    await callback?.(hash);
    return hash;
  } });
  const store = memoryStore();
  return { ...api, server, signer, sent, store, run: (beforeSigning?: BeforeSigning, sequential?: boolean) => moveFunds(api.client, signer, request, { store, pollMs: 1, beforeSigning, sequential }) };
}

/** A LaMarge transfer whose take is paid, or ends unpaid after its funding withdrawal of `withdrawn`. */
function transferRoutes(withdrawn?: string): Record<string, Handler> {
  let intent: Record<string, unknown> | undefined;
  const fill = withdrawn ? { state: "EXPIRED", signed_at: null, payment_leg: "NONE" } : { state: "PAID", signed_at: created, payment_leg: "CLAIMED" };
  return {
    "POST /v1/transfers": body => {
      if (String(body.client_transfer_id).startsWith("retry:")) return apiError(409, "STATE_CONFLICT", "no liquidity");
      intent ??= { ...body, id: "transfer-1", client_take_id: "take-client-1", funding: "venue", destination: body.destination ?? "venue", from_chain_id: required(CHAINS[String(body.from)]).id,
        to_chain_id: required(CHAINS[String(body.to)]).id, withdrawal_preparation: null, take_id: "take-1", take_final: Boolean(withdrawn), previous_transfer_id: null, continuable: null,
        cancelled_at: null, created_at: created, funding_plan: null, funding_plan_error: null, grouped: null,
        withdrawal: withdrawn ? { id: "w-1", venue: body.from, kind: "withdrawal", amount: withdrawn, destination: payer, from_dex: null, state: "relayed", venue_ref: null, error: null, created_at: created, relayed_at: created } : null };
      return intent;
    },
    "GET /v1/transfers/transfer-1": () => intent,
    "GET /v1/takes/take-1": () => ({ take: { id: "take-1", fills: [{ id: "fill-1", take_id: "take-1", maker_leg: "NONE", transactions: [], delivery_hash: null, payment_locked_at: null, maker_claimed_at: null, ...fill }] }, to_sign: [] }),
  };
}

test("an endpoint maps to its account's venue, or the escrow venue on its wallet's chain", () => {
  expect(moveVenue({ venue: "lighter" })).toBe("lighter");
  expect(moveVenue({ venue: "wallet", chain_id: 42161, token: `0x${"44".repeat(20)}` })).toBe("gmx");
  expect(moveVenue({ venue: "wallet", chain_id: 56, token: `0x${"55".repeat(20)}` })).toBeUndefined();
});

test("LaMarge fills first, then the bridge carries the rest from HyperCore once its payment is accepted", async () => {
  const s = scenario(terms("hyperliquid", "polymarket"), quote({ lamarge: lamarge("hyperliquid", "polymarket", "40000000", "40100000"), bridge: "60000000" }), transferRoutes());
  const move = await s.run();
  expect(s.bodies["POST /v1/transfers"]?.[0]).toMatchObject({ client_transfer_id: "move-1.t", move_id: "move-1", amount_in: "40000000", min_out: "39600000" });
  expect(s.calls.indexOf("POST /v1/transfers")).toBeLessThan(s.calls.indexOf("POST /v1/moves/move-1/bridges"));
  expect(s.bodies["POST /v1/moves/move-1/bridges"]).toEqual([{ client_bridge_id: "move-1.b", amount_in: "60000000" }]);
  expect(s.server.bridges[0]).toMatchObject({ state: "submitting", account_credit: "59400000" });
  expect(s.signer.kinds).toEqual(["NonceMapping", "HyperliquidTransaction:SendAsset"]);
  expect(s.bodies["POST /v1/moves/move-1/close"]).toEqual([{ unallocated: "0", unallocated_reason: null }]);
  expect(move.state).toBe("settling");
  await s.run();
  expect([s.signer.signed, s.server.bridges.length, s.bodies["POST /v1/moves/move-1/close"]?.length, s.bodies["POST /v1/transfers"]?.length]).toEqual([2, 1, 1, 1]);
});

test("a move interrupted before its bridge is signed resumes without paying LaMarge again", async () => {
  const s = scenario(terms("hyperliquid", "polymarket"), quote({ lamarge: lamarge("hyperliquid", "polymarket", "40000000", "40100000"), bridge: "60000000" }), transferRoutes());
  await expect(s.run(signing => { if (signing.kind === "bridge") throw new Error("later"); })).rejects.toThrow("later");
  expect([s.server.bridges.length, s.signer.signed, s.calls.includes("POST /v1/moves/move-1/close")]).toEqual([1, 0, false]);
  expect((await s.run()).state).toBe("settling");
  expect([s.bodies["POST /v1/transfers"]?.length, s.server.bridges.length, s.signer.signed]).toEqual([1, 1, 2]);
});

test("a move LaMarge cannot take goes whole through the bridge, its account credited at least the floor", async () => {
  const s = scenario(terms("hyperliquid", "aster", "99000000000000000000"), quote({ bridge: "100000000" }));
  await s.run();
  expect(s.calls).not.toContain("POST /v1/transfers");
  expect(s.server.bridges[0]).toMatchObject({ amount_in: "100000000", account_credit: "99000000000000000000", state: "submitting" });
  expect(s.bodies["POST /v1/moves/move-1/close"]).toEqual([{ unallocated: "0", unallocated_reason: null }]);
});

test("a Polymarket origin withdraws to the signer under the move, then bridges from that wallet", async () => {
  const typed = { types: { EIP712Domain, ...schemas.Withdraw }, primaryType: "Withdraw",
    domain: { name: "Polymarket", version: "1", chainId: 137, verifyingContract: "0xdca4af75705dbb50f62437045aff9921947917d2" },
    message: { account: payer, token: pusd, amount: "100000000", fee: "0", to: payer, salt: 5, ts: Math.floor(Date.now() / 1000) } };
  const s = scenario(terms("polymarket", "hyperliquid"), quote({ bridge: "100000000" }), {
    "GET /v1/balances": () => [{ venue: "polymarket", address: payer, venue_wallet: `0x${"33".repeat(20)}` }],
    "POST /v1/withdrawals/prepare": () => ({ typed_data: typed }),
    "POST /v1/withdrawals": () => ({ id: "w-1", venue: "polymarket", kind: "withdrawal", amount: "100000000", destination: payer, from_dex: null, state: "relayed", venue_ref: null, error: null, created_at: created, relayed_at: created }),
  });
  await s.run();
  expect(record(s.bodies["POST /v1/withdrawals"]?.[0]).move_id).toBe("move-1");
  expect(s.bodies["POST /v1/moves/move-1/bridges"]).toEqual([{ client_bridge_id: "move-1.b", amount_in: "100000000", from_wallet: { chain_id: 137, token: pusd } }]);
  const built = bridgeTransactions(required(s.server.bridges[0]).order.id, { venue: "wallet", chain_id: 137, token: pusd }, payer, 100_000_000n);
  expect(s.sent).toEqual([{ chainId: 137, to: address(pusd), data: built.approve.data }, { chainId: 137, to: RELAY.depository, data: built.deposit.data }]);
  expect(s.bodies["POST /v1/moves/move-1/close"]).toEqual([{ unallocated: "0", unallocated_reason: null }]);
});

test("an unpaid LaMarge part is bridged from the wallet its withdrawal reached; nothing more leaves the origin", async () => {
  const request = terms("hyperliquid", "polymarket");
  const s = scenario(request, quote({ lamarge: lamarge("hyperliquid", "polymarket", "40000000", "40100000"), bridge: "60000000" }), transferRoutes("40000000"));
  await s.run();
  expect(s.server.bridges.map(entry => [entry.client_bridge_id, entry.amount_in, entry.from.venue])).toEqual([["move-1.b", "60000000", "hyperliquid"], ["move-1.r", "40000000", "wallet"]]);
  expect(s.sent.map(tx => `${tx.chainId}:${tx.to}`)).toEqual([`999:${usdc}`, `999:${RELAY.depository}`]);
  expect(s.bodies["POST /v1/moves/move-1/close"]).toEqual([{ unallocated: "0", unallocated_reason: null }]);
  for (const from_wallet of [null, { chain_id: 999, token: usdc }]) {
    await expect(bridge(s.client, s.signer, "move-1", { terms: request, client_bridge_id: `extra-${from_wallet ? "wallet" : "origin"}`, amount_in: "1", from_wallet }, { store: s.store })).rejects.toThrow("exceed");
  }
  expect(s.server.bridges).toHaveLength(2);
});

test("from a Polymarket origin, a freed share the plan priced no bridge for stays there: only the bridge's share is withdrawn", async () => {
  const typed = { types: { EIP712Domain, ...schemas.Withdraw }, primaryType: "Withdraw",
    domain: { name: "Polymarket", version: "1", chainId: 137, verifyingContract: "0xdca4af75705dbb50f62437045aff9921947917d2" },
    message: { account: payer, token: pusd, amount: "60000000", fee: "0", to: payer, salt: 5, ts: Math.floor(Date.now() / 1000) } };
  const s = scenario(terms("polymarket", "hyperliquid"), quote({ lamarge: lamarge("polymarket", "hyperliquid", "40000000", "40100000"), bridge: "60000000" }), {
    ...transferRoutes("10000000"),
    "GET /v1/balances": () => [{ venue: "polymarket", address: payer, venue_wallet: `0x${"33".repeat(20)}` }],
    "POST /v1/withdrawals/prepare": () => ({ typed_data: typed }),
    "POST /v1/withdrawals": () => ({ id: "w-2", venue: "polymarket", kind: "withdrawal", amount: "60000000", destination: payer, from_dex: null, state: "relayed", venue_ref: null, error: null, created_at: created, relayed_at: created }),
  });
  await s.run();
  expect(s.bodies["POST /v1/withdrawals/prepare"]).toEqual([{ venue: "polymarket", amount: "60000000", to: "signer" }]);
  expect(s.server.bridges.map(entry => [entry.client_bridge_id, entry.amount_in, entry.from.venue])).toEqual([["move-1.b", "70000000", "wallet"]]);
  expect(s.bodies["POST /v1/moves/move-1/close"]).toEqual([{ unallocated: "30000000", unallocated_reason: "lamarge_unpaid" }]);
});

test("a withdrawal an earlier SDK counted for the whole freed share keeps its amount", async () => {
  const typed = { types: { EIP712Domain, ...schemas.Withdraw }, primaryType: "Withdraw",
    domain: { name: "Polymarket", version: "1", chainId: 137, verifyingContract: "0xdca4af75705dbb50f62437045aff9921947917d2" },
    message: { account: payer, token: pusd, amount: "90000000", fee: "0", to: payer, salt: 5, ts: Math.floor(Date.now() / 1000) } };
  const s = scenario(terms("polymarket", "hyperliquid"), quote({ lamarge: lamarge("polymarket", "hyperliquid", "40000000", "40100000"), bridge: "60000000" }), {
    "GET /v1/balances": () => [{ venue: "polymarket", address: payer, venue_wallet: `0x${"33".repeat(20)}` }],
    "POST /v1/withdrawals/prepare": () => ({ typed_data: typed }),
    "POST /v1/withdrawals": () => ({ id: "w-2", venue: "polymarket", kind: "withdrawal", amount: "90000000", destination: payer, from_dex: null, state: "relayed", venue_ref: null, error: null, created_at: created, relayed_at: created }),
  });
  await s.store.save("move:move-a:parts", [{ ref: "lamarge", amount: "10000000", from: "origin", credit: "10000000" }, { ref: "withdrawal", amount: "90000000", from: "origin" }]);
  await s.store.save("move:move-a:freed", "10000000");
  await s.run();
  expect(s.bodies["POST /v1/withdrawals/prepare"]).toEqual([{ venue: "polymarket", amount: "90000000", to: "signer" }]);
  expect(s.bodies["POST /v1/moves/move-1/close"]).toEqual([{ unallocated: "0", unallocated_reason: null }]);
});

test("a move from BSC, where LaMarge has no venue, goes whole through the bridge", async () => {
  const bsc = { venue: "wallet" as const, chain_id: 56, token: required(CHAINS.aster).token };
  const s = scenario({ ...terms("wallet", "hyperliquid", "99000000", "100000000000000000000"), from: bsc }, quote({ bridge: "100000000000000000000" }));
  await s.run();
  expect(s.server.bridges.map(entry => [entry.amount_in, entry.from.chain_id])).toEqual([["100000000000000000000", 56]]);
  expect(s.sent.map(tx => tx.chainId)).toEqual([56, 56]);
  expect(s.bodies["POST /v1/moves/move-1/close"]).toEqual([{ unallocated: "0", unallocated_reason: null }]);
});

test("to a Polygon wallet, the take's pUSD floor covers the native-USDC floor after the swap bound", async () => {
  const usdcWallet = { venue: "wallet" as const, chain_id: 137, token: POLYGON_USDC };
  const s = scenario({ ...terms("hyperliquid", "wallet"), to: usdcWallet }, quote({ lamarge: lamarge("hyperliquid", "polymarket", "100000000", "100100000", "wallet") }), transferRoutes());
  await s.run();
  expect(s.bodies["POST /v1/transfers"]?.[0]).toMatchObject({ destination: "wallet", min_out: "99049525", move_id: "move-1" });
  expect(minimumReceived("polymarket", 99_049_525n)).toBeGreaterThanOrEqual(99_000_000n);
  expect(s.bodies["POST /v1/moves/move-1/close"]).toEqual([{ unallocated: "0", unallocated_reason: null }]);
});

test("an authorization whose answer failed stays allocated and pending, never unallocated", async () => {
  let fail = true;
  const s = scenario(terms("hyperliquid", "polymarket"), quote({ bridge: "100000000" }), server => ({
    "POST /v1/bridges/bridge-1/signatures": (body, query) => {
      const answer = required(server.fallback("POST /v1/bridges/bridge-1/signatures"))(body, query);
      if (!fail) return answer;
      fail = false;
      return apiError(502, "VENUE_UNAVAILABLE", "provider did not confirm", { reason: "provider_unavailable" });
    },
  }));
  await expect(s.run()).rejects.toMatchObject({ name: "MovePending", reason: "bridge" });
  expect(s.calls).not.toContain("POST /v1/moves/move-1/close");
  await s.run();
  expect(s.bodies["POST /v1/moves/move-1/close"]).toEqual([{ unallocated: "0", unallocated_reason: null }]);
  expect([s.signer.signed, s.server.bridges.length]).toEqual([2, 1]);
});

/** A move whose LaMarge part is a two-take route HyperCore → Polymarket → GMX of `part`, each take delivering 99 % of it; the bridge carries the rest. */
function hopMove(part = "100000000") {
  const out = (BigInt(part) * 99n / 100n).toString();
  const legs = [{ from: "hyperliquid", to: "polymarket" }, { from: "polymarket", to: "gmx" }].map(leg => ({ ...leg, amount_in: part, amount_out: part, parts: 1, taker_fee: "0", taker_fee_bps: 0 }));
  const rest = (100_000_000n - BigInt(part)).toString();
  const plan = quote({ lamarge: { budget: part, route: { from: "hyperliquid", to: "gmx", amount_in: part, amount_out: part, capped: false, destination: "venue", minimum_received: null, legs } }, ...rest === "0" ? {} : { bridge: rest } });
  const intents: Record<string, Record<string, unknown>> = {};
  const claimed = new Date(Date.now() - 60_000).toISOString();
  // The first take delivers 99 for its 100: the price moved after the quote.
  const fill = (take: string) => ({ id: `fill-${take}`, take_id: take, state: "PAID", signed_at: created, payment_leg: "CLAIMED", maker_leg: "CLAIMED", amount_out: out,
    maker_claimed_at: claimed, maker_destination: "venue", transactions: [], delivery_hash: null, payment_locked_at: null });
  const s = scenario(terms("hyperliquid", "gmx"), plan, {
    "POST /v1/transfers": body => {
      const second = body.previous_transfer_id !== undefined, id = second ? "transfer-2" : "transfer-1";
      intents[id] ??= { ...body, id, client_take_id: `client-${id}`, funding: "venue", destination: "venue", from_chain_id: required(CHAINS[String(body.from)]).id,
        to_chain_id: required(CHAINS[String(body.to)]).id, withdrawal_preparation: null, withdrawal: null, take_id: second ? "take-2" : "take-1", take_final: false,
        previous_transfer_id: body.previous_transfer_id ?? null, continuable: second ? null : out, cancelled_at: null, created_at: created, funding_plan: null,
        funding_plan_error: null, grouped: null, ...second ? {} : { then: { ...record(body.then), destination: "venue" } } };
      return intents[id];
    },
    "GET /v1/transfers/transfer-1": () => intents["transfer-1"],
    "GET /v1/transfers/transfer-2": () => intents["transfer-2"],
    "GET /v1/transfers": () => ({ data: [intents["transfer-1"]], has_more: false, next_cursor: null }),
    "GET /v1/takes/take-1": () => ({ take: { id: "take-1", fills: [fill("take-1")] }, to_sign: [] }),
    "GET /v1/takes/take-2": () => ({ take: { id: "take-2", fills: [fill("take-2")] }, to_sign: [] }),
    "GET /v1/balances": () => [{ venue: "polymarket", address: payer, withdrawable: out, withdrawal_fee: "0", read_at: new Date().toISOString(),
      chain_balance: "0", chain_error: null, chain_read_at: new Date().toISOString(), escrow_balance: "0", deposit_balance: "0" }],
  });
  return s;
}

test("a two-take LaMarge part keeps the move's floor on its second take when the first delivers less", async () => {
  const s = hopMove();
  await s.run();
  const [first, second] = required(s.bodies["POST /v1/transfers"]);
  expect(first).toMatchObject({ client_transfer_id: "move-1.t", move_id: "move-1", min_out: "99000000", then: { amount_in: "100000000", min_out: "99000000" } });
  expect(second).toMatchObject({ client_transfer_id: "move-1.t.2", previous_transfer_id: "transfer-1", amount_in: "99000000", min_out: "99000000" });
  expect(record(second).move_id).toBeUndefined();
  expect(s.bodies["POST /v1/moves/move-1/close"]).toEqual([{ unallocated: "0", unallocated_reason: null }]);
});

test("sequential, a hop route's second take is signed before the bridge starts", async () => {
  const signings = async (sequential: boolean) => {
    const s = hopMove("60000000"), order: string[] = [];
    await s.run(signing => { order.push(signing.kind === "take" ? `take ${signing.input.from}` : signing.kind); }, sequential);
    return { order, calls: s.calls };
  };
  const overlapped = await signings(false), sequential = await signings(true);
  expect(overlapped.calls.indexOf("POST /v1/moves/move-1/bridges")).toBeLessThan(overlapped.calls.lastIndexOf("POST /v1/transfers"));
  expect(sequential.calls.indexOf("POST /v1/moves/move-1/bridges")).toBeGreaterThan(sequential.calls.lastIndexOf("POST /v1/transfers"));
  expect(sequential.order.at(-1)).toBe("bridge");
});

test("a bridge the provider has no route for leaves the rest unallocated after LaMarge's part", async () => {
  const s = scenario(terms("hyperliquid", "polymarket"), quote({ lamarge: lamarge("hyperliquid", "polymarket", "40000000", "40100000"), bridge: "60000000" }), {
    ...transferRoutes(),
    "POST /v1/moves/move-1/bridges": () => apiError(400, "VALIDATION_ERROR", "no swap routes found", { reason: "unsupported" }),
  });
  await s.run();
  expect(s.bodies["POST /v1/transfers"]?.[0]).toMatchObject({ amount_in: "40000000", move_id: "move-1" });
  expect(s.bodies["POST /v1/moves/move-1/close"]).toEqual([{ unallocated: "60000000", unallocated_reason: "unsupported" }]);
  expect(s.signer.signed).toBe(0);
});

test("a provider that does not answer leaves the move open for a later run; a lasting refusal closes it", async () => {
  let answer = apiError(502, "VENUE_UNAVAILABLE", "relay timed out", { reason: "provider_unavailable" });
  const s = scenario(terms("hyperliquid", "polymarket"), quote({ bridge: "100000000" }), { "POST /v1/moves/move-1/bridges": () => answer });
  await expect(s.run()).rejects.toMatchObject({ name: "MovePending", reason: "bridge" });
  expect(s.calls).not.toContain("POST /v1/moves/move-1/close");
  answer = apiError(409, "STATE_CONFLICT", "portfolio-margin account", { reason: "hyperliquid_mode" });
  await s.run();
  expect(s.bodies["POST /v1/moves/move-1/close"]).toEqual([{ unallocated: "100000000", unallocated_reason: "hyperliquid_mode" }]);
});

test("a bridge the preview could not quote is tried after LaMarge's part, and once the provider answers the move closes whole", async () => {
  let answer: Response | undefined = apiError(502, "VENUE_UNAVAILABLE", "relay timed out", { reason: "provider_unavailable" });
  const plan = quote({ lamarge: lamarge("hyperliquid", "polymarket", "40000000", "40100000"), unallocated: "60000000", reason: "provider_unavailable" });
  const s = scenario(terms("hyperliquid", "polymarket"), plan, server => ({
    ...transferRoutes(),
    "POST /v1/moves/move-1/bridges": (body, query) => answer ?? required(server.routes["POST /v1/moves/move-1/bridges"])(body, query),
  }));
  await expect(s.run()).rejects.toMatchObject({ name: "MovePending", reason: "bridge" });
  expect(s.calls).not.toContain("POST /v1/moves/move-1/close");
  answer = undefined;
  await s.run();
  expect(s.bodies["POST /v1/transfers"]).toHaveLength(1);
  expect(s.server.bridges.map(entry => [entry.amount_in, entry.state])).toEqual([["60000000", "submitting"]]);
  expect(s.bodies["POST /v1/moves/move-1/close"]).toEqual([{ unallocated: "0", unallocated_reason: null }]);
});

test("from a portfolio-margin Hyperliquid account, a refused LaMarge take leaves its share unallocated, never bridged from the origin", async () => {
  const s = scenario(terms("hyperliquid", "polymarket"), quote({ lamarge: lamarge("hyperliquid", "polymarket", "40000000", "40100000"), unallocated: "60000000", reason: "hyperliquid_mode" }), {
    "POST /v1/transfers": () => apiError(422, "VALIDATION_ERROR", "no executable price", { reason: "no_liquidity" }),
  });
  await s.run();
  expect(s.calls).not.toContain("POST /v1/moves/move-1/bridges");
  expect(s.bodies["POST /v1/moves/move-1/close"]).toEqual([{ unallocated: "100000000", unallocated_reason: "hyperliquid_mode" }]);
});

test("what no part carries is closed as unallocated, with its reason", async () => {
  const small = scenario(terms("hyperliquid", "polymarket", "2970000", "3000000"), quote({ unallocated: "3000000", reason: "below_minimum" }));
  await small.run();
  expect(small.calls).not.toContain("POST /v1/moves/move-1/bridges");
  expect(small.bodies["POST /v1/moves/move-1/close"]).toEqual([{ unallocated: "3000000", unallocated_reason: "below_minimum" }]);

  const dry = scenario(terms("hyperliquid", "polymarket"), quote({ bridge: "100000000" }), {
    "POST /v1/moves/move-1/bridges": () => apiError(502, "VENUE_UNAVAILABLE", "no liquidity", { reason: "insufficient_liquidity" }),
  });
  await dry.run();
  expect(dry.bodies["POST /v1/moves/move-1/close"]).toEqual([{ unallocated: "100000000", unallocated_reason: "insufficient_liquidity" }]);
  expect(dry.signer.signed).toBe(0);
});

test("concurrent first reads of a move's plan share one quote, and other terms under its id are refused", async () => {
  let quotes = 0;
  const s = scenario(terms("hyperliquid", "polymarket"), quote({ bridge: "100000000" }), { "GET /v1/moves/quote": () => { quotes++; return quote({ bridge: String(quotes * 100000000) }); } });
  const request = terms("hyperliquid", "polymarket");
  const [a, b] = await Promise.all([movePlan(s.client, request, s.store), movePlan(s.client, request, s.store)]);
  expect([quotes, a, (await s.store.load("move:move-a:plan"))]).toEqual([1, b, a]);
  await expect(movePlan(s.client, { ...request, amount_in: "1" }, s.store)).rejects.toThrow("Stored move request changed");
});

test("an unpaid part whose conversion is still prepared is left to it: the move ends on the error that stopped it", async () => {
  const polygon = required(CHAINS.polymarket), now = Date.now();
  const nativeWallet = { venue: "wallet" as const, chain_id: 137, token: POLYGON_USDC };
  const conversion = { id: "conversion-1", amount_in: "100000000", min_out: "100000000", chain_id: 137, escrow: polygon.escrow, payer, token: POLYGON_USDC,
    converter: POLYGON_FUNDING_CONVERTER, nonce: "42", deadline: String(Math.floor(now / 1000) + 1800), state: "prepared", attempts: [], received: null, tx_hash: null };
  let intent: Record<string, unknown> | undefined;
  const s = scenario({ ...terms("wallet", "hyperliquid", "100000000"), from: nativeWallet }, quote({ lamarge: lamarge("polymarket", "hyperliquid", "100000000", "100000000") }), {
    "POST /v1/transfers": body => {
      intent ??= { ...body, id: "transfer-1", client_take_id: "take-client-1", funding: "wallet", destination: "venue", from_chain_id: 137, to_chain_id: required(CHAINS.hyperliquid).id,
        withdrawal_preparation: null, withdrawal: null, take_id: null, take_final: false, previous_transfer_id: null, continuable: null, cancelled_at: null, created_at: created,
        funding_plan: null, funding_plan_error: null, grouped: null, conversion: { ...conversion } };
      return intent;
    },
    "GET /v1/transfers/transfer-1": () => intent,
    "POST /v1/transfers/transfer-1/conversion/prepare": () => ({ ...conversion }),
    "DELETE /v1/transfers/transfer-1": () => apiError(409, "STATE_CONFLICT", "resolve conversion before dismissing this transfer"),
    "GET /v1/venues": () => [{ id: "polymarket", enabled: true, chain: { ...polygon, permit: undefined, decimals: 6,
      wallet_funding: { token: polygon.token, decimals: 6, conversion: { token: POLYGON_USDC, converter: POLYGON_FUNDING_CONVERTER, decimals: 6, min_out_bps: 9995 } } } }],
    // The wallet holds 0.13 USDC of the 100 the conversion takes.
    "GET /v1/wallets/polymarket": () => ({ venue: "polymarket", address: payer, chain_id: 137, escrow: polygon.escrow, token: polygon.token, decimals: 6, wallet: "0", available: "0",
      spendable_wallet: "0", spendable_available: "0", observed_at: new Date(now).toISOString(), payment_setup: { address: payer },
      conversion: { token: POLYGON_USDC, balance: "130000", allowance: "0" } }),
  });
  await expect(s.run()).rejects.toThrow("USDC balance too low");
  expect(s.calls).not.toContain("DELETE /v1/transfers/transfer-1");
  expect(s.sent).toEqual([]);
});
