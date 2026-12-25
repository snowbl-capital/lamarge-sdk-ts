import { describe, expect, test } from "bun:test";
import vectors from "./relay-vectors.json";
import { record, required, toHex } from "./validation.ts";
import {
  RELAY, bridgeAuthorization, bridgeLighterTransfer, bridgeSendAsset, bridgeTransactions, checkBridgeOrder, destinationCalls,
  fromRelayUnits, relayEndpoint, relayOrderId, toRelayUnits, type BridgeExpectation, type Endpoint,
} from "./relay.ts";

const PAYER = vectors.payer;
const NOW = 1_794_658_000;
type Refund = { chainId: string; recipient: string; currency: string; minimumAmount: string; deadline: number; extraData: string };
type Payout = { recipient: string; currency: string; minimumAmount: string; expectedAmount: string };
type Order = {
  version: string; solverChainId: string; solver: string; salt: string; fees: unknown[];
  inputs: { payment: { chainId: string; currency: string; amount: string; weight: string }; refunds: Refund[] }[];
  output: { chainId: string; payments: Payout[]; calls: string[]; deadline: number; extraData: string };
};
type Case = { order: Order; order_id: string; request?: { from: Endpoint; to: Endpoint; amount_in: string; recipient?: string; credit?: string; account?: string }; relay_steps?: unknown };
const cases: Record<string, Case> = vectors.cases;
const input = (o: Order) => required(o.inputs[0]);
const refund = (o: Order, index: number) => required(input(o).refunds[index]);
const payout = (o: Order) => required(o.output.payments[0]);
const expectation = (c: Case): BridgeExpectation => {
  const r = required(c.request);
  const credit = r.credit === undefined ? undefined : BigInt(r.credit);
  return { from: r.from, to: r.to, payer: PAYER, recipient: r.recipient ?? PAYER, amountIn: BigInt(r.amount_in), minOut: credit ?? 1n, credit, payerAccount: r.account };
};

describe("relayOrderId", () => {
  for (const [name, c] of Object.entries(cases)) {
    test(name, () => expect<string>(relayOrderId(c.order)).toBe(c.order_id));
  }
});

