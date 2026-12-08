import { describe, expect, test } from "bun:test";
import { checkQuote, deliveryFloor, MAX_PARTS, minimumTake, paysAll, sweep } from "./book.ts";
import { takeFee } from "./protocol/fees.ts";

const level = (order_id: string, supply: number, receive: number, available: number, min_fill = 1) => ({
  order_id,
  valid_until: "2099-01-01T00:00:00Z",
  supply: String(supply),
  receive: String(receive),
  available: String(available),
  min_fill: String(min_fill),
});

const NO_CAP = 10n ** 18n;
const none = new Set<string>();

test("a book's least take counts no more parts than the take buys", () => {
  // Two levels of 3 each, and a receiving venue that takes 5 at least: two parts reach it, one never does.
  const levels = [level("a", 1_000_000, 1_000_000, 3_000_000), level("b", 1_000_000, 1_000_000, 3_000_000)];
  expect(minimumTake(levels, 10n ** 12n, new Set(), 5_000_000n)).toBe(5_000_000n);
  expect(minimumTake(levels, 10n ** 12n, new Set(), 5_000_000n, Date.now(), 1)).toBeNull();
});

test("the maker's 5 USDC minimum needs 5.00256 pUSD at the quoted price", () => {
  const book = [level("maker", 1_000_000, 1_000_512, 98_000_000, 5_000_000)];
  expect(minimumTake(book, NO_CAP, none)).toBe(5_002_560n);
  expect(sweep(book, NO_CAP, none, 5_000_000n).parts).toBe(0);
  expect(sweep(book, NO_CAP, none, 5_002_559n).parts).toBe(0);
  expect(sweep(book, NO_CAP, none, 5_002_560n)).toEqual({ out: 5_000_000n, pay: 5_002_560n, parts: 1 });
});

test("minimum payment rounds up and excludes expired, owned or unfillable quotes", () => {
  const book = [
    level("mine", 1, 1, 50, 1),
    { ...level("expired", 1, 1, 50, 1), valid_until: "2020-01-01T00:00:00Z" },
    level("empty", 1, 1, 0, 1),
    level("cap", 1, 1, 50, 20),
    level("valid", 3, 7, 50, 5),
  ];
  expect(minimumTake(book, 10n, new Set(["mine"]))).toBe(12n);
  expect(minimumTake(book.slice(0, 4), 10n, new Set(["mine"]))).toBeNull();
  expect(minimumTake([], NO_CAP, none)).toBeNull();
});

