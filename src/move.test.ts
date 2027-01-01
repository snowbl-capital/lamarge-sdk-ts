import { expect, test } from "bun:test";
import { keccak256 } from "viem";
import { bridge, MovePending, type Bridge, type MoveRequest } from "./bridge.ts";
import { acrossOrder, bybit, apiError, bridgeApi, countingSigner, mockApi, type Handler } from "./mock.test.ts";
import { moveFunds, movePlan, moveQuery, moveVenue, type Move } from "./move.ts";
import { asterWithdrawal, CHAINS, EIP712Domain, minimumReceived, schemas } from "./protocol/protocol.ts";
import { POLYGON_FUNDING_CONVERTER, POLYGON_USDC } from "./conversion.ts";
import { RELAY, bridgeTransactions } from "./protocol/relay.ts";
import { ACROSS_POOLS, ACROSS_PUSD } from "./protocol/across.ts";
import { CCTP, CCTP_DOMAINS } from "./protocol/cctp.ts";
import { address, array, hex, record, required } from "./protocol/validation.ts";
import { TransactionNotSent, type BeforeSigning, type Hex } from "./signer.ts";
import { memoryStore } from "./store.ts";

const payer = `0x${"11".repeat(20)}` as const, hash = `0x${"22".repeat(32)}` as const, created = new Date().toISOString();
const pusd = required(CHAINS.polymarket).token, usdc = required(CHAINS.hyperliquid).token;
type Venue = MoveRequest["from"]["venue"];
const terms = (from: Venue, to: Venue, min_out = "99000000", amount_in = "100000000"): MoveRequest =>
  ({ client_move_id: "move-a", from: { venue: from }, to: { venue: to }, amount_in, min_out, payer, recipient: payer });
const lamarge = (from: string, to: string, amountIn: string, amountOut: string, destination = "venue") => ({ budget: amountIn, route: { from, to, amount_in: amountIn, amount_out: amountOut, capped: false,
  destination, minimum_received: null, legs: [{ from, to, amount_in: amountIn, amount_out: amountOut, parts: 1, taker_fee: "0", taker_fee_bps: 0 }] } });
const RELAY_PROVIDER: Bridge["provider"] = "relay";
const quote = (parts: { lamarge?: unknown; bridge?: string; unallocated?: string; reason?: string; origin?: string }) => ({
  lamarge: parts.lamarge ?? null, lamarge_unavailable: parts.lamarge ? null : "no_deposit",
  bridge: parts.bridge ? { provider: RELAY_PROVIDER, amount_in: parts.bridge, amount_out: parts.bridge, minimum_out: parts.bridge, account_credit: null, wallet_surplus: null,
    fees: { provider: "0", gas: null, origin: parts.origin ?? "0" }, eta_seconds: 10 } : null,
  bridge_unavailable: parts.reason ?? null, unallocated: parts.unallocated ?? "0", unallocated_reason: parts.reason ?? null,
  mode: "fast" as const, amount_out: "0", eta_seconds: 10, modes: { fast: null, cheapest: null } });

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
  return { ...api, server, signer, sent, store, move, run: (beforeSigning?: BeforeSigning, sequential?: boolean, arrivalWaitMs?: number) =>
    moveFunds(api.client, signer, request, { store, pollMs: 1, beforeSigning, sequential, arrivalWaitMs }) };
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