describe("checkBridgeOrder", () => {
  for (const [name, c] of Object.entries(cases)) {
    if (!c.request) continue;
    test(`accepts ${name}`, () => expect<string>(checkBridgeOrder(c.order, expectation(c), NOW)).toBe(c.order_id));
  }

  const plain = required(cases.hyperliquid_to_arbitrum), calls = required(cases.hyperliquid_to_aster), lighter = required(cases.arbitrum_to_lighter);
  const rejects = (c: Case, mutate: (order: Order) => void, field: RegExp, expect_ = expectation(c)) => {
    const order = structuredClone(c.order);
    mutate(order);
    expect(() => checkBridgeOrder(order, expect_, NOW)).toThrow(field);
  };

  for (const name of ["base", "ethereum"]) {
    const c = required(cases[`${name}_to_hyperliquid`]), credited = required(cases[`${name}_to_polymarket`]), stranger = "0x1111111111111111111111111111111111111111";
    test(`an order from ${name} that differs`, () => {
      rejects(c, o => { input(o).payment.chainId = "arbitrum"; }, /input/);
      rejects(c, o => { input(o).payment.currency = stranger; }, /input/);
      rejects(c, o => { input(o).payment.amount = "1"; }, /amount/);
      rejects(c, o => { payout(o).recipient = stranger; }, /recipient/);
      rejects(c, o => { refund(o, 0).recipient = stranger; }, /refund/);
      rejects(c, o => { o.output.chainId = name; }, /output/);
      rejects(credited, o => { o.output.calls = o.output.calls.slice(0, 1); }, /calls/);
      expect(() => checkBridgeOrder(c.order, expectation(c), c.order.output.deadline)).toThrow(/Expired/);
      const swapped = { ...expectation(c), from: required(required(cases[`${name === "base" ? "ethereum" : "base"}_to_hyperliquid`]).request).from };
      expect(() => checkBridgeOrder(c.order, swapped, NOW)).toThrow(/input/);
    });
  }
  test("a delivery to a wallet on another chain that differs", () => {
    const stranger = "0x1111111111111111111111111111111111111111";
    for (const [name, units] of [["arbitrum_to_base", 10n ** 6n], ["bsc_to_base", 10n ** 6n], ["base_to_ethereum", 10n ** 6n], ["bsc_to_ethereum", 10n ** 6n], ["ethereum_to_bsc", 10n ** 18n]] as const) {
      const c = required(cases[name]), expected = expectation(c), floored = { ...expected, minOut: 95n * units };
      expect<string>(checkBridgeOrder(c.order, floored, NOW)).toBe(c.order_id);
      // The floor is counted in the delivered token's own decimals.
      expect(() => checkBridgeOrder(c.order, { ...expected, minOut: 101n * units }, NOW)).toThrow(/minimum/i);
      rejects(c, o => { payout(o).recipient = stranger; }, /recipient/);
      rejects(c, o => { payout(o).currency = stranger; }, /currency|output/);
      rejects(c, o => { o.output.chainId = "polygon"; }, /output/);
      rejects(c, o => { refund(o, 0).recipient = stranger; }, /refund/);
      if (name.endsWith("_bsc")) continue;
      // Even an order that pays whom the caller names: on Base and Ethereum, only the payer.
      const paying = structuredClone(c.order);
      payout(paying).recipient = stranger;
      expect(() => checkBridgeOrder(paying, { ...expected, recipient: stranger }, NOW)).toThrow(/own wallet/);
    }
  });
  test("a counterfeit solver", () => rejects(plain, o => { o.solver = "0x1111111111111111111111111111111111111111"; }, /solver/));
  test("another solver chain", () => rejects(plain, o => { o.solverChainId = "arbitrum"; }, /solver/));
  test("a foreign fill contract", () => rejects(calls, o => { o.output.extraData = `0x${"22".repeat(12).padStart(24, "0")}${"33".repeat(20)}`; }, /output extraData/));
  test("a foreign refund contract", () => rejects(plain, o => { refund(o, 1).extraData = "0x"; }, /refund extraData/));
  test("a refund to someone else", () => rejects(plain, o => { refund(o, 0).recipient = "0x1111111111111111111111111111111111111111"; }, /refund/));
  test("a refund on another chain", () => rejects(plain, o => { refund(o, 1).chainId = "base"; }, /refund/));
  test("another recipient", () => rejects(plain, o => { payout(o).recipient = "0x1111111111111111111111111111111111111111"; }, /recipient/));
  test("another Lighter account", () => rejects(lighter, o => { payout(o).recipient = "4"; }, /recipient/));
  test("a lower minimum", () => rejects(plain, o => { payout(o).minimumAmount = "1"; }, /minimumAmount/, { ...expectation(plain), minOut: 99_000_000n }));
  test("another input amount", () => rejects(plain, o => { input(o).payment.amount = "1"; }, /amount/));
  test("another input currency", () => rejects(plain, o => { input(o).payment.currency = "0x6d1e7cde53ba9467b783cb7c530ce054"; }, /input/));
  test("a second input", () => rejects(plain, o => { o.inputs.push(input(o)); }, /inputs/));
  test("a second payment", () => rejects(plain, o => { o.output.payments.push(payout(o)); }, /payments/));
  test("fees", () => rejects(plain, o => { o.fees.push({ recipientChainId: "base", recipient: PAYER, currencyChainId: "base", currency: PAYER, amount: "1" }); }, /fees/));
  test("calls on a plain payout", () => rejects(plain, o => { o.output.calls = [...calls.order.output.calls]; }, /calls/));
  test("other calls", () => rejects(calls, o => { o.output.calls = o.output.calls.slice(0, 1); }, /calls/));
  test("another account credit", () => rejects(calls, () => {}, /calls/, { ...expectation(calls), credit: 94n * 10n ** 18n, minOut: 94n * 10n ** 18n }));
  test("a credit above the minimum", () => rejects(calls, o => { payout(o).minimumAmount = "1"; }, /minimumAmount/));
  test("an expired order", () => expect(() => checkBridgeOrder(plain.order, expectation(plain), 4_000_000_000)).toThrow(/Expired/));
  test("an unsupported origin", () => expect(() => checkBridgeOrder(plain.order, { ...expectation(plain), from: { venue: "aster" } }, NOW)).toThrow(/origin/));
});