describe("sweep, as POST /takes takes", () => {
  test("pays each part's price rounded up, receives it rounded down", () => {
    // 10 USDC at 1.001 USDC per pUSD: 9.990009 pUSD, costing 9.999999009 rounded up.
    expect(sweep([level("a", 25_000_000, 25_025_000, 25_000_000)], NO_CAP, none, 10_000_000n)).toEqual({
      out: 9_990_009n,
      pay: 10_000_000n,
      parts: 1,
    });
  });

  test("goes through the book best first, the last order in part", () => {
    const levels = [level("a", 1_000_000, 1_000_000, 3_000_000), level("b", 1_000_000, 2_000_000, 5_000_000)];
    expect(sweep(levels, NO_CAP, none, 5_000_000n)).toEqual({ out: 4_000_000n, pay: 5_000_000n, parts: 2 });
  });

  test("takes at most max_fill from one level", () => {
    const levels = [level("a", 1, 1, 2_000_000_000), level("b", 1, 1, 1_000_000_000)];
    expect(sweep(levels, 1_000_000_000n, none, 1_500_000_000n)).toEqual({
      out: 1_500_000_000n,
      pay: 1_500_000_000n,
      parts: 2,
    });
  });

  test("skips an order whose share falls below its min_fill", () => {
    const levels = [level("a", 1, 1, 50_000_000, 5_000_000), level("b", 1, 2, 50_000_000, 1_000_000)];
    expect(sweep(levels, NO_CAP, none, 2_000_000n)).toEqual({ out: 1_000_000n, pay: 2_000_000n, parts: 1 });
  });

  test("leaves one's own orders out", () => {
    const levels = [level("mine", 1, 1, 10_000_000), level("b", 1, 2, 10_000_000)];
    expect(sweep(levels, NO_CAP, new Set(["mine"]), 2_000_000n)).toEqual({ out: 1_000_000n, pay: 2_000_000n, parts: 1 });
  });

  test("goes through at most MAX_PARTS levels", () => {
    const levels = Array.from({ length: 10 }, (_, index) => level(`o${index}`, 1, 1, 1_000_000));
    expect(sweep(levels, NO_CAP, none, 20_000_000n)).toEqual({ out: BigInt(MAX_PARTS) * 1_000_000n, pay: BigInt(MAX_PARTS) * 1_000_000n, parts: MAX_PARTS });
  });

  test("the receiving venue's minimum applies to all parts together, not to each order", () => {
    // Three makers with 2 pUSD left each, as Polymarket's 5 pUSD minimum leaves them.
    const levels = ["a", "b", "c"].map(id => level(id, 1, 1, 2_000_000, 1_000_000));
    expect(sweep(levels, NO_CAP, none, 5_000_000n, MAX_PARTS, 5_000_000n)).toEqual({ out: 5_000_000n, pay: 5_000_000n, parts: 3 });
    expect(sweep(levels, NO_CAP, none, 4_999_999n, MAX_PARTS, 5_000_000n)).toEqual({ out: 0n, pay: 0n, parts: 0 });
    expect(sweep(levels, NO_CAP, none, 5_000_000n, 2, 5_000_000n).parts).toBe(0);
    expect(minimumTake(levels, NO_CAP, none, 5_000_000n)).toBe(5_000_000n);
    expect(minimumTake(levels, NO_CAP, none, 7_000_000n)).toBeNull();
    expect(minimumTake(levels, NO_CAP, none)).toBe(1_000_000n);
  });

  test("a wallet's minimum applies to each part, fee deducted, as a failed batch delivers them alone", () => {
    const levels = ["a", "b"].map(id => level(id, 1, 1, 9_999));
    const wallet = { total: 0n, part: 10_000n };
    expect(sweep([...levels, level("c", 1, 1, 10_000)], NO_CAP, none, 30_000n, MAX_PARTS, wallet)).toEqual({ out: 10_000n, pay: 10_000n, parts: 1 });
    expect(sweep(levels, NO_CAP, none, 30_000n, MAX_PARTS, wallet).parts).toBe(0);
    expect(sweep([level("c", 1, 1, 10_000)], NO_CAP, none, 10_000n, MAX_PARTS, wallet, Date.now(), takeFee("lighter", 3, 3)).parts).toBe(0);
    const venues = [{ id: "polymarket", release_minimum: "5000000", chain: { wallet: { minimum: "10000" } } }];
    expect(deliveryFloor(venues, "polymarket")).toEqual({ total: 5_000_000n, part: 0n });
    expect(deliveryFloor(venues, "polymarket", "wallet")).toEqual(wallet);
    // A remainder under the per-part minimum cannot form a part: the take pays all the rest.
    const book = [level("a", 1, 1, 100_000), level("b", 1, 1, 1_000_000)];
    const swept = sweep(book, NO_CAP, none, 105_000n, MAX_PARTS, wallet);
    expect(swept).toEqual({ out: 100_000n, pay: 100_000n, parts: 1 });
    expect(paysAll(book, none, 105_000n, swept, undefined, Date.now(), wallet)).toBe(true);
    expect(sweep(book, NO_CAP, none, 110_000n, MAX_PARTS, wallet).parts).toBe(2);
    expect(paysAll(book, none, 105_000n, swept)).toBe(false);
    expect(() => checkQuote({ max_fill: String(NO_CAP), levels: book, taker_fee_bps: 0 }, none, { amount_in: "105000", min_out: "100000" }, wallet)).not.toThrow();
    // With the fee on delivery, a part needs 10,003 out to deliver 10,000: 10,002 left over is paid.
    const fee = takeFee("lighter", 3, 3);
    const short = sweep(book, NO_CAP, none, 110_002n, MAX_PARTS, wallet, Date.now(), fee);
    expect(short.parts).toBe(1);
    expect(paysAll(book, none, 110_002n, short, fee, Date.now(), wallet)).toBe(true);
    expect(sweep(book, NO_CAP, none, 110_003n, MAX_PARTS, wallet, Date.now(), fee).parts).toBe(2);
    const one = sweep(book, NO_CAP, none, 110_003n, 1, wallet, Date.now(), fee);
    expect(paysAll(book, none, 110_003n, one, fee, Date.now(), wallet)).toBe(false);
  });

  test("an empty book or no amount takes nothing", () => {
    expect(sweep([], NO_CAP, none, 5_000_000n)).toEqual({ out: 0n, pay: 0n, parts: 0 });
    expect(sweep([level("a", 1, 1, 1_000_000)], NO_CAP, none, 0n)).toEqual({ out: 0n, pay: 0n, parts: 0 });
  });
});

