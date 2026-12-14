import { expect, test } from "bun:test";
import { apiError, bybit, countingSigner, mockApi, walletId, type Handler } from "./mock.test.ts";
import { CHAINS, EIP712Domain, ESCROW, minimumReceived, schemas } from "./protocol/protocol.ts";
import { record, required } from "./protocol/validation.ts";
import { route, type RouteRequest } from "./route.ts";
import { memoryStore } from "./store.ts";
import { TransferPending } from "./transfer.ts";

const owner = `0x${"11".repeat(20)}` as const, maker = `0x${"22".repeat(20)}`, id = `0x${"aa".repeat(32)}`;
const now = () => Math.floor(Date.now() / 1000);
const at = (seconds: number) => new Date((now() + seconds) * 1000).toISOString();

/**
 * The API for a route from Polymarket to Aster through Hyperliquid, 1 USDC each take, the second continuing what the first delivered;
 * with `wallet`, back to Polygon, to that address, no account of it linked. Through GMX (`viaWallet` in the hub's Arbitrum wallet),
 * the delivery waits in the GMX Account and a continuation with `withdraw` `whole` withdraws all of it until its transferOut is recorded.
 */
function api(options: { continuable?: string; unknownReads?: number; hub?: string; undelivered?: boolean; refunded?: boolean; viaHeld?: string; secondExpired?: boolean; wallet?: string; secondMinOut?: string;
  via?: string; viaWallet?: string } = {}) {
  const hub = options.hub ?? owner, end = options.wallet, via = options.via ?? "hyperliquid";
  const legs = { first: { from: "polymarket", to: via }, second: { from: via, to: end ? "polymarket" : "aster" } };
  const intents: Record<string, Record<string, unknown>> = {};
  const records: Record<string, unknown>[] = [];
  const delivery = { claimed: false };
  let unknown = options.unknownReads ?? 0;
  const intent = (key: "first" | "second", body: Record<string, unknown>) => {
    const leg = legs[key], chain = required(CHAINS[leg.from]);
    const count = records.filter(row => row.previous_transfer_id).length;
    const payer = key === "first" ? owner : hub, whole = body.withdraw === "whole";
    return { id: key === "first" || count === 0 ? `transfer-${key}` : `transfer-${key}-${count + 1}`, client_transfer_id: body.client_transfer_id, client_take_id: `take-client-${key}`, ...leg, amount_in: body.amount_in, min_out: body.min_out,
      ...(body.max_fee_bps === undefined ? {} : { max_fee_bps: body.max_fee_bps }),
      funding: body.funding ?? "venue", max_parts: 8, payer: key === "first" ? owner : hub, recipient: body.recipient, from_chain_id: chain.id, to_chain_id: required(CHAINS[leg.to]).id, withdrawal: null, take_id: null as string | null,
      withdrawal_preparation: null, take_final: null, then: body.then ?? null, previous_transfer_id: body.previous_transfer_id ?? null, destination: body.destination ?? "venue",
      continuable: key === "first" && delivery.claimed ? options.continuable ?? "1000000" : null, cancelled_at: null, created_at: at(0),
      ...whole ? { withdraw: "whole" } : {}, transfer_out_hash: null as string | null,
      funding_plan: { venue: leg.from, owner: payer, amount: body.amount_in, deposit: "0", withdrawal_amount: whole ? body.amount_in : "0", withdrawal_to: whole ? "signer" : null, observed_at: at(0),
        payment_setup: "done", requests: [...whole ? [{ kind: "transfer_out", signer: payer, chain_id: chain.id }] : [], { kind: "pay_take", signer: payer, chain_id: chain.id }] } };
  };
  const fill = (key: "first" | "second") => {
    const leg = legs[key], claimed = key === "first" && delivery.claimed;
    return { funding: intents[key]?.funding ?? "venue", id: `fill-${key}`, take_id: `take-${key}`, order_id: id, sequence: 1, role: "taker", state: claimed ? options.refunded ? "REFUNDED" : "SETTLED" : "PAID", from_venue: leg.from, to_venue: leg.to,
      amount_in: key === "first" ? "1000000" : String(intents.second?.amount_in ?? "1000000"), amount_out: key === "first" || end ? "1000000" : String(10n ** 18n), payer: key === "first" ? owner : hub,
      maker_recipient: maker, taker_recipient: key === "first" ? hub : end ?? owner,
      taker_fee: "0", swap_id: id, destination: "venue", hashlock: `0x${"bb".repeat(32)}`, pay_by: at(45), t1: at(3600), t2: at(7200), signed_at: null, payment_leg: "NONE", maker_leg: claimed ? options.refunded ? "ABANDONED" : "CLAIMED" : "NONE",
      maker_claimed_at: claimed ? at(-5) : null, transactions: [], delivery_hash: null, payment_locked_at: null, delivery_to: leg.to === "aster" ? owner : null,
      ...key === "second" && end ? { destination: "wallet", swap_id: walletId } : {} };
  };
  const prepared = (key: "first" | "second") => {
    const leg = legs[key], pay = required(CHAINS[leg.from]), receive = required(CHAINS[leg.to]), reserved = { ...fill(key), state: "RESERVED" };
    const payer = key === "first" ? owner : hub;
    const wallet = key === "second" && end;
    const payment = { payer, swapId: reserved.swap_id, recipient: maker, amount: reserved.amount_in, hashlock: reserved.hashlock, refundAt: now() + 7200, deadline: now() + 45, orderId: id, sequence: 1,
      amountOut: reserved.amount_out, receiveChainId: receive.id, receiveToken: wallet ? receive.walletToken : receive.token, receiveEscrow: receive.escrow, receiveRecipient: key === "first" ? hub : end ?? owner, dex: 0 };
    const least = wallet ? { token: required(receive.walletToken), amount: String(minimumReceived(leg.to, BigInt(reserved.amount_out))) } : null;
    return { take: { funding: intents[key]?.funding ?? "venue", id: `take-${key}`, fills: [reserved], minimum_received: least }, to_sign: [{ kind: "pay_take", fill_id: reserved.id, signer: payer,
      typed_data: { types: { EIP712Domain, ...schemas.PayTake }, primaryType: "PayTake", domain: { name: "LaMarge", version: "1", chainId: pay.id, verifyingContract: pay.escrow }, message: { payer, deposit: "0", payments: [payment] } } }] };
  };
  // Through GMX, what was delivered is in the GMX Account, apart from the wallet.
  const balance = (venue: string, held: string) => ({ venue, address: venue === via ? hub : owner, venue_wallet: null, chain_balance: venue === "gmx" ? options.viaWallet ?? "0" : held, chain_error: null,
    chain_read_at: at(0), escrow_balance: "0", deposit_balance: "0", withdrawable: venue === "gmx" ? held : "0", withdrawal_fee: "0", withdrawal_reserve: "0", read_at: at(0) });
  const book = (from: string, to: string) => ({ from, to, max_fill: String(10n ** 24n), levels: [{ order_id: id, supply: to === "aster" ? String(10n ** 18n) : "1000000", receive: "1000000", available: String(10n ** 24n), min_fill: "1", valid_until: at(60) }] });
  const routes: Record<string, Handler> = {
    "GET /v1/venues": () => Object.entries(CHAINS).map(([venue, chain]) => ({ id: venue, enabled: true, chain: { ...chain, permit: { name: chain.permit, version: chain.version }, wallet_funding: chain } })),
    "GET /v1/wallets/polymarket": () => ({ venue: "polymarket", address: owner, chain_id: 137, escrow: ESCROW,
      token: required(CHAINS.polymarket).token, decimals: 6, symbol: "pUSD", block: 1, wallet: "1000000", available: "0",
      spendable_wallet: "1000000", spendable_available: "0", committed_wallet: "0", committed_available: "0", observed_at: at(0),
      payment_setup: { address: owner, authorized: true, pending: false, hash: null, permit: null } }),
    "GET /v1/orders": () => [],
    "GET /v1/books": (_body, query) => book(String(query.get("from")), String(query.get("to"))),
    "POST /v1/transfers": body => {
      const key = body.previous_transfer_id ? "second" : "first";
      const known = records.find(row => row.client_transfer_id === body.client_transfer_id);
      if (known) {
        // The server answers a client id again only with the terms it was first opened with.
        if (known.amount_in !== body.amount_in || known.min_out !== body.min_out) return apiError(409, "STATE_CONFLICT", "client ID was already used with different parameters");
        return known;
      }
      const opened = intent(key, body);
      // A server answering, and keeping, a continuation that asks less than the caller's terms allow.
      if (key === "second" && options.secondMinOut) opened.min_out = options.secondMinOut;
      records.push(opened);
      intents[key] = opened;
      return opened;
    },
    "GET /v1/transfers": () => ({ data: [...records].reverse(), next_cursor: null, has_more: false }),
    "GET /v1/transfers/transfer-first": () => ({ ...required(intents.first), continuable: delivery.claimed && unknown-- <= 0 ? options.continuable ?? "1000000" : null }),

    "GET /v1/balances": () => [balance("polymarket", "1000000"), balance(via, options.viaHeld ?? (delivery.claimed ? "1000000" : "0")), balance("aster", "0")],
    "POST /v1/transfers/transfer-second/transfer_out": body => {
      const second = required(intents.second);
      second.transfer_out_hash = String(body.tx_hash);
      second.funding_plan = { ...record(second.funding_plan), withdrawal_amount: "0", withdrawal_to: null, requests: [{ kind: "pay_take", signer: hub, chain_id: required(CHAINS[via]).id }] };
      return second;
    },
    "POST /v1/takes": body => { const key = body.transfer_intent_id === "transfer-first" ? "first" : "second"; required(intents[key]).take_id = `take-${key}`; return prepared(key); },
    "GET /v1/takes/take-first": () => { delivery.claimed = !options.undelivered; return { take: { id: "take-first", fills: [fill("first")] }, to_sign: [] }; },
    "POST /v1/takes/take-first/signatures": () => ({ fills: [fill("first")] }),
    "POST /v1/takes/take-second/signatures": () => ({ fills: [fill("second")] }),
    "GET /v1/takes/take-second": () => ({ take: { id: "take-second", fills: [options.secondExpired ? { ...fill("second"), state: "EXPIRED", maker_leg: "ABANDONED" } : fill("second")] }, to_sign: [] }),
  };
  // Any transfer opened is read, and cancelled unless it has a take.
  const { client, calls, bodies } = mockApi(routes, name => {
    const opened = records.find(row => name === `GET /v1/transfers/${String(row.id)}`);
    const cancelled = records.find(row => name === `DELETE /v1/transfers/${String(row.id)}`);
    return opened ? () => opened : cancelled ? () => {
      if (cancelled.take_id) return apiError(409, "STATE_CONFLICT", "a transfer with a take cannot be cancelled");
      cancelled.cancelled_at = at(0);
      return null;
    } : undefined;
  });
  return { client, calls, bodies, intents, records, options };
}

