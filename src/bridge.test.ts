import { expect, test } from "bun:test";
import { bridge, waitForBridge, type Bridge, type BridgeInput, type MoveRequest } from "./bridge.ts";
import { bridgeApi, countingSigner, mockApi } from "./mock.test.ts";
import { CHAINS } from "./protocol/protocol.ts";
import { RELAY, bridgeTransactions, destinationCalls, relayOrderId } from "./protocol/relay.ts";
import { array, record, required } from "./protocol/validation.ts";
import type { Hex, Signer, Signing } from "./signer.ts";
import { memoryStore } from "./store.ts";

const payer = `0x${"11".repeat(20)}` as const, hash = `0x${"22".repeat(32)}` as const;
const arbitrum = { venue: "wallet" as const, chain_id: 42161, token: required(CHAINS.gmx).token };
const hypercore: MoveRequest = { client_move_id: "move-a", from: { venue: "hyperliquid" }, to: arbitrum, amount_in: "100000000", min_out: "99000000", payer, recipient: payer };
const fromWallet: MoveRequest = { ...hypercore, client_move_id: "move-b", from: arbitrum, to: { venue: "hyperliquid" } };

function scenario(terms: MoveRequest, tamper?: Parameters<typeof bridgeApi>[1]) {
  const server = bridgeApi({ ...terms, id: "move-1" }, tamper);
  let loseSignatures = 0, loseFence = false;
  const api = mockApi({ ...server.routes }, route => {
    const handler = server.fallback(route);
    if (route.endsWith("/signatures") && handler) return body => { const answer = handler(body, new URLSearchParams()); if (loseSignatures-- > 0) throw new TypeError("lost signatures"); return answer; };
    if (route.endsWith("/transactions") && handler) return body => { const answer = handler(body, new URLSearchParams()); if (loseFence && !body.tx_hash && !body.unsent) { loseFence = false; throw new TypeError("lost fence"); } return answer; };
    return handler;
  });
  let wallet: "ok" | "refuse" | "lose" = "ok";
  const sent: { chainId: number; to: Hex; data: Hex }[] = [];
  const signer = Object.assign(countingSigner(payer), { sendTransaction: async (tx: { chainId: number; to: Hex; data: Hex }, callback?: (hash: Hex) => void | Promise<void>) => {
    sent.push(tx);
    if (wallet === "refuse") throw { code: 4001 };
    if (tx.to === RELAY.depository && wallet === "lose") throw new TypeError("lost hash");
    if (tx.to !== RELAY.depository) server.funds.allowance = 100_000_000n;
    await callback?.(hash);
    return hash;
  } }) satisfies Signer;
  const seen: Signing[] = [];
  const run = (store = memoryStore(), input: Partial<BridgeInput> = {}) => bridge(api.client, signer, "move-1", { terms, client_bridge_id: "b-1", amount_in: terms.amount_in, ...input },
    { store, beforeSigning: signing => { seen.push(signing); } });
  return { ...api, server, signer, sent, seen, run, allow: (value: bigint) => { server.funds.allowance = value; }, wallet: (value: typeof wallet) => { wallet = value; },
    loseSignatures: (count: number) => { loseSignatures = count; }, loseFence: () => { loseFence = true; } };
}

test("a HyperCore bridge signs the order's nonce mapping and send, each rebuilt, once", async () => {
  const s = scenario(hypercore), store = memoryStore();
  const done = await s.run(store);
  expect(done.state).toBe("submitting");
  expect(s.signer.kinds).toEqual(["NonceMapping", "HyperliquidTransaction:SendAsset"]);
  expect(s.seen.map(signing => signing.kind === "bridge" && `${signing.venue} ${signing.step}`)).toEqual(["hyperliquid sign"]);
  expect(Object.keys(required(s.bodies["POST /v1/bridges/bridge-1/signatures"]?.[0]))).toEqual(["authorization", "send_asset"]);
  await s.run(store);
  await s.run();
  expect(s.signer.signed).toBe(2);
  expect(s.calls.filter(call => call.endsWith("/signatures"))).toHaveLength(1);
});

test("stored HyperCore signatures are submitted again, never signed again", async () => {
  const s = scenario(hypercore), store = memoryStore();
  s.loseSignatures(3);
  await expect(s.run(store)).rejects.toMatchObject({ name: "MovePending", reason: "bridge" });
  expect((await s.run(store)).state).toBe("submitting");
  expect(s.signer.signed).toBe(2);
  const bodies = required(s.bodies["POST /v1/bridges/bridge-1/signatures"]);
  expect(bodies.every(body => JSON.stringify(body) === JSON.stringify(bodies[0]))).toBe(true);
});

