import { expect, test } from "bun:test";
import { address, asterSend, asterWithdrawal, decimalText, hyperliquidSendAsset, polymarketSend, polymarketWithdrawal, readVenueTransfer } from "./index.ts";

// The server's typed-data vectors' accounts: the builders sign what the server prepares.
const owner = "0x84026D3BefF123AAb7DFF957574D1362d6F880A5" as const, maker = "0x669ED91296e0098eb827D85eAE6F2A60c5f14f8d" as const;
/** A contract wallet, such as a Safe: a venue's own transfer pays any address its owner names. */
const safe = "0x9eaF8740074Be3D09b38d4698f7B54b288F50150" as const;
const USDT = 10n ** 18n;

test("each builder signs exactly what the server prepares for the same terms", () => {
  expect(hyperliquidSendAsset({ amount: 12_500_000n, nonce: 1_790_000_000_000, sourceDex: "" }).message).toEqual({
    hyperliquidChain: "Mainnet", destination: "0x2000000000000000000000000000000000000000", sourceDex: "", destinationDex: "spot",
    token: "USDC:0x6d1e7cde53ba9467b783cb7c530ce054", amount: "12.5", fromSubAccount: "", nonce: 1_790_000_000_000,
  });
  expect(hyperliquidSendAsset({ amount: 5_250_000n, nonce: 1_790_000_000_123, sourceDex: "spot", recipient: maker }).message).toMatchObject({ destination: maker.toLowerCase(), destinationDex: "", amount: "5.25" });
  expect(polymarketWithdrawal({ account: owner, recipient: owner, amount: 10_000_000n, salt: 77, ts: 1_790_000_000 }).message).toEqual({
    account: owner, token: "0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB", amount: "10000000", fee: "0", to: owner, salt: 77, ts: 1_790_000_000,
  });
  expect(polymarketSend({ account: owner.toLowerCase(), recipient: maker.toLowerCase(), amount: 250_500_000n, salt: 345_678_901, ts: 1_790_000_000_000 }).message)
    .toEqual({ data: "0x738366a78fb34a63b0a56538acdf2bc51a8526694da928c555b08aaa6536cc70", salt: 345_678_901, ts: 1_790_000_000_000 });
  expect(asterSend({ account: owner.toLowerCase(), recipient: maker, amount: 1_000_001_000_000_000_000n, id: "0198f0a21c3d7e4f8a9b0c1d2e3f4a5b", nonce: "1790000055000000" }).message.msg)
    .toBe(`asset=USDT&amount=1.000001&toAddress=${maker}&clientTranId=0198f0a21c3d7e4f8a9b0c1d2e3f4a5b&nonce=1790000055000000&user=${owner}`);
});

test("a built transfer reads back as its terms, whoever receives it", () => {
  const read = readVenueTransfer;
  expect(read(hyperliquidSendAsset({ amount: 12_500_000n, nonce: 1_790_000_000_000, sourceDex: "xyz" }), "hyperliquid"))
    .toEqual({ venue: "hyperliquid", kind: "withdrawal", chainId: 999, amount: 12_500_000n, cost: 12_500_000n, sourceDex: "xyz", signedAt: 1_790_000_000 });
  expect(read(hyperliquidSendAsset({ amount: 1n, nonce: 1_790_000_000_000, sourceDex: "", recipient: safe }), "hyperliquid"))
    .toEqual({ venue: "hyperliquid", kind: "send", recipient: address(safe.toLowerCase()), amount: 1n, cost: 1n, sourceDex: "", signedAt: 1_790_000_000 });
  expect(read(polymarketWithdrawal({ account: owner, recipient: safe, amount: 3n, salt: 1, ts: 1_790_000_000 }), "polymarket"))
    .toMatchObject({ kind: "withdrawal", account: owner, recipient: safe, chainId: 137, amount: 3n, signedAt: 1_790_000_000 });
  expect(read(polymarketSend({ account: owner, recipient: safe, amount: 3n, salt: 1, ts: 1_790_000_000_000 }), "polymarket"))
    .toMatchObject({ kind: "send", account: owner, recipient: safe, amount: 3n, signedAt: 1_790_000_000 });
  expect(read(asterWithdrawal({ account: owner, chainId: 42161, amount: 10n * USDT, fee: USDT / 2n, nonce: "1790000000000000" }), "aster"))
    .toEqual({ venue: "aster", kind: "withdrawal", account: address(owner.toLowerCase()), recipient: address(owner.toLowerCase()), chainId: 42161, amount: 10n * USDT, cost: 21n * USDT / 2n, signedAt: 1_790_000_000 });
  expect(read(asterSend({ account: owner, recipient: safe, amount: USDT, id: "s1", nonce: "1790000000000000" }), "aster"))
    .toMatchObject({ kind: "send", account: owner, recipient: safe, amount: USDT, id: "s1", signedAt: 1_790_000_000 });
});