const signer = (address: `0x${string}` = owner) => countingSigner(address);
const request: RouteRequest = { client_transfer_id: "move-1", from: "polymarket", via: "hyperliquid", to: "aster", amount_in: "1000000", min_out: "1000000",
  then: { amount_in: "1000000", min_out: String(10n ** 18n) }, recipient: owner, funding: "wallet" };

test("a route pays the first take, waits for its delivery on the venue between, then continues what is left to its end", async () => {
  const { client, calls, intents } = api();
  const paying = signer();
  const named: string[] = [];
  const { first, second } = await route(client, paying, request, { pollMs: 1, onIntent: intent => { named.push(String(intent.client_transfer_id)); } });
  expect(first.map(fill => fill.maker_leg)).toEqual(["CLAIMED"]);
  expect(second.map(fill => [fill.from_venue, fill.to_venue])).toEqual([["hyperliquid", "aster"]]);
  expect(paying.signed).toBe(2);
  expect(named).toEqual(["move-1", "move-1.2"]);
  expect(required(intents.first).then).toMatchObject({ to: "aster", amount_in: "1000000" });
  expect(required(intents.second).previous_transfer_id).toBe("transfer-first");
  expect(calls.indexOf("GET /v1/takes/take-first")).toBeLessThan(calls.lastIndexOf("POST /v1/transfers"));
});