test("a send declined after the mapping asks only for the send again", async () => {
  const s = scenario(hypercore), store = memoryStore(), sign = s.signer.signTypedData;
  let declineSend = true;
  s.signer.signTypedData = async request => {
    if (declineSend && request.primaryType.endsWith("SendAsset")) { declineSend = false; throw new Error("User rejected the request"); }
    return sign(request);
  };
  await expect(s.run(store)).rejects.toThrow(/rejected/);
  expect((await s.run(store)).state).toBe("submitting");
  expect(s.signer.kinds).toEqual(["NonceMapping", "HyperliquidTransaction:SendAsset"]);
  expect(s.seen.map(signing => signing.kind === "bridge" && signing.mapped)).toEqual([undefined, true]);
});

test("a unified account's bridge sends from spot, to the same depository", async () => {
  const s = scenario(hypercore, b => { b.source_dex = "spot"; });
  expect((await s.run()).state).toBe("submitting");
  expect(s.signer.messages[1]).toMatchObject({ destination: RELAY.hyperliquidDepository, sourceDex: "spot", destinationDex: "" });
});

/** The order's one payout, edited in place. */
const payout = (b: Bridge) => record(array(record(b.order.data.output).payments)[0]);
test.each<[string, (b: Bridge) => void, RegExp]>([
  ["recipient", b => { payout(b).recipient = `0x${"33".repeat(20)}`; b.order.id = relayOrderId(b.order.data); }, /recipient/],
  ["order id", b => { b.order.id = `0x${"44".repeat(32)}`; }, /order id/],
  ["nonce", b => { b.nonce = String(Date.now() + 86_400_000); }, /nonce/],
  ["sourceDex", b => { Object.assign(b, { source_dex: "xyz" }); }, /sourceDex/],
  ["amount", b => { b.amount_in = "1"; }, /terms changed/],
  ["floor", b => { payout(b).minimumAmount = "1"; b.order.id = relayOrderId(b.order.data); }, /minimumAmount/],
])("a tampered %s signs nothing", async (_, tamper, error) => {
  const s = scenario(hypercore, tamper);
  await expect(s.run()).rejects.toThrow(error);
  expect(s.signer.signed).toBe(0);
  expect(s.calls.some(call => call.endsWith("/signatures"))).toBe(false);
});

test("a Polymarket account is credited at least its 5 pUSD minimum, the order's calls rebuilt with it", async () => {
  const small: MoveRequest = { ...hypercore, client_move_id: "move-c", to: { venue: "polymarket" }, amount_in: "4500000", min_out: "4500000" };
  const s = scenario(small);
  expect((await s.run()).state).toBe("submitting");
  const order = required(s.server.bridges[0]);
  expect([order.min_out, order.account_credit]).toEqual(["4500000", "5000000"]);
  expect<string[]>(array(order.order.data.output && record(order.order.data.output).calls).map(String)).toEqual(destinationCalls("polymarket", payer, 5_000_000n));
});

test("a stuck bridge still counts against the move's amount", async () => {
  const s = scenario(hypercore), store = memoryStore();
  await s.run(store);
  required(s.server.bridges[0]).state = "stuck";
  expect((await s.run(store)).state).toBe("stuck");
  await expect(s.run(store, { client_bridge_id: "b-2", amount_in: "1" })).rejects.toThrow("exceed");
});

test("a bridge beyond the move's amount is refused before it is quoted", async () => {
  const s = scenario(hypercore), store = memoryStore();
  await s.run(store, { amount_in: "60000000" });
  await expect(s.run(store, { client_bridge_id: "b-2", amount_in: "40000001" })).rejects.toThrow("exceed");
  await expect(s.run(store, { client_bridge_id: "b-3", amount_in: "1", from_wallet: { chain_id: 999, token: required(CHAINS.hyperliquid).token } })).rejects.toThrow("exceed");
  expect(s.server.bridges).toHaveLength(1);
});

test("a wallet bridge approves only when short, fences, then sends and reports its deposit", async () => {
  const s = scenario(fromWallet), store = memoryStore();
  const done = await s.run(store);
  const order = required(s.server.bridges[0]).order;
  const built = bridgeTransactions(order.id, arbitrum, payer, 100_000_000n);
  expect(s.sent.map(tx => tx.data)).toEqual([built.approve.data, built.deposit.data]);
  expect(s.bodies["POST /v1/bridges/bridge-1/transactions"]).toEqual([{}, { tx_hash: hash }]);
  expect(done.origin_txs).toEqual([hash]);
  expect(s.seen.map(signing => signing.kind === "bridge" && `${signing.venue} ${signing.step}`)).toEqual(["gmx approve", "gmx deposit"]);
  await s.run(store);
  expect(s.sent).toHaveLength(2);

  const allowed = scenario(fromWallet);
  allowed.allow(100_000_000n);
  await allowed.run();
  expect(allowed.sent.map(tx => tx.to)).toEqual([RELAY.depository]);
});

test("a funding read naming another spender or token sends nothing", async () => {
  const s = scenario(fromWallet);
  s.server.funds.spender = `0x${"44".repeat(20)}`;
  await expect(s.run()).rejects.toThrow("another target");
  expect(s.sent).toHaveLength(0);
});