test("a venue transfer reads nothing its venue would not move as asked", () => {
  const send = hyperliquidSendAsset({ amount: 1_000_000n, nonce: 1_790_000_000_000, sourceDex: "", recipient: maker });
  const patched = (patch: Record<string, unknown>) => ({ ...send, message: { ...send.message, ...patch } });
  for (const [patch, field] of [
    [{ fromSubAccount: maker.toLowerCase() }, "fromSubAccount"],
    [{ hyperliquidChain: "Testnet" }, "hyperliquidChain"],
    [{ token: "HYPE:0x0d01dc56dcaaca66ad901c959b4011ec" }, "token"],
    [{ destination: "0x2000000000000000000000000000000000000001" }, "destination"],
    [{ destination: maker }, "destination"],
    [{ destinationDex: "xyz" }, "destinationDex"],
    [{ sourceDex: "flx" }, "sourceDex"],
    [{ amount: "0" }, "amount"],
  ] as const) expect(() => readVenueTransfer(patched(patch), "hyperliquid")).toThrow(field);
  // The bridge only into the sender's own HyperEVM spot.
  expect(() => readVenueTransfer(patched({ destination: "0x2000000000000000000000000000000000000000" }), "hyperliquid")).toThrow("destination");
  expect(() => readVenueTransfer({ ...send, domain: { ...send.domain, chainId: 42161 } }, "hyperliquid")).toThrow("domain");
  expect(() => readVenueTransfer(send, "polymarket")).toThrow();
  const aster = asterWithdrawal({ account: owner, chainId: 56, amount: USDT, fee: 2n * USDT, nonce: "1790000000000000" });
  expect(() => readVenueTransfer({ ...aster, message: { ...aster.message, fee: "2.000001", amount: "3.000001" } }, "aster")).toThrow("fee");
  expect(() => readVenueTransfer({ ...aster, message: { ...aster.message, "destination Chain": "Polygon" } }, "aster")).toThrow("destination Chain");
  const withdrawal = polymarketWithdrawal({ account: owner, recipient: safe, amount: 3n, salt: 1, ts: 1_790_000_000 });
  expect(() => readVenueTransfer({ ...withdrawal, message: { ...withdrawal.message, fee: "1" } }, "polymarket")).toThrow("fee");
  const asterSent = asterSend({ account: owner, recipient: safe, amount: USDT, id: "s1", nonce: "1790000000000000" });
  for (const id of ["", "s-1"]) {
    const msg = String(asterSent.message.msg).replace("clientTranId=s1", `clientTranId=${id}`);
    expect(() => readVenueTransfer({ ...asterSent, message: { msg } }, "aster")).toThrow("clientTranId");
  }
  // An `op` of other keys or values than a transfer's four strings.
  const op = () => polymarketSend({ account: owner, recipient: safe, amount: 3n, salt: 1, ts: 1_790_000_000_000 });
  const renamed = op(), numeric = op(), extra = op();
  Reflect.deleteProperty(renamed.op.args, "to");
  Object.assign(renamed.op.args, { recipient: safe });
  Object.assign(numeric.op.args, { to: 1 });
  Object.assign(extra.op, { memo: "" });
  for (const typed of [renamed, numeric, extra]) expect(() => readVenueTransfer(typed, "polymarket")).toThrow("differs from your instructions: op");
});

test("builders refuse what their venue cannot carry exactly", () => {
  expect(decimalText(5_250_000n, 6)).toBe("5.25");
  expect(decimalText(10n ** 18n, 18)).toBe("1");
  expect(() => decimalText(1n, 18)).toThrow("Invalid decimal amount");
  expect(() => hyperliquidSendAsset({ amount: 1n, nonce: 1, sourceDex: "", recipient: "0x2000000000000000000000000000000000000000" })).toThrow("recipient");
  expect(() => hyperliquidSendAsset({ amount: 1n, nonce: 1, sourceDex: "flx" })).toThrow("sourceDex");
  expect(() => asterWithdrawal({ account: owner, chainId: 137, amount: USDT, fee: 0n, nonce: "1790000000000000" })).toThrow("destination Chain");
  expect(() => asterWithdrawal({ account: owner, chainId: 56, amount: USDT, fee: 3n * USDT, nonce: "1790000000000000" })).toThrow();
  expect(() => asterSend({ account: owner, recipient: maker, amount: USDT, id: "s1", nonce: "1790000000" })).toThrow("nonce");
});