test("a Polymarket origin withdraws to the signer under the move, then bridges from that wallet, by Relay or by Across", async () => {
  const typed = { types: { EIP712Domain, ...schemas.Withdraw }, primaryType: "Withdraw",
    domain: { name: "Polymarket", version: "1", chainId: 137, verifyingContract: "0xdca4af75705dbb50f62437045aff9921947917d2" },
    message: { account: payer, token: pusd, amount: "100000000", fee: "0", to: payer, salt: 5, ts: Math.floor(Date.now() / 1000) } };
  const routes = {
    "GET /v1/balances": () => [{ venue: "polymarket", address: payer, venue_wallet: `0x${"33".repeat(20)}` }],
    "POST /v1/withdrawals/prepare": () => ({ typed_data: typed }),
    "POST /v1/withdrawals": () => ({ id: "w-1", venue: "polymarket", kind: "withdrawal", amount: "100000000", destination: payer, from_dex: null, state: "relayed", venue_ref: null, error: null, created_at: created, relayed_at: created }),
  };
  const plan = quote({ bridge: "100000000" }), s = scenario(terms("polymarket", "hyperliquid"), plan, routes);
  await s.run();
  expect(record(s.bodies["POST /v1/withdrawals"]?.[0]).move_id).toBe("move-1");
  expect(s.bodies["POST /v1/moves/move-1/bridges"]).toEqual([{ client_bridge_id: "move-1.b", amount_in: "100000000", from_wallet: { chain_id: 137, token: pusd } }]);
  const built = bridgeTransactions(required(s.server.bridges[0]).order.id, { venue: "wallet", chain_id: 137, token: pusd }, payer, 100_000_000n);
  expect(s.sent).toEqual([{ chainId: 137, to: address(pusd), data: built.approve.data }, { chainId: 137, to: RELAY.depository, data: built.deposit.data }]);
  expect(s.bodies["POST /v1/moves/move-1/close"]).toEqual([{ unallocated: "0", unallocated_reason: null }]);
  // Across takes no pUSD: its periphery is approved for exactly it, and swaps it.
  const across = scenario(terms("polymarket", "gmx"), { ...plan, bridge: { ...required(plan.bridge), provider: "across" } }, routes);
  across.server.funds.spender = ACROSS_PUSD.periphery;
  await across.run();
  const [approve, call] = array(record(required(across.server.bridges[0]).order.data).transactions).map(record);
  expect(across.sent.map(tx => [tx.chainId, tx.to, tx.data] as unknown[])).toEqual([[137, address(pusd), required(approve).data], [137, ACROSS_PUSD.periphery, required(call).data]]);
  expect(required(across.sent[0]).data).toEndWith(100_000_000n.toString(16));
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

for (const [chain_id, token] of [[8453, "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"], [1, "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"]] as const) {
  const from = { venue: "wallet" as const, chain_id, token };
  for (const [venue, min] of [["hyperliquid", "99000000"], ["polymarket", "99000000"], ["gmx", "99000000"], ["aster", "99000000000000000000"]] as const) {
    test(`a move from a wallet on chain ${chain_id} to ${venue} approves and deposits USDC there through Relay`, async () => {
      const s = scenario({ ...terms("wallet", venue, min), from }, quote({ bridge: "100000000" }));
      const seen: unknown[] = [];
      await s.run(signing => { seen.push(signing.kind === "bridge" ? [signing.step, signing.venue, signing.bridge.from.chain_id] : signing.kind); });
      const built = bridgeTransactions(required(s.server.bridges[0]).order.id, from, payer, 100_000_000n);
      expect(s.sent).toEqual([{ chainId: chain_id, to: address(token), data: built.approve.data }, { chainId: chain_id, to: RELAY.depository, data: built.deposit.data }]);
      expect(seen).toEqual([["approve", "wallet", chain_id], ["deposit", "wallet", chain_id]]);
      expect(s.bodies["POST /v1/moves/move-1/close"]).toEqual([{ unallocated: "0", unallocated_reason: null }]);
    });
  }

  test(`a move from a wallet on chain ${chain_id} burns its USDC there through CCTP`, async () => {
    const plan = quote({ bridge: "100000000" });
    const s = scenario({ ...terms("wallet", "hyperliquid"), from }, { ...plan, bridge: { ...required(plan.bridge), provider: "cctp_fast" as const } });
    s.server.funds.spender = CCTP.tokenMessenger;
    await s.run();
    const [approve, burn] = array(record(required(s.server.bridges[0]).order.data).transactions).map(record);
    expect(s.sent.map(tx => [tx.chainId, tx.to, tx.data] as unknown[])).toEqual([[chain_id, token, required(approve).data], [chain_id, CCTP.tokenMessenger, required(burn).data]]);
  });
}

test("USDC goes to the signer's own address on another chain, by Relay as USDT on BSC too, or by CCTP", async () => {
  const usdc = (chain_id: number) => ({ venue: "wallet" as const, chain_id, token: required(CCTP_DOMAINS.find(d => d.chainId === chain_id)).usdc });
  const usdt = { venue: "wallet" as const, chain_id: 56, token: required(CHAINS.aster).token };
  for (const [from, to, min] of [[usdc(1), usdc(8453), "99000000"], [usdc(42161), usdc(1), "99000000"], [usdc(1), usdt, "99000000000000000000"], [usdc(8453), usdc(137), "99000000"]] as const) {
    const s = scenario({ ...terms("wallet", "wallet", min), from, to }, quote({ bridge: "100000000" }));
    await s.run();
    const built = bridgeTransactions(required(s.server.bridges[0]).order.id, from, payer, 100_000_000n);
    expect(s.sent).toEqual([{ chainId: from.chain_id, to: address(from.token), data: built.approve.data }, { chainId: from.chain_id, to: RELAY.depository, data: built.deposit.data }]);
    if (to === usdt) continue;
    const plan = quote({ bridge: "100000000" });
    const burned = scenario({ ...terms("wallet", "wallet", min), from, to }, { ...plan, bridge: { ...required(plan.bridge), provider: "cctp_standard" as const } });
    burned.server.funds.spender = CCTP.tokenMessenger;
    await burned.run();
    expect(burned.sent.map(tx => [tx.chainId, tx.to as string])).toEqual([[from.chain_id, from.token], [from.chain_id, CCTP.tokenMessenger]]);
  }
});

test("a wallet's burn pays the Hyperliquid account the move names, another's than the signer's, and is never signed for any other", async () => {
  const account = `0x${"ab".repeat(20)}`, stranger = `0x${"33".repeat(20)}`;
  for (const chainId of [1, 8453, 42161]) {
    const from = { venue: "wallet" as const, chain_id: chainId, token: required(CCTP_DOMAINS.find(d => d.chainId === chainId)).usdc };
    const plan = quote({ bridge: "100000000" }), request = { ...terms("wallet", "hyperliquid"), from, recipient: account };
    const cctp = { ...plan, bridge: { ...required(plan.bridge), provider: "cctp_fast" as const } };
    const s = scenario(request, cctp);
    s.server.funds.spender = CCTP.tokenMessenger;
    await s.run();
    expect(record(required(s.server.bridges[0]).order.data)).toMatchObject({ recipient: account, mint_recipient: CCTP.forwarder });
    expect(required(s.sent[1]).data).toContain(account.slice(2));
    // The burn rebuilt whole for another account, the bridge's own fields still naming the right one.
    const diverted = scenario(request, cctp, server => ({ "POST /v1/moves/move-1/bridges": async body => {
      const answer = await server.routes["POST /v1/moves/move-1/bridges"]?.(body, new URLSearchParams());
      if (!(answer instanceof Response)) throw new Error("No bridge created");
      const text = await answer.text(), bridge = record(JSON.parse(text)), order = record(bridge.order);
      return Response.json({ ...bridge, order: { ...order, data: JSON.parse(JSON.stringify(order.data).replaceAll(account.slice(2), stranger.slice(2))) as unknown } }, { status: 201 });
    } }));
    diverted.server.funds.spender = CCTP.tokenMessenger;
    await expect(diverted.run()).rejects.toThrow("recipient");
    expect(diverted.sent).toEqual([]);
  }
});

test("on Base and Ethereum only the signer's own wallet receives: a move to another asks and signs nothing", async () => {
  for (const [from, chain_id] of [["hyperliquid", 8453], ["polymarket", 1]] as const) {
    const to = { venue: "wallet" as const, chain_id, token: required(CCTP_DOMAINS.find(d => d.chainId === chain_id)).usdc };
    const s = scenario({ ...terms(from, "wallet"), to, recipient: bybit }, quote({ bridge: "100000000" }));
    await expect(s.run()).rejects.toThrow("own wallet");
    expect([s.calls, s.sent]).toEqual([[], []]);
  }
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

/** A move whose LaMarge part is a route HyperCore → Polymarket → GMX of `part`, each take delivering 99 %. */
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

/** A move LaMarge fills whole from Lighter to Aster through `via`, its first take `first`, the route in `grouped` state (null: LaMarge refuses to group it). */
function venueMove(via: string, grouped: string | null, first: Record<string, unknown> = {}) {
  const legs = [{ from: "lighter", to: via }, { from: via, to: "aster" }].map(leg => ({ ...leg, amount_in: "100000000", amount_out: "100000000", parts: 1, taker_fee: "0", taker_fee_bps: 0 }));
  const plan = quote({ lamarge: { budget: "100000000", route: { from: "lighter", to: "aster", amount_in: "100000000", amount_out: "100000000", capped: false, destination: "venue", minimum_received: null, legs } } });
  const claimed = new Date(Date.now() - 60_000).toISOString();
  const fill = (take: string) => ({ id: `fill-${take}`, take_id: take, state: "PAID", signed_at: created, payment_leg: "CLAIMED", maker_leg: "CLAIMED", amount_out: "100000000",
    maker_claimed_at: claimed, maker_destination: "escrow", transactions: [], delivery_hash: null, payment_locked_at: null, ...take === "take-1" ? first : {} });
  let intent: Record<string, unknown> | undefined, released = false;
  const s = scenario(terms("lighter", "aster"), plan, {
    "POST /v1/transfers": body => {
      if (body.previous_transfer_id !== undefined || String(body.client_transfer_id).startsWith("retry:")) return apiError(409, "STATE_CONFLICT", "second take");
      return intent ??= { ...body, id: "transfer-1", client_take_id: "client-1", funding: "venue", destination: "venue", from_chain_id: required(CHAINS.lighter).id, to_chain_id: required(CHAINS[via]).id,
        withdrawal_preparation: null, withdrawal: null, take_id: "take-1", take_final: false, previous_transfer_id: null, continuable: "0", cancelled_at: null, created_at: created, funding_plan: null,
        funding_plan_error: null, then: { ...record(body.then), destination: "venue" },
        grouped: grouped && { state: grouped, second_transfer_id: "transfer-2", first_take_id: "take-1", second_take_id: "take-2", commit_by: created } };
    },
    "GET /v1/transfers/transfer-1": () => intent && { ...intent, take_final: released },
    "GET /v1/transfers/transfer-2": () => ({ ...intent, id: "transfer-2", take_id: "take-2", previous_transfer_id: "transfer-1", then: null }),
    "GET /v1/transfers": () => ({ data: [intent], has_more: false, next_cursor: null }),
    "POST /v1/transfers/transfer-1/grouped": () => apiError(409, "STATE_CONFLICT", "leg by leg", { reason: "grouped_unavailable" }),
    "GET /v1/takes/take-1": () => ({ take: { id: "take-1", fills: [released ? { ...fill("take-1"), state: "EXPIRED", maker_leg: "ABANDONED" } : fill("take-1")] }, to_sign: [] }),
    "DELETE /v1/takes/take-1": () => { released = true; return null; },
    "GET /v1/takes/take-2": () => ({ take: { id: "take-2", fills: [fill("take-2")] }, to_sign: [] }),
  });
  return { ...s, close: () => s.bodies["POST /v1/moves/move-1/close"] };
}
/** A first take reserved, nothing signed. */
const reserved = { state: "RESERVED", signed_at: null, payment_leg: "NONE", maker_leg: "NONE", maker_claimed_at: null, maker_destination: null };

test("a route from Lighter through GMX is signed at once: the wallet sends nothing, on any run", async () => {
  const s = venueMove("gmx", "closed");
  const { sendTransaction: _, ...paying } = s.signer;
  await moveFunds(s.client, paying, terms("lighter", "aster"), { store: s.store, pollMs: 1 });
  await moveFunds(s.client, paying, terms("lighter", "aster"), { store: s.store, pollMs: 1 });
  expect(s.sent).toEqual([]);
  expect(s.bodies["POST /v1/transfers"]).toHaveLength(1);
  expect(s.close()).toEqual([{ unallocated: "0", unallocated_reason: null }]);
});

test("through GMX, a route LaMarge cannot group releases its take and ends unpaid, never leg by leg", async () => {
  const s = venueMove("gmx", null, reserved);
  await s.run();
  expect(s.calls).toContain("POST /v1/transfers/transfer-1/grouped");
  expect(s.calls).toContain("DELETE /v1/takes/take-1");
  expect(s.sent).toEqual([]);
  expect(s.signer.signed).toBe(0);
  expect(s.close()).toEqual([{ unallocated: "100000000", unallocated_reason: "provider_unavailable" }]);
});

test("through Hyperliquid, a route LaMarge cannot group goes leg by leg, on every later run too", async () => {
  const s = venueMove("hyperliquid", null);
  for (let run = 0; run < 2; run++) await s.run(undefined, true, 1).catch(() => null);
  expect(s.calls.filter(call => call === "POST /v1/transfers/transfer-1/grouped")).toHaveLength(1);
  expect(s.calls).not.toContain("DELETE /v1/takes/take-1");
  expect(await s.store.load("move:move-a:signing")).toBe("leg_by_leg");
});

test("a move an earlier SDK started leg by leg goes on so, its signed take never asked grouped", async () => {
  const s = venueMove("gmx", null);
  await s.client.call("postTransfer", { body: { client_transfer_id: "move-1.t", from: "lighter", to: "gmx", amount_in: "100000000", min_out: "99000000", max_parts: 8, payer, recipient: payer, move_id: "move-1",
    then: { to: "aster", recipient: payer, amount_in: "100000000", min_out: "99000000" } } });
  await s.store.save("move:move-a:transfer", "transfer-1");
  await s.run(undefined, true, 1).catch(() => null);
  expect(s.calls).not.toContain("POST /v1/transfers/transfer-1/grouped");
  expect(s.calls).toContain("GET /v1/takes/take-1");
});

test("a route signed at once whose first take was never paid frees its whole share", async () => {
  const s = venueMove("gmx", "closed", { ...reserved, state: "EXPIRED", signed_at: created, maker_leg: "ABANDONED" });
  await s.run();
  expect(s.close()).toEqual([{ unallocated: "100000000", unallocated_reason: "provider_unavailable" }]);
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

test("the first quote's mode is asked once, and the plan keeps the provider it took", async () => {
  let asked: URLSearchParams | undefined;
  const s = scenario(terms("hyperliquid", "polymarket"), quote({ bridge: "100000000" }), { "GET /v1/moves/quote": (_, query) => { asked = query; return quote({ bridge: "100000000" }); } });
  const request = terms("hyperliquid", "polymarket");
  const plan = await movePlan(s.client, request, s.store, undefined, "cheapest");
  expect([asked?.get("mode"), plan.provider]).toEqual(["cheapest", "relay"]);
  expect(asked?.get("providers")).toBe("relay,cctp_fast,cctp_standard,across,relay_from_aster,relay_from_lighter,from_base,from_ethereum,to_base,to_ethereum");
  // Without one the SDK asks `fast`.
  await movePlan(s.client, { ...request, client_move_id: "move-c" }, s.store);
  expect(asked?.get("mode")).toBe("fast");
  const { client_move_id: _, ...preview } = request;
  expect([moveQuery(preview).mode, moveQuery(preview).providers]).toEqual(["fast", "relay,cctp_fast,cctp_standard,across,relay_from_aster,relay_from_lighter,from_base,from_ethereum,to_base,to_ethereum"]);
  // A stored plan without a provider reads as Relay's.
  const old = { route: null, budget: "0", unallocated: "0", reason: null, blocked: null };
  await s.store.save("move:move-b:plan", old);
  await s.store.save("move:move-b:request", { ...request, client_move_id: "move-b" });
  expect(await movePlan(s.client, { ...request, client_move_id: "move-b" }, s.store)).toEqual(old);
  await expect(bridge(s.client, s.signer, "move-1", { terms: request, client_bridge_id: "x", amount_in: "1", provider: "teleport" }, { store: s.store })).rejects.toThrow("Unsupported bridge provider");
});

test("a move's narrowing names its providers only and is stored with its plan, which a later run keeps whatever it names; one the SDK cannot carry out is refused", async () => {
  let asked: URLSearchParams | undefined, quotes = 0;
  const s = scenario(terms("hyperliquid", "polymarket"), quote({ bridge: "100000000" }), { "GET /v1/moves/quote": (_, query) => { asked = query; quotes++; return quote({ bridge: "100000000" }); } });
  const request = terms("hyperliquid", "polymarket");
  const run = (providers?: readonly string[]) => moveFunds(s.client, s.signer, request, { store: s.store, pollMs: 1, providers });
  await expect(run(["relay", "teleport"])).rejects.toThrow("Unsupported bridge provider");
  expect(s.calls).toEqual([]);
  await expect(run(["cctp_fast"])).rejects.toThrow("not narrowed to");
  expect([asked?.get("providers"), await s.store.load("move:move-a:plan"), s.calls.includes("POST /v1/moves")]).toEqual(["cctp_fast,from_base,from_ethereum,to_base,to_ethereum", undefined, false]);
  const plan = await movePlan(s.client, request, s.store, undefined, undefined, ["cctp_standard", "relay", "relay"]);
  expect([asked?.get("providers"), plan.providers]).toEqual(["relay,cctp_standard,relay_from_aster,relay_from_lighter,from_base,from_ethereum,to_base,to_ethereum", ["relay", "cctp_standard"]]);
  // Every later run keeps it, whatever it names.
  for (const other of [undefined, ["cctp_fast"]]) expect(await movePlan(s.client, request, s.store, undefined, undefined, other)).toEqual(plan);
  expect((await run([])).state).toBe("settling");
  expect([quotes, s.server.bridges.map(entry => entry.provider)]).toEqual([2, ["relay"]]);
  const { client_move_id: _, ...preview } = request;
  expect([moveQuery(preview, "fast", []).providers, moveQuery(preview, "fast", ["cctp_fast"]).providers]).toEqual(["", "cctp_fast,from_base,from_ethereum,to_base,to_ethereum"]);
});

test("a move planned before narrowings, resumed with one, keeps its plan: its bridge goes through Relay", async () => {
  const s = scenario(terms("hyperliquid", "polymarket"), quote({ bridge: "100000000" }));
  const request = terms("hyperliquid", "polymarket");
  // Stored without narrowing or provider.
  const { provider: _, ...old } = await movePlan(s.client, request, s.store);
  await s.store.save("move:move-a:plan", old);
  expect((await moveFunds(s.client, s.signer, request, { store: s.store, pollMs: 1, providers: ["cctp_fast"] })).state).toBe("settling");
  expect([s.calls.filter(call => call === "GET /v1/moves/quote").length, s.server.bridges.map(entry => entry.provider)]).toEqual([1, ["relay"]]);
});

test("a move narrowed to LaMarge's makers asks for no bridge: a freed share stays in the wallet, unallocated with the rest", async () => {
  let asked: URLSearchParams | undefined;
  // As LaMarge plans a mode naming no provider: the makers' part, the rest unallocated.
  const plan = quote({ lamarge: lamarge("hyperliquid", "polymarket", "40000000", "40100000"), unallocated: "60000000", reason: "unsupported" });
  const s = scenario(terms("hyperliquid", "polymarket"), plan, { ...transferRoutes("40000000"), "GET /v1/moves/quote": (_, query) => { asked = query; return plan; } });
  await moveFunds(s.client, s.signer, terms("hyperliquid", "polymarket"), { store: s.store, pollMs: 1, providers: [] });
  expect(asked?.get("providers")).toBe("");
  expect(s.calls).not.toContain("POST /v1/moves/move-1/bridges");
  expect(s.bodies["POST /v1/moves/move-1/close"]).toEqual([{ unallocated: "100000000", unallocated_reason: "unsupported" }]);
  // Stored with a sentinel provider, read back as none.
  expect([record(await s.store.load("move:move-a:plan")).provider, record(await s.store.load("move:move-a:plan")).providers]).toEqual(["none", []]);
  expect((await movePlan(s.client, terms("hyperliquid", "polymarket"), s.store)).provider).toBeNull();
  await expect(bridge(s.client, s.signer, "move-1", { terms: terms("hyperliquid", "polymarket"), client_bridge_id: "x", amount_in: "1", provider: "none" }, { store: s.store })).rejects.toThrow("Unsupported bridge provider");
});

test("a plan without a provider tries each its narrowing allows in turn, the next only once one answered it has no route, never asking that one again", async () => {
  let answers = [apiError(400, "VALIDATION_ERROR", "no route", { reason: "unsupported" }), apiError(502, "VENUE_UNAVAILABLE", "cctp timed out", { reason: "provider_unavailable" })];
  const s = scenario(terms("hyperliquid", "polymarket"), quote({ unallocated: "100000000", reason: "provider_unavailable" }), { "POST /v1/moves/move-1/bridges": () => required(answers.shift()) });
  const run = () => moveFunds(s.client, s.signer, terms("hyperliquid", "polymarket"), { store: s.store, pollMs: 1, providers: ["cctp_fast", "relay"] });
  await expect(run()).rejects.toMatchObject({ name: "MovePending", reason: "bridge" });
  answers = [apiError(502, "VENUE_UNAVAILABLE", "no liquidity", { reason: "insufficient_liquidity" })];
  await run();
  expect(s.bodies["POST /v1/moves/move-1/close"]).toEqual([{ unallocated: "100000000", unallocated_reason: "insufficient_liquidity" }]);
  const asked = s.bodies["POST /v1/moves/move-1/bridges"] ?? [];
  expect(asked.map(body => [body.client_bridge_id, body.provider])).toEqual([["move-1.b", undefined], ["move-1.b.cctp_fast", "cctp_fast"], ["move-1.b.cctp_fast", "cctp_fast"]]);
  expect(await s.store.load("move:move-a:parts")).toEqual([]);
});

test("a CCTP plan burns from the wallet: the messenger approved when short, then the rebuilt burn, fenced and reported", async () => {
  const arbitrum = { venue: "wallet" as const, chain_id: 42161, token: required(CHAINS.gmx).token };
  const request = { ...terms("wallet", "hyperliquid"), from: arbitrum };
  const plan = quote({ bridge: "100000000" });
  const s = scenario(request, { ...plan, bridge: { ...required(plan.bridge), provider: "cctp_fast" as const } });
  s.server.funds.spender = CCTP.tokenMessenger;
  await s.run();
  expect(s.bodies["POST /v1/moves/move-1/bridges"]).toEqual([{ client_bridge_id: "move-1.b", amount_in: "100000000", provider: "cctp_fast" }]);
  const [approve, burn] = array(record(required(s.server.bridges[0]).order.data).transactions).map(record);
  expect(s.sent.map(tx => [tx.chainId, tx.to, tx.data] as unknown[])).toEqual([[42161, required(approve).to, required(approve).data], [42161, CCTP.tokenMessenger, required(burn).data]]);
  expect(s.server.bridges[0]).toMatchObject({ provider: "cctp_fast", state: "submitting", origin_txs: [hash] });
  const tampered = scenario(request, { ...plan, bridge: { ...required(plan.bridge), provider: "cctp_fast" as const } },
    server => ({ [`POST /v1/moves/move-1/bridges`]: async body => {
      const answer = await server.routes["POST /v1/moves/move-1/bridges"]?.(body, new URLSearchParams());
      if (!(answer instanceof Response)) throw new Error("No bridge created");
      const bridge = record(await answer.json());
      return Response.json({ ...bridge, order: { ...record(bridge.order), data: { ...record(record(bridge.order).data), max_fee: "99999999" } } }, { status: 201 });
    } }));
  tampered.server.funds.spender = CCTP.tokenMessenger;
  await expect(tampered.run()).rejects.toThrow("maxFee");
  expect(tampered.sent).toEqual([]);
});

test("an Across plan deposits from the wallet, BSC's 18 decimals included, and into a venue account: the SpokePool approved when short, then the rebuilt deposit, fenced and reported", async () => {
  const wallet = (chain_id: number) => ({ venue: "wallet" as const, chain_id, token: required(ACROSS_POOLS.find(p => p.chainId === chain_id)).token });
  for (const [from, to, min] of [[wallet(42161), wallet(56), "99000000000000000000"], [wallet(56), wallet(8453), "99000000"], [wallet(42161), { venue: "polymarket" }, "99000000"], [wallet(56), { venue: "gmx" }, "99000000"]] as const) {
    const request = { ...terms("wallet", to.venue, min), from, to, ...from.chain_id === 56 ? { amount_in: "100000000000000000000" } : {} };
    const plan = quote({ bridge: request.amount_in }), across = { ...plan, bridge: { ...required(plan.bridge), provider: "across" as const } };
    const spokePool = required(ACROSS_POOLS.find(p => p.chainId === from.chain_id)).spokePool;
    const s = scenario(request, across);
    s.server.funds.spender = spokePool;
    await s.run();
    expect(s.bodies["POST /v1/moves/move-1/bridges"]).toEqual([{ client_bridge_id: "move-1.b", amount_in: request.amount_in, provider: "across" }]);
    const [approve, deposit] = array(record(required(s.server.bridges[0]).order.data).transactions).map(record);
    expect(s.sent.map(tx => [tx.chainId, tx.to, tx.data] as unknown[])).toEqual([[from.chain_id, from.token, required(approve).data], [from.chain_id, spokePool, required(deposit).data]]);
    expect(s.server.bridges[0]).toMatchObject({ provider: "across", state: "submitting", origin_txs: [hash] });
    // A deposit paying less than the part's floor is never sent.
    const tampered = scenario(request, across, server => ({ "POST /v1/moves/move-1/bridges": async body => {
      const answer = await server.routes["POST /v1/moves/move-1/bridges"]?.(body, new URLSearchParams());
      if (!(answer instanceof Response)) throw new Error("No bridge created");
      const bridge = record(await answer.json());
      return Response.json({ ...bridge, order: { ...record(bridge.order), data: { ...record(record(bridge.order).data), output_amount: "1" } } }, { status: 201 });
    } }));
    tampered.server.funds.spender = spokePool;
    await expect(tampered.run()).rejects.toThrow("output amount");
    expect(tampered.sent).toEqual([]);
  }
});

test("an Across deposit is never sent on an old quote: its bridge is left to expire, unfenced", async () => {
  const wallet = (chain_id: number, token = required(ACROSS_POOLS.find(p => p.chainId === chain_id)).token) => ({ venue: "wallet" as const, chain_id, token });
  const fromPusd = wallet(137, pusd), now = Math.floor(Date.now() / 1000);
  // Across's periphery would count a quote of 0 from the block, whenever the deposit is mined.
  for (const [from, quoted, sent] of [[wallet(42161), now - 1_700, 0], [fromPusd, now - 3_500, 0], [fromPusd, 0, 0], [fromPusd, now - 600, 2]] as const) {
    const request = { ...terms("wallet", "wallet", "99000000"), from, to: wallet(8453) };
    const s = scenario(request, quote({ bridge: request.amount_in }), server => ({ "POST /v1/moves/move-1/bridges": async body => {
      await server.routes["POST /v1/moves/move-1/bridges"]?.(body, new URLSearchParams());
      const made = required(server.bridges.at(-1)), data = acrossOrder(from, request.to, 100_000_000n, payer, payer, 99_000_000n, quoted);
      const id = keccak256(hex(required(data.transactions[1]).data));
      Object.assign(made, { request_id: id, order: { ...made.order, id, data } });
      return Response.json(structuredClone(made), { status: 201 });
    } }));
    s.server.funds.spender = from === fromPusd ? ACROSS_PUSD.periphery : required(ACROSS_POOLS.find(p => p.chainId === 42161)).spokePool;
    const input = { terms: request, client_bridge_id: "old", amount_in: request.amount_in, from_wallet: null, provider: "across" };
    const left = await bridge(s.client, s.signer, "move-1", input, { store: s.store });
    expect([left.state === "prepared", s.sent.length, s.calls.some(call => call.endsWith("/transactions"))]).toEqual([sent === 0, sent, sent > 0]);
  }
});

test("a burn reported to a bridge read failed is never taken as debiting nothing: the move waits, its part counted, no other bridge made", async () => {
  const arbitrum = { venue: "wallet" as const, chain_id: 42161, token: required(CHAINS.gmx).token };
  const request = { ...terms("wallet", "hyperliquid"), from: arbitrum };
  const plan = quote({ bridge: "100000000" });
  // The bridge reads failed as the hash is reported, for no reason that proves nothing was debited.
  const s = scenario(request, { ...plan, bridge: { ...required(plan.bridge), provider: "cctp_fast" as const } }, server => ({
    "POST /v1/bridges/bridge-1/transactions": body => {
      const made = required(server.bridges[0]);
      if (typeof body.tx_hash === "string") Object.assign(made, { state: "failed", origin_txs: [...made.origin_txs, body.tx_hash] });
      else if (made.state === "prepared") made.state = "submitting";
      return structuredClone(made);
    },
  }));
  s.server.funds.spender = CCTP.tokenMessenger;
  for (const _ of [1, 2]) {
    await expect(s.run()).rejects.toBeInstanceOf(MovePending);
    expect([s.bodies["POST /v1/moves/move-1/bridges"]?.length, s.sent.filter(tx => tx.to === CCTP.tokenMessenger).length]).toEqual([1, 1]);
    const parts = array(await s.store.load(`move:${request.client_move_id}:parts`)).map(record);
    expect(parts.map(entry => [entry.ref, entry.released])).toEqual([["move-1.b", undefined]]);
  }
});

test("a burn journalled but never reported is reported first when the move resumes: no second burn, whatever state its bridge shows", async () => {
  const arbitrum = { venue: "wallet" as const, chain_id: 42161, token: required(CHAINS.gmx).token };
  const request = { ...terms("wallet", "hyperliquid"), from: arbitrum };
  const plan = quote({ bridge: "100000000" });
  let lost = true;
  const s = scenario(request, { ...plan, bridge: { ...required(plan.bridge), provider: "cctp_fast" as const } }, server => ({
    "POST /v1/bridges/bridge-1/transactions": body => {
      const made = required(server.bridges[0]);
      if (typeof body.tx_hash === "string") {
        if (lost) return apiError(400, "VALIDATION_ERROR", "the report was lost");
        made.origin_txs.push(body.tx_hash);
      } else if (made.state === "prepared") made.state = "submitting";
      return structuredClone(made);
    },
  }));
  s.server.funds.spender = CCTP.tokenMessenger;
  // Run 1 burns, and its report is lost.
  await expect(s.run()).rejects.toBeInstanceOf(MovePending);
  // Run 2 reports the journalled hash and makes no other bridge.
  Object.assign(required(s.server.bridges[0]), { state: "failed" });
  lost = false;
  await expect(s.run()).rejects.toBeInstanceOf(MovePending);
  const burns = s.sent.filter(tx => tx.to === CCTP.tokenMessenger).length;
  expect([burns, s.server.bridges.length, required(s.server.bridges[0]).origin_txs]).toEqual([1, 1, [hash]]);
  const parts = array(await s.store.load(`move:${request.client_move_id}:parts`)).map(record);
  expect(parts.map(entry => [entry.ref, entry.released])).toEqual([["move-1.b", undefined]]);
});

test("a burn that reverted frees its part: the move bridges it again and closes", async () => {
  const arbitrum = { venue: "wallet" as const, chain_id: 42161, token: required(CHAINS.gmx).token };
  const request = { ...terms("wallet", "hyperliquid"), from: arbitrum };
  const plan = quote({ bridge: "100000000" });
  // The first burn reverted: the server fails its bridge as reverted, holding its hash.
  const s = scenario(request, { ...plan, bridge: { ...required(plan.bridge), provider: "cctp_fast" as const } }, server => ({
    "POST /v1/bridges/bridge-1/transactions": body => {
      const made = required(server.bridges[0]);
      if (typeof body.tx_hash === "string") Object.assign(made, { state: "failed", failure: "reverted", origin_txs: [...made.origin_txs, body.tx_hash] });
      else if (made.state === "prepared") made.state = "submitting";
      return structuredClone(made);
    },
  }));
  s.server.funds.spender = CCTP.tokenMessenger;
  await expect(s.run()).rejects.toBeInstanceOf(MovePending);
  expect((await s.run()).state).toBe("settling");
  expect(s.server.bridges.map(made => [made.client_bridge_id, made.state])).toEqual([["move-1.b", "failed"], ["move-1.b.1", "submitting"]]);
  expect(s.sent.filter(tx => tx.to === CCTP.tokenMessenger).length).toBe(2);
  const parts = array(await s.store.load(`move:${request.client_move_id}:parts`)).map(record);
  expect(parts.map(entry => [entry.ref, entry.released])).toEqual([["move-1.b", true], ["move-1.b.1", undefined]]);
  expect(s.bodies["POST /v1/moves/move-1/close"]).toEqual([{ unallocated: "0", unallocated_reason: null }]);
});

test("a bridge failed as reverted holding another hash beside the burn it sent never frees its part", async () => {
  const arbitrum = { venue: "wallet" as const, chain_id: 42161, token: required(CHAINS.gmx).token };
  const request = { ...terms("wallet", "hyperliquid"), from: arbitrum };
  const plan = quote({ bridge: "100000000" });
  const other = `0x${"33".repeat(32)}`;
  const s = scenario(request, { ...plan, bridge: { ...required(plan.bridge), provider: "cctp_fast" as const } }, server => ({
    "POST /v1/bridges/bridge-1/transactions": body => {
      const made = required(server.bridges[0]);
      if (typeof body.tx_hash === "string") Object.assign(made, { state: "failed", failure: "reverted", origin_txs: [other, body.tx_hash] });
      else if (made.state === "prepared") made.state = "submitting";
      return structuredClone(made);
    },
  }));
  s.server.funds.spender = CCTP.tokenMessenger;
  for (const _ of [1, 2]) await expect(s.run()).rejects.toBeInstanceOf(MovePending);
  expect([s.server.bridges.length, s.sent.filter(tx => tx.to === CCTP.tokenMessenger).length]).toEqual([1, 1]);
});

test("a send the wallet was never asked for is reported unsent and its error shown: the next run bridges the part again", async () => {
  const arbitrum = { venue: "wallet" as const, chain_id: 42161, token: required(CHAINS.gmx).token };
  const request = { ...terms("wallet", "hyperliquid"), from: arbitrum };
  const plan = quote({ bridge: "100000000" });
  const s = scenario(request, { ...plan, bridge: { ...required(plan.bridge), provider: "cctp_fast" as const } });
  s.server.funds.spender = CCTP.tokenMessenger;
  s.server.funds.allowance = 10n ** 30n;
  const send = s.signer.sendTransaction;
  let changed = true;
  s.signer.sendTransaction = async (tx, callback) => {
    if (changed) throw new TransactionNotSent("not asked", { cause: new Error("Wallet changed; try again") });
    return send(tx, callback);
  };
  await expect(s.run()).rejects.toBeInstanceOf(TransactionNotSent);
  expect(required(s.server.bridges[0]).state).toBe("failed");
  expect(s.bodies["POST /v1/bridges/bridge-1/transactions"]).toEqual([{}, { unsent: true }]);
  changed = false;
  expect((await s.run()).state).toBe("settling");
  expect(s.server.bridges.map(made => made.client_bridge_id)).toEqual(["move-1.b", "move-1.b.1"]);
});

test("a CCTP burn is never prompted past its signing window: its bridge is left to expire", async () => {
  const arbitrum = { venue: "wallet" as const, chain_id: 42161, token: required(CHAINS.gmx).token };
  const request = { ...terms("wallet", "hyperliquid"), from: arbitrum };
  const plan = quote({ bridge: "100000000" });
  let clock = Date.now();
  // The burn's window closes 40 s after it is made.
  const s = scenario(request, { ...plan, bridge: { ...required(plan.bridge), provider: "cctp_fast" as const } }, server => ({
    "POST /v1/moves/move-1/bridges": async body => {
      const created = await server.routes["POST /v1/moves/move-1/bridges"]?.(body, new URLSearchParams());
      const made = required(server.bridges.at(-1));
      made.order.deadline = Math.floor(clock / 1000) + 40;
      return created instanceof Response ? Response.json(structuredClone(made), { status: created.status }) : created;
    },
  }));
  s.server.funds.spender = CCTP.tokenMessenger;
  // The approval takes 15 s: the burn would be signed within 30 s of its deadline, so it is neither fenced nor prompted.
  const late = { ...s.signer, sendTransaction: async (tx: { chainId: number; to: Hex; data: Hex }, callback?: (hash: Hex) => void | Promise<void>) => {
    clock += 15_000;
    return s.signer.sendTransaction(tx, callback);
  } };
  const input = { terms: request, client_bridge_id: "late", amount_in: "100000000", from_wallet: null, provider: "cctp_fast" };
  const left = await bridge(s.client, late, "move-1", input, { store: s.store, now: () => clock });
  expect([left.state, s.sent.length, s.calls.filter(call => call.endsWith("/transactions")).length]).toEqual(["prepared", 1, 0]);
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

const USDT = 10n ** 18n, usdt = required(CHAINS.aster).token, bscWallet = { chain_id: 56, token: usdt };
/** 100 USDT (else `chain.part`) from Aster for at least 99 USDC on Hyperliquid, Aster's fee 0.11 USDT; `arrival.state` defaults to `arrived`. */
/** `first` holds answers the withdrawal routes give before their own, in turn. */
function asterScenario(chain: { fee?: bigint; withdrawable?: bigint; part?: bigint; first?: { prepare?: Response[]; post?: Response[] } } = {}, extra: Record<string, Handler> = {}, plan?: ReturnType<typeof quote>) {
  const fee = chain.fee ?? 11n * USDT / 100n, part = chain.part ?? 100n * USDT;
  let prepared = 0, asked = part - fee;
  const arrival: { state: "waiting" | "arrived" | "unseen" } = { state: "arrived" };
  const showArrival = (amount: bigint, charged: bigint) => {
    s.move.withdrawals = [{ id: "w-1", final: true, arrival: { state: arrival.state, amount: amount.toString(), fee: charged.toString(), tx_hash: arrival.state === "arrived" ? hash : null } }];
  };
  const s = scenario({ ...terms("aster", "hyperliquid", "99000000", part.toString()) }, plan ?? quote({ bridge: part.toString(), origin: "110000" }), {
    "GET /v1/withdrawals/chains": () => ({ venue: "aster", chains: [{ chain_id: 56, name: "BSC", withdrawable: (chain.withdrawable ?? 1000n * USDT).toString(), fee: fee.toString() }] }),
    "GET /v1/balances": () => [{ venue: "aster", address: payer, venue_wallet: null }],
    "POST /v1/withdrawals/prepare": body => {
      const first = chain.first?.prepare?.shift();
      if (first) return first;
      prepared++;
      asked = BigInt(String(body.amount));
      return { typed_data: asterWithdrawal({ account: payer, chainId: 56, amount: asked, fee, nonce: String(BigInt(Date.now()) * 1000n) }) };
    },
    "POST /v1/withdrawals": () => {
      const first = chain.first?.post?.shift();
      if (first) return first;
      showArrival(asked, fee);
      return { id: "w-1", venue: "aster", kind: "withdrawal", amount: (part).toString(), destination: payer, from_dex: null, state: "relayed", venue_ref: "1", error: null,
        created_at: created, relayed_at: created };
    },
    "GET /v1/moves/move-1": () => ({ ...s.move, bridges: structuredClone(s.server.bridges), withdrawals: s.move.withdrawals.map(part => ({ ...part, arrival: part.arrival && { ...part.arrival,
      state: arrival.state, tx_hash: arrival.state === "arrived" ? hash : null } })) }),
    ...extra,
  });
  s.signer.signature = `0x${"ab".repeat(64)}1b`;
  return { ...s, part, fee, arrival, showArrival, prepared: () => prepared };
}

test("an Aster origin withdraws the part less Aster's fee to the signer's BSC wallet once, then bridges it there, the floor covering the fee", async () => {
  const s = asterScenario();
  await s.run();
  const arrives = (s.part - s.fee).toString();
  expect(s.bodies["POST /v1/withdrawals/prepare"]).toEqual([{ venue: "aster", amount: arrives, to: "signer", chain_id: 56 }]);
  expect(record(s.bodies["POST /v1/withdrawals"]?.[0]).move_id).toBe("move-1");
  expect(s.bodies["POST /v1/moves/move-1/bridges"]).toEqual([{ client_bridge_id: "move-1.b", amount_in: arrives, from_wallet: bscWallet, origin_fee: s.fee.toString() }]);
  // The floor of the whole 100 USDT the part took from Aster.
  expect(s.server.bridges[0]).toMatchObject({ from: { venue: "wallet", ...bscWallet }, min_out: "99000000", origin_fee: s.fee.toString(), state: "submitting" });
  expect(s.sent.map(tx => [tx.chainId, tx.to])).toEqual([[56, address(usdt)], [56, RELAY.depository]]);
  expect(s.bodies["POST /v1/moves/move-1/close"]).toEqual([{ unallocated: "0", unallocated_reason: null }]);
  await s.run();
  expect([s.prepared(), s.bodies["POST /v1/withdrawals"]?.length, s.server.bridges.length]).toEqual([1, 1, 1]);
});

test("an Aster part finer than a millionth, as what LaMarge's makers leave, is withdrawn in whole millionths and signed", async () => {
  // 100.0000123456789 USDT: the part less the fee, 99.8900123456789, goes as 99.890012.
  const part = 100n * USDT + 12_345_678_900_000n, out = 99_890_012_000_000_000_000n;
  const s = asterScenario({ part }, {}, quote({ bridge: part.toString(), origin: "110000" }));
  await s.run();
  expect(s.bodies["POST /v1/withdrawals/prepare"]).toEqual([{ venue: "aster", amount: out.toString(), to: "signer", chain_id: 56 }]);
  expect(s.bodies["POST /v1/withdrawals"]?.length).toBe(1);
  expect(s.bodies["POST /v1/moves/move-1/bridges"]).toEqual([{ client_bridge_id: "move-1.b", amount_in: out.toString(), from_wallet: bscWallet, origin_fee: s.fee.toString() }]);
  expect(s.bodies["POST /v1/moves/move-1/close"]).toEqual([{ unallocated: (part - out - s.fee).toString(), unallocated_reason: "below_minimum" }]);
});

test("a whole Aster balance whose makers' payments rounded up is withdrawn within what Aster still lets go, the rest unallocated", async () => {
  // Aster pays each maker's 10.0000003 USDT as 10.000001: it lets go of less than the part the plan counts.
  const maker = 10n * USDT + 300_000_000_000n;
  for (const [balance, makers, withdrawable] of [
    // Two fills on a balance in whole millionths: 0.6 µ counted, 2 µ paid.
    [100n * USDT, [maker, maker], 100n * USDT - 2n * (10n * USDT + 10n ** 12n)],
    // One fill on a balance with eight decimals, 100.0000005: Aster shows what is left in whole millionths.
    [100n * USDT + 500_000_000_000n, [maker], 100n * USDT - 10n * USDT - 10n ** 12n],
  ] as [bigint, bigint[], bigint][]) {
    const budget = makers.reduce((sum, fill) => sum + fill, 0n), share = balance - budget;
    const plan = quote({ lamarge: lamarge("aster", "hyperliquid", budget.toString(), (budget / 10n ** 12n).toString()), bridge: share.toString(), origin: "110000" });
    const s = asterScenario({ part: balance, withdrawable }, transferRoutes(), plan);
    await s.run();
    const out = withdrawable - s.fee;
    expect(s.bodies["POST /v1/withdrawals/prepare"]).toEqual([{ venue: "aster", amount: out.toString(), to: "signer", chain_id: 56 }]);
    expect(s.bodies["POST /v1/moves/move-1/bridges"]).toEqual([{ client_bridge_id: "move-1.b", amount_in: out.toString(), from_wallet: bscWallet, origin_fee: s.fee.toString() }]);
    expect(s.bodies["POST /v1/moves/move-1/close"]).toEqual([{ unallocated: (share - withdrawable).toString(), unallocated_reason: "withdrawal_refused" }]);
  }
});

test("a run resuming after one that stopped before signing withdraws what Aster lets go now, then that signed withdrawal on every later run", async () => {
  const chain = { withdrawable: 99_950_000_000_000_000_000n, first: {
    prepare: [apiError(409, "STATE_CONFLICT", "an earlier transfer must be resolved first")],
    post: [apiError(409, "STATE_CONFLICT", "an earlier transfer is being sent")] } };
  const s = asterScenario(chain);
  // The part is counted, then the withdrawal is refused for now, before anything is signed.
  await expect(s.run()).rejects.toThrow("an earlier transfer must be resolved first");
  // Aster lets go of less meanwhile: the next run signs 99.839998, less than the first one decided.
  chain.withdrawable = 99_949_998_000_000_000_000n;
  await expect(s.run()).rejects.toThrow("an earlier transfer is being sent");
  await s.run();
  const out = chain.withdrawable - s.fee;
  expect(s.bodies["POST /v1/withdrawals/prepare"]?.slice(1)).toEqual([{ venue: "aster", amount: out.toString(), to: "signer", chain_id: 56 }]);
  expect(s.bodies["POST /v1/withdrawals"]?.length).toBe(2);
  expect(s.bodies["POST /v1/moves/move-1/bridges"]).toEqual([{ client_bridge_id: "move-1.b", amount_in: out.toString(), from_wallet: bscWallet, origin_fee: s.fee.toString() }]);
  // The whole part stayed counted: what Aster kept is refused, never LaMarge's.
  expect(s.bodies["POST /v1/moves/move-1/close"]).toEqual([{ unallocated: (s.part - chain.withdrawable).toString(), unallocated_reason: "withdrawal_refused" }]);
  await s.run();
  expect([s.bodies["POST /v1/withdrawals/prepare"]?.length, s.bodies["POST /v1/withdrawals"]?.length, s.server.bridges.length]).toEqual([2, 2, 1]);
});

test("Aster's fee above the plan's or past the floor, or a BSC limit leaving less than the floor, withdraws nothing", async () => {
  for (const [chain, reason] of [[{ fee: 12n * USDT / 100n }, "slippage"], [{ fee: 2n * USDT }, "slippage"], [{ fee: 100n * USDT }, "below_minimum"],
    [{ withdrawable: 99n * USDT }, "withdrawal_refused"]] as const) {
    const s = asterScenario(chain);
    await s.run();
    expect([s.prepared(), s.server.bridges.length], reason).toEqual([0, 0]);
    expect(s.bodies["POST /v1/moves/move-1/close"]).toEqual([{ unallocated: s.part.toString(), unallocated_reason: reason }]);
  }
});

test("with no bridge priced, an Aster origin withdraws nothing: the part stays on Aster, unallocated", async () => {
  // A passing refusal at the plan: Aster's fee would be checked against nothing.
  const s = asterScenario({}, {}, quote({ reason: "provider_unavailable", unallocated: (100n * USDT).toString() }));
  await s.run();
  expect([s.prepared(), s.bodies["POST /v1/withdrawals"], s.server.bridges.length]).toEqual([0, undefined, 0]);
  expect(s.bodies["POST /v1/moves/move-1/close"]).toEqual([{ unallocated: s.part.toString(), unallocated_reason: "provider_unavailable" }]);
});

test("the bridge waits for the withdrawal's own arrival on BSC, and a move whose arrival is never seen ends", async () => {
  // Funds already in the wallet never stand in for it: nothing is bridged while the server has not seen Aster's payout.
  const s = asterScenario();
  s.arrival.state = "waiting";
  await expect(s.run(undefined, undefined, 5)).rejects.toMatchObject({ name: "MovePending", reason: "withdrawal" });
  expect([s.server.bridges.length, s.sent]).toEqual([0, []]);
  s.arrival.state = "arrived";
  await s.run();
  expect([s.prepared(), s.sent.length, s.server.bridges.length]).toEqual([1, 2, 1]);
  // Never seen an hour after its relay: the move closes with the part unallocated, said so, nothing bridged.
  const unseen = asterScenario();
  unseen.arrival.state = "unseen";
  await unseen.run();
  expect([unseen.server.bridges.length, unseen.sent]).toEqual([0, []]);
  expect(unseen.bodies["POST /v1/moves/move-1/close"]).toEqual([{ unallocated: unseen.part.toString(), unallocated_reason: "arrival_unseen" }]);
});

test("without the BNB its bridge needs on BSC, an Aster origin withdraws nothing, for a lasting reason", async () => {
  const planned = asterScenario({}, {}, quote({ reason: "gas_short", unallocated: (100n * USDT).toString() }));
  await planned.run();
  expect([planned.prepared(), planned.bodies["POST /v1/withdrawals"], planned.server.bridges.length]).toEqual([0, undefined, 0]);
  expect(planned.bodies["POST /v1/moves/move-1/close"]).toEqual([{ unallocated: planned.part.toString(), unallocated_reason: "gas_short" }]);
  // The server says so when the withdrawal is recorded: nothing left Aster, and it is never signed again.
  const recorded = asterScenario({}, { "POST /v1/withdrawals": () => apiError(409, "STATE_CONFLICT", "too little BNB", { reason: "gas_short" }) });
  await recorded.run();
  expect(recorded.bodies["POST /v1/moves/move-1/close"]).toEqual([{ unallocated: recorded.part.toString(), unallocated_reason: "gas_short" }]);
  expect([recorded.prepared(), recorded.server.bridges.length]).toEqual([1, 0]);
});

test("another store's withdrawal the move shows is followed and bridged: nothing prepared or signed", async () => {
  const s = asterScenario({}, { "POST /v1/withdrawals": () => apiError(409, "STATE_CONFLICT", "already recorded", { reason: "withdrawal_recorded" }) });
  // The other store withdrew 99.8 with a 0.1 fee: the rest stays on Aster.
  s.showArrival(998n * USDT / 10n, USDT / 10n);
  await s.run();
  expect([s.prepared(), s.bodies["POST /v1/withdrawals"], s.bodies["GET /v1/withdrawals/chains"]]).toEqual([0, undefined, undefined]);
  expect(s.bodies["POST /v1/moves/move-1/bridges"]).toEqual([{ client_bridge_id: "move-1.b", amount_in: (998n * USDT / 10n).toString(), from_wallet: bscWallet,
    origin_fee: (USDT / 10n).toString() }]);
  expect(s.bodies["POST /v1/moves/move-1/close"]).toEqual([{ unallocated: (USDT / 10n).toString(), unallocated_reason: "withdrawal_recorded" }]);
  expect(s.sent.length).toBe(2);
});

test("a withdrawal another store recorded meanwhile is only followed: one post, one signature, never refused later", async () => {
  // Recorded by the other store between this one's read and its post.
  let posts = 0, reads = 0;
  const s = asterScenario({}, {
    "POST /v1/withdrawals": () => {
      posts++;
      return posts === 1 ? apiError(409, "STATE_CONFLICT", "already recorded", { reason: "withdrawal_recorded" }) : apiError(400, "WITHDRAWAL_EXPIRED", "expired");
    },
    "GET /v1/moves/move-1": () => {
      reads++;
      const state = reads > 6 ? "arrived" : "waiting";
      const arrival = { state, amount: (s.part - s.fee).toString(), fee: s.fee.toString(), tx_hash: state === "arrived" ? hash : null } as const;
      return { ...s.move, bridges: structuredClone(s.server.bridges), withdrawals: posts > 0 ? [{ id: "w-other", final: true, arrival }] : [] };
    },
  });
  await s.run();
  expect(posts).toBe(1);
  expect(s.signer.kinds.filter(kind => kind !== "SendAsset").length).toBe(2);
  expect(s.server.bridges.length).toBe(1);
  expect(s.bodies["POST /v1/moves/move-1/close"]).toEqual([{ unallocated: "0", unallocated_reason: null }]);
});
test("funds Aster sent to BSC are deposited only once the server shows them there", async () => {
  const s = asterScenario();
  s.server.funds.unreadable = true;
  await expect(s.run()).rejects.toMatchObject({ name: "MovePending", reason: "withdrawal" });
  s.server.funds.unreadable = false;
  s.server.funds.balance = 10n * USDT;
  await expect(s.run()).rejects.toMatchObject({ name: "MovePending", reason: "withdrawal" });
  expect(s.sent).toEqual([]);
  s.server.funds.balance = s.part;
  await s.run();
  expect([s.prepared(), s.sent.length, s.server.bridges.length]).toEqual([1, 2, 1]);
});

test("a bridge refused after Aster's withdrawal leaves the funds in the signer's wallet, said so, never withdrawn again", async () => {
  const s = asterScenario({}, { "POST /v1/moves/move-1/bridges": () => apiError(422, "SLIPPAGE", "the bridge guarantees less") });
  await s.run();
  expect(s.bodies["POST /v1/moves/move-1/close"]).toEqual([{ unallocated: s.part.toString(), unallocated_reason: "left_in_wallet" }]);
  expect([s.prepared(), s.bodies["POST /v1/withdrawals"]?.length, s.sent]).toEqual([1, 1, []]);
});

const lighterLinked: Record<string, Handler> = {
  "GET /v1/balances": () => [{ venue: "lighter", address: payer, venue_wallet: "42" }],
  "GET /api/v1/account": (_, query) => ({ accounts: [{ index: Number(query.get("value")), l1_address: payer }] }),
};

test("a Lighter origin signs one transfer to Relay's account of the part less Lighter's fee, its memo the order's id", async () => {
  const s = scenario(terms("lighter", "hyperliquid", "98000000"), quote({ bridge: "100000000", origin: "1000000" }), lighterLinked);
  await s.run();
  expect(s.bodies["POST /v1/moves/move-1/bridges"]).toEqual([{ client_bridge_id: "move-1.b", amount_in: "99000000", origin_fee: "1000000" }]);
  const made = required(s.server.bridges[0]);
  // The floor of the whole 100 USDC the part takes from Lighter.
  expect(made).toMatchObject({ from: { venue: "lighter" }, min_out: "98000000", origin_fee: "1000000", state: "submitting" });
  const message = String(required(made.lighter).message);
  expect(s.signer.texts).toEqual([message]);
  expect(message).toContain("to: 0x00000000000b2799 (route 0x0000000000000000)");
  expect(message).toContain(`amount: 0x${(99_000_000).toString(16).padStart(16, "0")}\nfee: 0x${(1_000_000).toString(16).padStart(16, "0")}`);
  expect(message).toContain(`memo: ${made.order.id.slice(2)}`);
  expect(s.bodies[`POST /v1/bridges/${made.id}/signatures`]).toEqual([{ l1_signature: "0x00" }]);
  expect(s.signer.kinds).toEqual([]);
  expect(s.bodies["POST /v1/moves/move-1/close"]).toEqual([{ unallocated: "0", unallocated_reason: null }]);
  await s.run();
  expect([s.signer.texts.length, s.server.bridges.length]).toEqual([1, 1]);
});

test("a Lighter transfer is never signed for another account than the signer's, nor with a fee the plan did not count", async () => {
  const other = scenario(terms("lighter", "hyperliquid", "98000000"), quote({ bridge: "100000000", origin: "1000000" }), lighterLinked);
  // The order refunds to account 43, and the transfer debits it: neither is the signer's 42.
  other.server.lighterAccount.index = "43";
  await expect(other.run()).rejects.toThrow("differs from your instructions: refund");
  expect(other.signer.texts).toEqual([]);
  // Lighter's fee rose since the plan: the bridge is refused, nothing signed, the part unallocated.
  const dearer = scenario(terms("lighter", "hyperliquid", "98000000"), quote({ bridge: "100000000", origin: "0" }), lighterLinked);
  await dearer.run();
  expect(dearer.signer.texts).toEqual([]);
  expect(dearer.bodies["POST /v1/moves/move-1/close"]).toEqual([{ unallocated: "100000000", unallocated_reason: "slippage" }]);
});

test("a Lighter part with no priced fee, or one its fee takes whole, sends nothing", async () => {
  const unpriced = scenario(terms("lighter", "hyperliquid", "98000000"), quote({ unallocated: "100000000", reason: "provider_unavailable" }), lighterLinked);
  await unpriced.run();
  expect(unpriced.bodies["POST /v1/moves/move-1/close"]).toEqual([{ unallocated: "100000000", unallocated_reason: "provider_unavailable" }]);
  const eaten = scenario(terms("lighter", "hyperliquid", "1", "1000000"), quote({ bridge: "1000000", origin: "1000000" }), lighterLinked);
  await eaten.run();
  expect(eaten.bodies["POST /v1/moves/move-1/close"]).toEqual([{ unallocated: "1000000", unallocated_reason: "below_minimum" }]);
  expect([unpriced.server.bridges.length, eaten.server.bridges.length]).toEqual([0, 0]);
});