test("funds not yet in the wallet wait, without sending a deposit that would revert", async () => {
  const s = scenario(fromWallet), store = memoryStore();
  s.server.funds.balance = 99_999_999n;
  await expect(s.run(store)).rejects.toMatchObject({ name: "MovePending", reason: "withdrawal" });
  expect([s.sent.length, s.calls.some(call => call.endsWith("/transactions"))]).toEqual([0, false]);
  s.server.funds.balance = 100_000_000n;
  expect((await s.run(store)).origin_txs).toEqual([hash]);
});

test("a passing failure to read the origin chain waits, before any approval or fence", async () => {
  const s = scenario(fromWallet), store = memoryStore();
  s.server.funds.unavailable = true;
  await expect(s.run(store)).rejects.toMatchObject({ name: "MovePending", reason: "bridge", cause: { reason: "chain_unavailable" } });
  expect([s.sent.length, s.calls.some(call => call.endsWith("/transactions"))]).toEqual([0, false]);
  s.server.funds.unavailable = false;
  expect((await s.run(store)).origin_txs).toEqual([hash]);
});

test("an unreadable origin chain approves exactly amount_in, and an approval journalled as mined is not sent again", async () => {
  const s = scenario(fromWallet), store = memoryStore();
  s.server.funds.unreadable = true;
  let refuseDeposit = true;
  const before = (signing: Signing) => { if (signing.kind === "bridge" && signing.step === "deposit" && refuseDeposit) throw new Error("not yet"); };
  await expect(bridge(s.client, s.signer, "move-1", { terms: fromWallet, client_bridge_id: "b-1", amount_in: fromWallet.amount_in }, { store, beforeSigning: before })).rejects.toThrow("not yet");
  refuseDeposit = false;
  await bridge(s.client, s.signer, "move-1", { terms: fromWallet, client_bridge_id: "b-1", amount_in: fromWallet.amount_in }, { store, beforeSigning: before });
  expect<string[]>(s.sent.map(tx => tx.to)).toEqual([required(CHAINS.gmx).token, RELAY.depository]);
  expect(s.sent[0]?.data).toBe(bridgeTransactions(required(s.server.bridges[0]).order.id, arbitrum, payer, 100_000_000n).approve.data);
});

test.each(["fence", "hash"])("a lost %s never sends the deposit again, from this store or another", async lost => {
  const s = scenario(fromWallet), store = memoryStore();
  s.allow(100_000_000n);
  if (lost === "fence") s.loseFence(); else s.wallet("lose");
  await expect(s.run(store)).rejects.toMatchObject({ name: "MovePending", reason: "bridge", cause: { message: `lost ${lost}` } });
  s.wallet("ok");
  await s.run(store);
  await s.run();
  expect(s.sent).toHaveLength(lost === "fence" ? 0 : 1);
  expect(required(s.server.bridges[0]).state).toBe("submitting");
});

test("two stores racing for one deposit: only the store holding the fence sends", async () => {
  const s = scenario(fromWallet);
  s.allow(100_000_000n);
  let arrived = 0, release = () => {};
  const both = new Promise<void>(resolve => { release = resolve; });
  const before = async (signing: Signing) => {
    if (signing.kind !== "bridge" || signing.step !== "deposit") return;
    if (++arrived === 2) release();
    await both;
  };
  const results = await Promise.allSettled([memoryStore(), memoryStore()].map(store =>
    bridge(s.client, s.signer, "move-1", { terms: fromWallet, client_bridge_id: "b-1", amount_in: fromWallet.amount_in }, { store, beforeSigning: before })));
  expect(s.sent.filter(tx => tx.to === RELAY.depository)).toHaveLength(1);
  expect(results.map(result => result.status).sort()).toEqual(["fulfilled", "rejected"]);
  expect(results.find(result => result.status === "rejected")).toMatchObject({ reason: { name: "MovePending", reason: "bridge" } });
});

test("a wallet refusal before broadcast reports the deposit unsent and frees the budget", async () => {
  const s = scenario(fromWallet), store = memoryStore();
  s.allow(100_000_000n);
  s.wallet("refuse");
  await expect(s.run(store)).rejects.toMatchObject({ code: 4001 });
  expect(s.bodies["POST /v1/bridges/bridge-1/transactions"]).toEqual([{}, { unsent: true }]);
  expect((await s.run(store)).state).toBe("failed");
  s.wallet("ok");
  expect((await s.run(store, { client_bridge_id: "b-2" })).origin_txs).toEqual([hash]);
});

test("waitForBridge reads until the bridge is final", async () => {
  const states = ["pending", "pending", "completed"];
  const { client } = mockApi({ "GET /v1/bridges/b": () => ({ id: "b", state: states.shift() }) });
  expect((await waitForBridge(client, "b", { pollMs: 1 })).state).toBe("completed");
});