test("a continuation asking less than the caller's terms is never signed, answered or resumed", async () => {
  const { client, calls } = api({ secondMinOut: "1" });
  const paying = signer();
  await expect(route(client, paying, request, { pollMs: 1 })).rejects.toThrow("Transfer terms changed");
  await expect(route(client, paying, { ...request, transfer_id: "transfer-first", then_transfer_id: "transfer-second" }, { pollMs: 1 })).rejects.toThrow("Transfer terms changed");
  expect(paying.signed).toBe(1);
  expect(calls.filter(call => call === "POST /v1/takes")).toHaveLength(1);
});

test("with keepFloor, a continuation of less than planned still asks the whole floor; without, its share", async () => {
  const share = String(99n * 10n ** 16n);
  const kept = api({ continuable: "990000", secondMinOut: share });
  await expect(route(kept.client, signer(), request, { pollMs: 1, keepFloor: true })).rejects.toThrow("Transfer terms changed");
  const scaled = api({ continuable: "990000" });
  const paying = signer();
  await route(scaled.client, paying, request, { pollMs: 1 });
  expect(required(scaled.intents.second)).toMatchObject({ amount_in: "990000", min_out: share });
  expect(paying.signed).toBe(2);
});

test("with keepFloor, a first take delivering more than planned keeps the floor as it is", async () => {
  const more = api();
  const paying = signer();
  const planned = { ...request, then: { amount_in: "990000", min_out: String(99n * 10n ** 16n) } };
  await route(more.client, paying, planned, { pollMs: 1, keepFloor: true });
  expect(required(more.intents.second)).toMatchObject({ amount_in: "1000000", min_out: planned.then.min_out });
  expect(paying.signed).toBe(2);
});