test("fresh quote validation respects the reviewed amount, minimum and part limit", () => {
  const quoted = level("order", 1_000_000, 1_000_000, 5_000_000, 1_000_000);
  const book = { max_fill:"100000000",taker_fee_bps:0,levels:[quoted] };
  const input = { amount_in: "5000000", min_out: "4900000", max_parts: 2 };
  expect(() => checkQuote(book,new Set(),input)).not.toThrow();
  expect(() => checkQuote({...book,levels:[{...quoted,receive:"1010000"}]},new Set(),input)).not.toThrow();
  expect(() => checkQuote({...book,levels:[{...quoted,supply:"990000",available:"6000000"}]},new Set(),input)).not.toThrow();
  expect(() => checkQuote({...book,levels:[{...quoted,receive:"1100000"}]},new Set(),input)).toThrow("minimum");
  const split = {...book, levels:[{...quoted,available:"3000000"},{...quoted,order_id:"other",available:"2000000"}]};
  expect(() => checkQuote(split,new Set(),input)).not.toThrow();
  expect(() => checkQuote(split,new Set(),{...input,max_parts:1})).toThrow("minimum");
  expect(() => checkQuote({...book,levels:[{...quoted,available:"4000000"}]},new Set(),input)).toThrow("minimum");
  expect(() => checkQuote({...book,levels:[]},new Set(),input)).toThrow("No executable price");
  expect(() => checkQuote(split,new Set(),input,5_000_000n)).not.toThrow();
  expect(() => checkQuote(split,new Set(),input,5_000_001n)).toThrow("No executable price");
});

test("a fee on the payment comes on top of the price, one on the delivery out of the output, as the server plans", () => {
  const book = [level("maker", 5_000_000, 5_003_250, 5_000_000)];
  // 2,001,300 pays 2,000,000 at the price, and ⌊2,001,300 × 3 / 10,000⌋ = 600 on top.
  expect(sweep(book, NO_CAP, none, 2_001_900n, MAX_PARTS, 0n, Date.now(), takeFee("polymarket", 3, 3))).toEqual({ out: 2_000_000n, pay: 2_001_900n, parts: 1 });
  // From Lighter, the offer delivers 2,000,000 for 2,001,300, ⌊2,000,000 × 3 / 10,000⌋ = 600 of it the fee.
  expect(sweep(book, NO_CAP, none, 2_001_300n, MAX_PARTS, 0n, Date.now(), takeFee("lighter", 3, 3))).toEqual({ out: 1_999_400n, pay: 2_001_300n, parts: 1 });
  expect(takeFee("polymarket", 3, undefined)).toEqual({ bps: 0n, onDelivery: false });
  const priced = { max_fill: String(NO_CAP), taker_fee_bps: 3, levels: book };
  expect(() => checkQuote(priced, none, { from: "polymarket", amount_in: "2001900", min_out: "2000000", max_fee_bps: 3 })).not.toThrow();
  expect(() => checkQuote(priced, none, { from: "polymarket", amount_in: "2001300", min_out: "2000000", max_fee_bps: 3 })).toThrow();
  expect(() => checkQuote(priced, none, { from: "polymarket", amount_in: "2001900", min_out: "2000000", max_fee_bps: 2 })).toThrow("above what this transfer accepts");
});