describe("payloads", () => {
  test("the deposit and approval equal Relay's", () => {
    for (const [name, chainId] of [["arbitrum", 42161], ["base", 8453], ["ethereum", 1]] as const) {
      const c = required(cases[`${name}_to_hyperliquid`]), from = required(c.request).from, steps = record(c.relay_steps);
      const built = bridgeTransactions(c.order_id, from, PAYER, 100_000_000n);
      expect([built.chainId, built.approve.to, built.deposit.to] as unknown[]).toEqual([chainId, from.token, RELAY.depository]);
      expect<string>(built.deposit.data).toBe(String(steps.deposit).toLowerCase());
      expect<string>(built.approve.data).toBe(String(steps.approve).toLowerCase());
    }
  });

  test("the HyperCore authorization and send equal Relay's", () => {
    const c = required(cases.hyperliquid_to_arbitrum), steps = record(c.relay_steps);
    const authorization = record(steps.authorization), value = record(authorization.value);
    const nonce = BigInt(String(value.nonce));
    const auth = bridgeAuthorization(c.order_id, PAYER, nonce);
    expect<unknown>(auth.domain).toEqual(record(authorization.domain));
    expect<unknown>(auth.types).toEqual(record(authorization.types));
    expect(auth.message).toEqual({ ...value, wallet: PAYER.toLowerCase(), depositor: PAYER.toLowerCase(), nonce: nonce.toString() });
    expect(bridgeSendAsset(100_000_000n, nonce, "").message).toEqual(record(steps.send_asset));
    expect(bridgeSendAsset(100_000_000n, nonce, "spot").message).toEqual({ ...record(steps.send_asset), sourceDex: "spot" });
    for (const dex of ["xyz", null]) expect(() => bridgeSendAsset(100_000_000n, nonce, dex)).toThrow("sourceDex");
  });

  test("destination calls equal the order's", () => {
    for (const venue of ["aster", "polymarket", "gmx"] as const) {
      const c = required(cases[`hyperliquid_to_${venue}`]);
      expect<string[]>(destinationCalls(venue, PAYER, BigInt(required(required(c.request).credit)))).toEqual(c.order.output.calls.map(x => x.toLowerCase()));
    }
  });
});

describe("units", () => {
  test("HyperCore counts 8 decimals, LaMarge 6", () => {
    const hl = relayEndpoint({ venue: "hyperliquid" }, "origin");
    expect(toRelayUnits(1_000_000n, hl)).toBe(100_000_000n);
    expect(fromRelayUnits(99_999_999n, hl)).toBe(999_999n);
  });
  test("BSC USDT keeps its 18 decimals", () => {
    const usdt = relayEndpoint({ venue: "aster" }, "destination");
    expect(toRelayUnits(10n ** 18n, usdt)).toBe(10n ** 18n);
  });
  test("Polygon pUSD and native USDC are distinct wallets", () => {
    const pusd = relayEndpoint({ venue: "wallet", chain_id: 137, token: "0xc011a7e12a19f7b1f670d46f03b03f3342e82dfb" }, "origin");
    const usdc = relayEndpoint({ venue: "wallet", chain_id: 137, token: "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359" }, "origin");
    expect(pusd.currency).not.toBe(usdc.currency);
  });
  test("Base and Ethereum USDC are wallet endpoints, each on its own chain", () => {
    const base = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", ethereum = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
    for (const [chain, chain_id, token, other] of [["base", 8453, base, ethereum], ["ethereum", 1, ethereum, base]] as const) {
      for (const side of ["origin", "destination"] as const) {
        expect(relayEndpoint({ venue: "wallet", chain_id, token }, side)).toMatchObject({ chain, chainId: chain_id, currency: token, decimals: 6, units: 6 });
        expect(() => relayEndpoint({ venue: "wallet", chain_id, token: other }, side)).toThrow("Unsupported bridge wallet");
      }
    }
  });
  test("anything else is refused", () => {
    expect(() => relayEndpoint({ venue: "wallet", chain_id: 10, token: "0x0b2c639c533813f4aa9d7837caf62653d097ff85" }, "origin")).toThrow();
    expect(() => relayEndpoint({ venue: "aster" }, "origin")).toThrow();
    expect(relayEndpoint({ venue: "lighter" }, "origin").chain).toBe("lighter");
  });
});

describe("a Lighter origin", () => {
  const c = required(cases.lighter_to_hyperliquid);
  test("refunds on Lighter only to the payer's own account", () => {
    const other = structuredClone(c.order);
    refund(other, 0).recipient = "4";
    expect(() => checkBridgeOrder(other, expectation(c), NOW)).toThrow("refund");
    expect(() => checkBridgeOrder(c.order, { ...expectation(c), payerAccount: undefined }, NOW)).toThrow("refund");
  });
  test("signs the transfer Relay's live deposit step asks for: its pinned account, the order's id as memo", () => {
    const step = record(record(c.relay_steps).lighter_transfer);
    const transfer = bridgeLighterTransfer(c.order_id, 3, 254, 7, BigInt(String(step.amount)), BigInt(String(step.usdcFee)));
    expect<unknown[]>([transfer.to, transfer.asset, transfer.fromRoute, transfer.toRoute]).toEqual([step.toAccountIndex, step.assetIndex, step.fromRouteType, step.toRouteType]);
    expect(`0x${toHex(transfer.memo)}`).toBe(String(step.memo));
    expect(transfer.to).toBe(RELAY.lighterDepository);
  });
});