test("each take of a route accepts its own leg's fee", async () => {
  const { client, intents } = api();
  await route(client, signer(), { ...request, max_fee_bps: 2, then: { ...request.then, max_fee_bps: 5 } }, { pollMs: 1 });
  expect(required(intents.first).max_fee_bps).toBe(2);
  expect(required(intents.first).then).toMatchObject({ max_fee_bps: 5 });
  expect(required(intents.second).max_fee_bps).toBe(5);
});

test("what is left to continue with is read again until LaMarge knows it, within the wait for the arrival", async () => {
  const { client } = api({ unknownReads: 2 });
  const { second } = await route(client, signer(), request, { pollMs: 1 });
  expect(second).toHaveLength(1);
});

test("a route sleeps between its reads as the caller says: a minute's poll there takes no minute here", async () => {
  const { client } = api();
  const slept: number[] = [];
  const { second } = await route(client, signer(), request, { pollMs: 60_000, sleep: ms => { slept.push(ms); return Promise.resolve(); } });
  expect(second).toHaveLength(1);
  expect(slept.length).toBeGreaterThan(0);
  expect(slept.every(ms => ms === 60_000)).toBe(true);
});

test("what LaMarge leaves to continue with never goes past what the first take delivered", async () => {
  const { client, calls } = api({ continuable: "1000001" });
  const paying = signer();
  await expect(route(client, paying, request, { pollMs: 1 })).rejects.toThrow("more to continue with than the first take delivered");
  expect(paying.signed).toBe(1);
  expect(calls.filter(call => call === "POST /v1/transfers")).toHaveLength(1);
});

test("run again with its second transfer's id, a route follows that one with the parts it was opened with, never opens another", async () => {
  const { client, calls, intents } = api();
  const paying = signer();
  const named: Record<string, string> = {};
  const onIntent = (intent: { id: string; previous_transfer_id?: string | null }) => { named[intent.previous_transfer_id ? "second" : "first"] = intent.id; };
  await route(client, paying, request, { pollMs: 1, onIntent });
  Object.assign(intents.first ?? {}, { max_parts: 1 });
  Object.assign(intents.second ?? {}, { max_parts: 1 });
  const again = await route(client, paying, { ...request, transfer_id: named.first, then_transfer_id: named.second }, { pollMs: 1 });
  expect(again.second.map(fill => fill.id)).toEqual(["fill-second"]);
  expect(paying.signed).toBe(2);
  expect(calls.filter(call => call === "POST /v1/transfers")).toHaveLength(2);
});

test("what is left under a hundredth of the second take waits on the venue between", async () => {
  const { client, calls } = api({ continuable: "9999" });
  const { second } = await route(client, signer(), request, { pollMs: 1 });
  expect(second).toEqual([]);
  expect(calls.filter(call => call === "POST /v1/transfers")).toHaveLength(1);
});