test("a remainder the fee's rounding leaves is no shortfall", () => {
  // 1:1 at 100 bps: 102,000,000 buys 100,990,099, the one unit left buying nothing more.
  const book = { max_fill: String(NO_CAP), taker_fee_bps: 100, levels: [level("maker", 1, 1, 1_000_000_000)] };
  const input = { from: "polymarket", amount_in: "102000000", min_out: "100900000", max_fee_bps: 100 };
  expect(sweep(book.levels, NO_CAP, none, 102_000_000n, MAX_PARTS, 0n, Date.now(), takeFee("polymarket", 100, 100))).toEqual({ out: 100_990_099n, pay: 101_999_999n, parts: 1 });
  expect(() => checkQuote(book, none, input)).not.toThrow();
  expect(() => checkQuote({ ...book, levels: [level("maker", 1, 1, 50_000_000)] }, none, { ...input, min_out: "0" })).toThrow();
});

test("a full level leaves a later one its minimum", () => {
  // Hyperliquid → Aster as the book showed it: the best level, drawn whole, would leave 0.218533, below the next level's minimum.
  const aster = 10n ** 12n;
  const gap = (order_id: string, supply: bigint, receive: bigint) => ({
    order_id, valid_until: "2099-01-01T00:00:00Z", supply: String(supply * aster), receive: String(receive),
    available: String(supply * aster), min_fill: String(5_000_000n * aster),
  });
  const levels = [gap("a", 996_513_621n, 995_930_153n), gap("b", 527_672_409n, 527_569_547n)];
  const max = 1_000_000_000n * aster;
  const amount = 996_148_686n;
  const taken = sweep(levels, max, none, amount);
  expect(taken.parts).toBe(2);
  expect(paysAll(levels, none, amount, taken)).toBe(true);
  const book = { max_fill: String(max), levels, taker_fee_bps: 0 };
  expect(() => checkQuote(book, none, { amount_in: String(amount), min_out: String(986_620_000n * aster) })).not.toThrow();
  // One part allowed: the best level's capacity, the rest unpaid.
  expect(sweep(levels, max, none, amount, 1)).toEqual({ out: 996_513_621n * aster, pay: 995_930_153n, parts: 1 });
});

test("leaving room never delivers less, and a venue payment stays one part", () => {
  // Giving the best level's room to a pricier one would pay 5.05 for 4.95 where the best level alone gives 5 for 5.
  const pricier = [level("a", 5_000_000, 5_000_000, 5_000_000, 1_000_000), level("b", 5_000_000, 5_500_000, 5_000_000, 1_000_000)];
  expect(sweep(pricier, NO_CAP, none, 5_050_000n)).toEqual({ out: 5_000_000n, pay: 5_000_000n, parts: 1 });
  expect(minimumTake(pricier, NO_CAP, none, 5_000_000n)).toBe(5_000_000n);
  // Paid from Lighter, one level only: what the best level leaves of 101 stays unpaid.
  const levels = [level("a", 100_000_000, 100_000_000, 100_000_000), level("b", 100_000_000, 100_000_000, 100_000_000, 20_000_000)];
  const book = { max_fill: String(NO_CAP), levels, taker_fee_bps: 0 };
  expect(() => checkQuote(book, none, { amount_in: "101000000", min_out: "100000000", from: "lighter" })).toThrow("minimum");
  expect(() => checkQuote(book, none, { amount_in: "101000000", min_out: "100000000", from: "hyperliquid" })).not.toThrow();
});

test("the total floor counts the room left", () => {
  // The best level alone falls short of the venue's minimum deposit, the two levels together meet it.
  const levels = [level("a", 4_000_000, 4_000_000, 4_000_000, 1_000_000), level("b", 10_000_000, 10_000_000, 10_000_000, 2_000_000)];
  expect(sweep(levels, 10_000_000n, none, 5_000_000n, MAX_PARTS, 5_000_000n)).toEqual({ out: 5_000_000n, pay: 5_000_000n, parts: 2 });
  expect(minimumTake(levels, 10_000_000n, none, 5_000_000n)).toBe(5_000_000n);
});