test("a route whose first transfer names another end is never paid", async () => {
  const { client } = api();
  await route(client, signer(), request, { pollMs: 1 });
  const paying = signer();
  await expect(route(client, paying, { ...request, recipient: maker, transfer_id: "transfer-first" }, { pollMs: 1 })).rejects.toThrow("Transfer terms changed");
  await expect(route(client, paying, { ...request, then: { amount_in: "2000000", min_out: "1" }, transfer_id: "transfer-first" }, { pollMs: 1 })).rejects.toThrow("Transfer terms changed");
  expect(paying.signed).toBe(0);
});

test("the account linked on the venue between, when another, receives the first take and pays the second", async () => {
  const hub = `0x${"33".repeat(20)}` as const;
  const { client, intents } = api({ hub });
  const first = signer(), between = signer(hub);
  const { second } = await route(client, first, request, { viaSigner: between, sleep: async () => {} });
  expect(second.map(fill => fill.state)).toEqual(["PAID"]);
  expect([first.signed, between.signed]).toEqual([1, 1]);
  expect([intents.first?.recipient, intents.second?.payer]).toEqual([hub, hub]);
  // Without it, the signer is taken for that account, and a route to another is never paid.
  await expect(route(api({ hub }).client, signer(), request, { sleep: async () => {} })).rejects.toThrow();
});

test("a first take that delivered nothing ends the route; one still able to deliver leaves it pending", async () => {
  const { client, calls } = api({ refunded: true });
  expect((await route(client, signer(), request, { pollMs: 1 })).second).toEqual([]);
  expect(calls.filter(call => call === "POST /v1/transfers")).toHaveLength(1);
  let time = Date.now();
  const waiting = route(api({ undelivered: true }).client, signer(), request, { now: () => time, sleep: async ms => { time += ms; } });
  expect(await waiting.catch((error: unknown) => error instanceof TransferPending && error.reason)).toBe("arrival_unconfirmed");
});

test("a continuation cancelled before it was paid is followed, from the history, by one successor with what is left now; the first take is never paid again", async () => {
  const { client, calls, records, options } = api();
  const paying = signer();
  const leave = { onIntent: (intent: { previous_transfer_id?: string | null }) => { if (intent.previous_transfer_id) throw new Error("Operation cancelled"); } };
  const cancel = async () => { await client.call("cancelTransfer", { path: { id: String(records.at(-1)?.id) } }); };
  await expect(route(client, paying, request, { pollMs: 1, ...leave })).rejects.toThrow("Operation cancelled");
  await cancel();
  // Meanwhile the venue between's fee grew, so less is left.
  options.continuable = "900000";
  await expect(route(client, paying, { ...request, transfer_id: "transfer-first" }, { pollMs: 1, ...leave })).rejects.toThrow("Operation cancelled");
  await cancel();
  const resumed = await route(client, paying, { ...request, transfer_id: "transfer-first", then_transfer_id: "transfer-second" }, { pollMs: 1 });
  expect(resumed.second.map(fill => fill.amount_in)).toEqual(["900000"]);
  expect(records.map(row => [row.client_transfer_id, row.amount_in, Boolean(row.cancelled_at)])).toEqual([["move-1", "1000000", false], ["move-1.2", "1000000", true],
    ["renew:transfer-second", "900000", true], ["renew:transfer-second-2", "900000", false]]);
  expect(calls.filter(call => call === "POST /v1/takes/take-first/signatures")).toHaveLength(1);
  expect(paying.signed).toBe(2);
});

test("a continuation's replacement found in the history goes on through the one it replaced, never funded again", async () => {
  const { client, calls, intents, options } = api();
  const store = memoryStore();
  let declined = false;
  const paying = { ...signer(), signTypedData: async () => { if (intents.second && !declined) { declined = true; throw new Error("User rejected the request"); } paying.signed++; return "0x00" as const; } };
  await expect(route(client, paying, request, { pollMs: 1, store })).rejects.toThrow("User rejected");
  // Its take expired unsigned; the replacement was opened, but its answer was lost: nothing records it as funded.
  options.secondExpired = true;
  const second = required(intents.second);
  await client.call("postTransfer", { body: { client_transfer_id: `retry:${String(second.id)}`, from: "hyperliquid", to: "aster", amount_in: String(second.amount_in), min_out: String(second.min_out),
    max_parts: 8, payer: owner, recipient: owner, previous_transfer_id: "transfer-first" } });
  options.viaHeld = "0";
  const resumed = await route(client, paying, { ...request, transfer_id: "transfer-first" }, { pollMs: 1, store });
  expect(resumed.second).toHaveLength(1);
  expect(calls.filter(call => call.includes("/withdrawal"))).toEqual([]);
});

test("a route whose own client id begins as a replacement's resumes its continuation as it is", async () => {
  for (const named of [false, true]) {
    const { client, intents } = api();
    const own = { ...request, client_transfer_id: "retry:rebalance-1" };
    const leave = { onIntent: (intent: { previous_transfer_id?: string | null }) => { if (intent.previous_transfer_id) throw new Error("Operation cancelled"); } };
    await expect(route(client, signer(), own, { pollMs: 1, ...leave })).rejects.toThrow("Operation cancelled");
    expect(intents.second?.client_transfer_id).toBe("retry:rebalance-1.2");
    const resumed = await route(client, signer(), { ...own, transfer_id: "transfer-first", ...named ? { then_transfer_id: "transfer-second" } : {} }, { pollMs: 1 });
    expect(resumed.second).toHaveLength(1);
  }
});

test("a first transfer cancelled for a renewal whose answer was lost is replaced on resume, not refused", async () => {
  const { client, records } = api();
  const store = memoryStore();
  await client.call("postTransfer", { body: { client_transfer_id: request.client_transfer_id, from: request.from, to: request.via, amount_in: request.amount_in, min_out: request.min_out,
    max_parts: 8, payer: owner, recipient: owner, then: { to: request.to, recipient: request.recipient, amount_in: request.then.amount_in, min_out: request.then.min_out } } });
  required(records[0]).cancelled_at = at(0);
  await store.save("renewal:transfer-first", true);
  const { first } = await route(client, signer(), { ...request, transfer_id: "transfer-first" }, { pollMs: 1, store });
  expect(first.map(fill => fill.maker_leg)).toEqual(["CLAIMED"]);
  expect(records[1]?.client_transfer_id).toBe("renew:transfer-first");
});

const toWallet: RouteRequest = { ...request, to: "polymarket", then: { amount_in: "1000000", min_out: "1000000" }, recipient: bybit, destination: "wallet" };

test("a route ending in a wallet names it in `then` and its continuation, which pays the address with no account linked there", async () => {
  const { client, intents, bodies } = api({ wallet: bybit });
  const paying = signer();
  const { second } = await route(client, paying, toWallet, { pollMs: 1 });
  expect(second.map(fill => [fill.to_venue, fill.destination, fill.taker_recipient])).toEqual([["polymarket", "wallet", bybit]]);
  expect(required(intents.first).then).toMatchObject({ to: "polymarket", recipient: bybit, destination: "wallet" });
  expect([intents.first?.destination, intents.second?.destination]).toEqual(["venue", "wallet"]);
  expect(required(bodies["POST /v1/takes"]).map(body => [body.destination, body.recipient])).toEqual([[undefined, undefined], ["wallet", bybit]]);
  // Run again, it follows the same continuation.
  const again = await route(client, paying, { ...toWallet, transfer_id: "transfer-first", then_transfer_id: "transfer-second" }, { pollMs: 1 });
  expect(again.second.map(fill => fill.destination)).toEqual(["wallet"]);
  expect(paying.signed).toBe(2);
});

test("a route whose end, first transfer or continuation differs by its destination alone is never paid", async () => {
  const { client, calls, intents } = api({ wallet: bybit });
  await route(client, signer(), toWallet, { pollMs: 1 });
  const paying = signer();
  const resume = { ...toWallet, transfer_id: "transfer-first" };
  /** What a resumed route asks before it stops: refused by the route itself, nothing after the transfer it compares. */
  const refused = async (request: RouteRequest, last: string) => {
    const from = calls.length;
    await expect(route(client, paying, request, { pollMs: 1 })).rejects.toThrow("Transfer terms changed");
    expect(calls.slice(from).at(-1)).toBe(last);
    expect(calls.slice(from).filter(call => call === last)).toHaveLength(1);
  };
  await refused({ ...resume, destination: "venue" }, "GET /v1/transfers/transfer-first");
  // Only the route's end delivers to a wallet: a first transfer that would is no route's.
  Object.assign(required(intents.first), { destination: "wallet" });
  await refused(resume, "GET /v1/transfers/transfer-first");
  Object.assign(required(intents.first), { destination: "venue" });
  Object.assign(required(intents.second), { destination: "venue" });
  await refused({ ...resume, then_transfer_id: "transfer-second" }, "GET /v1/transfers/transfer-second");
  expect(paying.signed).toBe(0);
  const aster = api();
  await expect(route(aster.client, paying, { ...request, destination: "wallet" }, { pollMs: 1 })).rejects.toThrow("No wallet destination on aster");
  expect(aster.calls).toEqual([]);
});

test("through GMX, the continuation moves all the GMX Account received out by its own transferOut, the wallet's own USDC paying nothing", async () => {
  // The hub's wallet, a GMX bot's free margin, holds more than the continuation pays.
  const { client, calls, bodies, intents } = api({ via: "gmx", viaWallet: "3000000" });
  const sent: string[] = [];
  const hub = { ...signer(), sendTransaction: async ({ data }: { data: `0x${string}` }, broadcast?: (hash: `0x${string}`) => void | Promise<void>) => {
    sent.push(data);
    await broadcast?.(`0x${"cd".repeat(32)}`);
    return `0x${"cd".repeat(32)}` as const;
  } };
  const { second } = await route(client, hub, { ...request, via: "gmx" }, { pollMs: 1 });
  expect(second.map(fill => [fill.from_venue, fill.to_venue])).toEqual([["gmx", "aster"]]);
  expect(bodies["POST /v1/transfers"]?.map(body => body.withdraw)).toEqual([undefined, "whole"]);
  expect(sent).toHaveLength(1);
  expect(sent[0]?.slice(10 + 128, 10 + 192)).toBe((1_000_000).toString(16).padStart(64, "0"));
  expect(required(intents.second).transfer_out_hash).toBe(`0x${"cd".repeat(32)}`);
  expect(calls.lastIndexOf("POST /v1/takes")).toBeGreaterThan(calls.indexOf("POST /v1/transfers/transfer-second/transfer_out"));
});

test("through GMX, a continuation dismissed while it paid from a recorded transferOut is succeeded on its terms, from the wallet, never from the GMX Account", async () => {
  const source = "0193c4a1-5e00-7000-8000-00000000000a", replaced = "0193c4a1-5e00-7000-8000-00000000000b", hash = `0x${"cd".repeat(32)}` as const;
  // Its transferOut recorded, its take expired unsigned; its replacement then dismissed, before LaMarge kept such replacements.
  const earlier = (left: string | null) => {
    const mock = api({ via: "gmx", viaWallet: "3000000", continuable: "0" });
    const terms = { from: "gmx", to: "aster", amount_in: "1000000", min_out: String(10n ** 18n), max_parts: 8, payer: owner, recipient: owner, destination: "venue",
      previous_transfer_id: "transfer-first", withdraw: "whole", funding: "venue", created_at: at(0) };
    mock.records.push({ ...terms, id: source, client_transfer_id: "move-1.2", take_id: "take-0", transfer_out_hash: hash, left_in_wallet: left, cancelled_at: left ? at(0) : null },
      { ...terms, id: replaced, client_transfer_id: `retry:${source}`, take_id: null, transfer_out_hash: null, cancelled_at: at(0) });
    return mock;
  };
  const sent: string[] = [];
  const hub = { ...signer(), sendTransaction: async ({ data }: { data: `0x${string}` }) => { sent.push(data); return hash; } };
  const { client, bodies, intents } = earlier(null);
  const { second } = await route(client, hub, { ...request, via: "gmx" }, { pollMs: 1 });
  expect(second.map(fill => [fill.from_venue, fill.to_venue])).toEqual([["gmx", "aster"]]);
  expect(bodies["POST /v1/transfers"]?.[1]).toMatchObject({ client_transfer_id: `renew:${replaced}`, amount_in: "1000000", withdraw: "whole", previous_transfer_id: "transfer-first" });
  expect(required(intents.second).client_transfer_id).toBe(`renew:${replaced}`);
  expect(sent).toEqual([]);
  // Those funds left in the wallet, nothing follows them: what the GMX Account still holds is all the route continues.
  const ended = earlier("1000000");
  expect((await route(ended.client, hub, { ...request, via: "gmx" }, { pollMs: 1 })).second).toEqual([]);
  expect(ended.bodies["POST /v1/transfers"]).toHaveLength(1);
  expect(sent).toEqual([]);
});
