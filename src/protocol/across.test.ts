import { expect, test } from "bun:test";
import { ACROSS_ACCOUNTS, ACROSS_DELIVERY, ACROSS_POOLS, ACROSS_PUSD, acrossDepositData, acrossMessage, acrossQuotedNow, checkAcrossDeposit, type AcrossDeposit } from "./across.ts";
import { CCTP } from "./cctp.ts";
import { CHAINS } from "./protocol.ts";
import { bridgeExpectation, type BridgeExpectation } from "./relay.ts";
import { hex, required } from "./validation.ts";
import vectors from "./across-vectors.json";

const pool = (chainId: number) => required(ACROSS_POOLS.find(p => p.chainId === chainId));
const wallet = (chainId: number) => ({ venue: "wallet", chain_id: chainId, token: pool(chainId).token });
const words = (data: string) => required(data.slice(2).match(/.{64}/g));
const wordAddress = (word: string) => `0x${word.slice(24)}`, number = (word: string | undefined) => Number(BigInt(`0x${required(word)}`));

/** A recorded deposit's terms, read from its `FundsDeposited` log, and the exclusivity parameter its call passed. */
function terms(originChainId: number, log: { topics: string[]; data: string }, exclusivityParameter: number): AcrossDeposit {
  const w = words(log.data), length = number(w[10]);
  return { originChainId, destinationChainId: Number(BigInt(required(log.topics[1]))), depositor: wordAddress(required(log.topics[3]).slice(2)),
    recipient: wordAddress(required(w[7])), outputToken: wordAddress(required(w[1])), inputAmount: BigInt(`0x${w[2]}`), outputAmount: BigInt(`0x${w[3]}`), exclusiveRelayer: wordAddress(required(w[8])),
    quoteTimestamp: number(w[4]), fillDeadline: number(w[5]), exclusivityParameter,
    message: hex(`0x${w.slice(11).join("").slice(0, 2 * length)}`) };
}

test("each recorded deposit is rebuilt byte for byte", () => {
  for (const [name, { tx, log, block_time }] of Object.entries(vectors.deposits)) {
    const deposit = terms(tx.chain_id, log, number(words(`0x${tx.input.slice(10)}`)[10])), data = acrossDepositData(deposit);
    expect([tx.to, deposit.message], name).toEqual([pool(tx.chain_id).spokePool, "0x"]);
    // Across's own interface appends its tag past the call; LaMarge sends the call alone.
    expect(tx.input.slice(0, data.length), name).toBe(data);
    expect(tx.input.slice(data.length), name).toMatch(/^([0-9a-f]*c0de)?$/);
    const exclusivity = number(words(log.data)[6]), parameter = deposit.exclusivityParameter;
    expect(exclusivity, name).toBe(parameter === 0 ? 0 : parameter <= 31_536_000 ? block_time + parameter : parameter);
  }
});

test("each venue account's message is the one its chain ran", () => {
  for (const [venue, { origin_chain_id, recipient, least, log, calldata, exclusivity_parameter }] of Object.entries(vectors.accounts)) {
    const deposit = terms(origin_chain_id, log, exclusivity_parameter), { chainId, paid } = required(ACROSS_ACCOUNTS[venue]);
    expect([deposit.recipient, deposit.destinationChainId, deposit.outputToken], venue).toEqual([ACROSS_DELIVERY.handler, chainId, paid]);
    expect(acrossMessage(venue, recipient, BigInt(least)), venue).toBe(deposit.message);
    expect(acrossDepositData(deposit), venue).toBe(hex(calldata));
  }
  expect(Object.keys(vectors.accounts)).toEqual(Object.keys(ACROSS_ACCOUNTS));
  expect(() => acrossMessage("hyperliquid", payer, 1n)).toThrow("destination");
  expect(() => acrossMessage("gmx", payer, 0n)).toThrow("credit");
});

test("each deposit of pUSD is the swap and deposit its chain ran", () => {
  for (const [name, { recipient, pusd_amount, minimum, least, log, calldata, exclusivity_parameter }] of Object.entries(vectors.swaps)) {
    const deposit = terms(137, log, exclusivity_parameter);
    // The pool gave a little more than the least signed, all of it deposited.
    expect(deposit.inputAmount, name).toBeGreaterThan(BigInt(minimum));
    expect(acrossDepositData({ ...deposit, inputAmount: BigInt(minimum), pusd: BigInt(pusd_amount) }), name).toBe(hex(calldata));
    expect(deposit.message, name).toBe(least === null ? "0x" : acrossMessage(name, recipient, BigInt(least)));
  }
  expect(Object.keys(vectors.swaps)).toEqual(["wallet", "aster", "gmx"]);
});

const payer = "0x6cd1b8cfcd2ca2bcdb46a2d96bd22b92e16ba427", stranger = "0x000000000000000000000000000000000000dEaD", nobody = `0x${"0".repeat(40)}`;
const pusd = { venue: "wallet", chain_id: 137, token: required(CHAINS.polymarket).token };
const expectation = (overrides: Partial<BridgeExpectation> = {}): BridgeExpectation =>
  ({ from: wallet(42161), to: wallet(137), payer, recipient: payer, amountIn: 100_000_000n, minOut: 99_000_000n, ...overrides });
const deposit: AcrossDeposit = { originChainId: 42161, destinationChainId: 137, depositor: payer, recipient: payer, outputToken: pool(137).token, inputAmount: 100_000_000n, outputAmount: 99_989_000n,
  exclusiveRelayer: "0x394311a6aaa0d8e3411d8b62de4578d41322d1bd", quoteTimestamp: 1_797_291_503, fillDeadline: 1_797_298_703, exclusivityParameter: 3, message: "0x" };

/** The bridge's `order.data` for `d`, as the server writes it; `recipient` is the account's owner where `d` pays the handler. */
function order(d: AcrossDeposit, recipient = d.recipient) {
  const source = pool(d.originChainId), destination = pool(d.destinationChainId);
  const spent = d.pusd === undefined ? { token: source.token, by: source.spokePool, amount: d.inputAmount } : { token: pusd.token, by: ACROSS_PUSD.periphery, amount: d.pusd };
  return { origin_chain_id: d.originChainId, destination_chain_id: d.destinationChainId, spoke_pool: source.spokePool, destination_spoke_pool: destination.spokePool,
    depositor: d.depositor, recipient, input_token: source.token, output_token: d.outputToken, input_amount: d.inputAmount.toString(),
    output_amount: d.outputAmount.toString(), exclusive_relayer: d.exclusiveRelayer, quote_timestamp: d.quoteTimestamp, fill_deadline: d.fillDeadline,
    exclusivity_parameter: d.exclusivityParameter, message: d.message, transactions: [
      { chain_id: d.originChainId, to: spent.token, data: `0x095ea7b3${spent.by.slice(2).padStart(64, "0")}${spent.amount.toString(16).padStart(64, "0")}` },
      { chain_id: d.originChainId, to: spent.by, data: acrossDepositData(d) }] };
}

test("a deposit is accepted only as the caller's terms and the pins rebuild it", () => {
  const data = order(deposit), checked = checkAcrossDeposit(data, expectation());
  expect([checked.chainId, checked.spender, checked.token, String(checked.deposit.data)]).toEqual([42161, pool(42161).spokePool, pool(42161).token, acrossDepositData(deposit)]);
  const refused = (changes: Record<string, unknown>, expect_: Partial<BridgeExpectation> = {}) => () => checkAcrossDeposit({ ...data, ...changes }, expectation(expect_));
  expect(refused({ destination_chain_id: 999 })).toThrow("chain");
  expect(refused({ spoke_pool: pool(137).spokePool })).toThrow("spoke pool");
  expect(refused({ destination_spoke_pool: stranger })).toThrow("spoke pool");
  expect(refused({ output_token: pool(42161).token })).toThrow("token");
  expect(refused({ input_amount: "100000001" })).toThrow("input amount");
  expect(refused({}, { minOut: 99_989_001n })).toThrow("output amount");
  expect(refused({ output_amount: "0" }, { minOut: 0n })).toThrow("output amount");
  expect(refused({ depositor: stranger })).toThrow("depositor");
  expect(refused({}, { recipient: stranger })).toThrow("recipient");
  // A wallet runs nothing when paid.
  expect(refused({ message: "0x01" })).toThrow("message");
  expect(refused({ message: undefined })).toThrow("message");
  expect(refused({ exclusivity_parameter: 601 })).toThrow("exclusivity");
  expect(refused({ exclusivity_parameter: deposit.quoteTimestamp + 601 })).toThrow("exclusivity");
  expect(refused({ exclusive_relayer: nobody })).toThrow("exclusivity");
  expect(refused({ fill_deadline: deposit.quoteTimestamp + 14_401 })).toThrow("fill deadline");
  expect(refused({ fill_deadline: deposit.quoteTimestamp + 1_799 })).toThrow("fill deadline");
  // The transactions sent are the ones rebuilt: another spender, allowance or deposit is refused.
  const approve = required(data.transactions[0]), sent = required(data.transactions[1]);
  expect(refused({ transactions: [{ ...approve, to: pool(137).token }, sent] })).toThrow("approve");
  expect(refused({ transactions: [{ ...approve, data: `${approve.data.slice(0, 74)}${"f".repeat(64)}` }, sent] })).toThrow("approve");
  for (const change of [{ outputAmount: 1n }, { recipient: stranger }, { message: "0x01" }] as const) {
    expect(refused({ transactions: [approve, { ...sent, data: acrossDepositData({ ...deposit, ...change }) }] })).toThrow("deposit");
  }
  expect(refused({ transactions: [approve, { ...sent, data: `${sent.data}c0de` }] })).toThrow("deposit");
  // An exclusivity given as a time, or none.
  expect(() => checkAcrossDeposit(order({ ...deposit, exclusivityParameter: deposit.quoteTimestamp + 134 }), expectation())).not.toThrow();
  expect(() => checkAcrossDeposit(order({ ...deposit, exclusivityParameter: 0, exclusiveRelayer: nobody }), expectation())).not.toThrow();
});

test("a deposit may be signed only near its quote's time", () => {
  const now = deposit.quoteTimestamp, signable = (quoted: number) => acrossQuotedNow({ quote_timestamp: quoted }, now);
  expect([now - 900, now, now + 300].map(signable)).toEqual([true, true, true]);
  // A zero is an offset from the block to the periphery: never old there.
  expect([now - 901, now + 301, 0].map(signable)).toEqual([false, false, false]);
});

test("a deposit pays only a wallet on another pinned chain, never one that would keep it", () => {
  // BSC's USDC counts 18 decimals: the floor is in them.
  const toBsc = { ...deposit, destinationChainId: 56, outputToken: pool(56).token, outputAmount: 99_989_000_000_000_000_000n }, bsc = { to: wallet(56), minOut: 99_000_000_000_000_000_000n };
  expect(checkAcrossDeposit(order(toBsc), expectation(bsc)).id).toMatch(/^0x[0-9a-f]{64}$/);
  for (const recipient of [pool(999).spokePool, pool(56).spokePool, pool(999).token, CCTP.coreDepositWallet, `0x2${"0".repeat(39)}`, nobody]) {
    expect(() => checkAcrossDeposit(order({ ...deposit, destinationChainId: 999, outputToken: pool(999).token, recipient }), expectation({ to: wallet(999), recipient })), recipient).toThrow("recipient");
  }
  // On Base and Ethereum, only the payer's own wallet.
  for (const chainId of [1, 8453]) {
    const own = { ...deposit, destinationChainId: chainId, outputToken: pool(chainId).token };
    expect(() => checkAcrossDeposit(order(own), expectation({ to: wallet(chainId) }))).not.toThrow();
    expect(() => checkAcrossDeposit(order({ ...own, recipient: stranger }), expectation({ to: wallet(chainId), recipient: stranger }))).toThrow("own wallet");
  }
  expect(() => checkAcrossDeposit(order(deposit), expectation({ from: { venue: "polymarket" } }))).toThrow("origin");
  expect(() => checkAcrossDeposit(order(deposit), expectation({ to: { venue: "hyperliquid" } }))).toThrow("destination");
  expect(() => checkAcrossDeposit(order(deposit), expectation({ to: { ...wallet(137), token: pool(42161).token } }))).toThrow("destination");
  expect(() => checkAcrossDeposit(order(deposit), expectation({ to: wallet(42161) }))).toThrow("destination chain");
});

test("a deposit into a venue account is accepted only with the message crediting it, at least its floor", () => {
  const E18 = 10n ** 18n, amountIn = 100_000_000n;
  // Aster's floor is in USDT, which PancakeSwap's price alone ties to the output; the others' is the output's.
  for (const [venue, minOut, outputAmount, origin] of [["aster", 99n * E18, 98n * E18, 42161], ["polymarket", 99_000_000n, 99_989_000n, 42161], ["gmx", 99_000_000n, 99_989_000n, 137]] as const) {
    const { chainId, paid } = required(ACROSS_ACCOUNTS[venue]);
    const terms = { from: wallet(origin), to: { venue }, amount_in: amountIn.toString(), min_out: minOut.toString(), payer, recipient: stranger };
    const expect_ = bridgeExpectation(terms, amountIn);
    const credited: AcrossDeposit = { ...deposit, originChainId: origin, destinationChainId: chainId, outputToken: paid, outputAmount, recipient: ACROSS_DELIVERY.handler,
      message: acrossMessage(venue, stranger, minOut) };
    const data = order(credited, stranger), check = (changes: Record<string, unknown>, wanted = expect_) => () => checkAcrossDeposit({ ...data, ...changes }, wanted);
    expect(String(check({})().deposit.data), venue).toBe(acrossDepositData(credited));
    // Another account, a lower credit, no message, or a payment to anyone but the handler.
    for (const message of [acrossMessage(venue, payer, minOut), ...venue === "gmx" ? [] : [acrossMessage(venue, stranger, minOut - 1n)], "0x"]) {
      expect(check({ message }), venue).toThrow("message");
      const sent = { ...required(data.transactions[1]), data: acrossDepositData({ ...credited, message: hex(message) }) };
      expect(check({ transactions: [data.transactions[0], sent] }), venue).toThrow("deposit");
    }
    expect(check({ transactions: [data.transactions[0], { ...required(data.transactions[1]), data: acrossDepositData({ ...credited, recipient: stranger }) }] }), venue).toThrow("deposit");
    expect(check({ recipient: ACROSS_DELIVERY.handler }), venue).toThrow("recipient");
    expect(check({ output_token: required(ACROSS_ACCOUNTS[venue === "gmx" ? "aster" : "gmx"]).paid }), venue).toThrow("token");
    expect(check({ output_amount: venue === "aster" ? "0" : "98999999" }), venue).toThrow("output amount");
    expect(check({}, { ...expect_, credit: minOut - 1n }), venue).toThrow("account credit");
    // Within the account's own chain no relayer carries anything.
    expect(check({}, { ...expect_, from: wallet(chainId) }), venue).toThrow("destination chain");
  }
  // Polymarket takes no deposit under 5 pUSD: a smaller part's credit is that.
  const small = bridgeExpectation({ from: wallet(42161), to: { venue: "polymarket" }, amount_in: "4000000", min_out: "3900000", payer, recipient: payer }, 4_000_000n);
  expect(small.credit).toBe(5_000_000n);
});

test("pUSD leaves only through the pinned periphery and converter, for at least 99.95 % as much USDC", () => {
  const swap: AcrossDeposit = { ...deposit, originChainId: 137, destinationChainId: 42161, outputToken: pool(42161).token, inputAmount: 99_994_901n, outputAmount: 99_984_000n, pusd: 100_000_000n };
  const wanted = expectation({ from: pusd, to: wallet(42161) }), data = order(swap);
  const checked = checkAcrossDeposit(data, wanted);
  expect([checked.chainId, checked.spender, checked.token, checked.deposit]).toEqual([137, ACROSS_PUSD.periphery, pusd.token, { to: ACROSS_PUSD.periphery, data: acrossDepositData(swap) }]);
  // What a refund gives is the USDC deposited, so the swap's floor is the payer's too.
  expect(() => checkAcrossDeposit(order({ ...swap, inputAmount: 99_950_000n }), wanted)).not.toThrow();
  expect(() => checkAcrossDeposit(order({ ...swap, inputAmount: 99_949_999n }), wanted)).toThrow("input amount");
  expect(() => checkAcrossDeposit(data, { ...wanted, minOut: 99_984_001n })).toThrow("output amount");
  // More pUSD than the part, native USDC instead, or another contract anywhere in the call.
  const [approve, call] = data.transactions, refused = (transactions: unknown[]) => () => checkAcrossDeposit({ ...data, transactions }, wanted);
  expect(() => checkAcrossDeposit(order({ ...swap, pusd: 100_000_001n }), wanted)).toThrow("approve");
  expect(refused([approve, { ...call, data: acrossDepositData({ ...swap, pusd: 100_000_001n }) }])).toThrow("deposit");
  expect(refused(order({ ...swap, inputAmount: 100_000_000n, pusd: undefined }).transactions)).toThrow("approve");
  expect(refused([{ ...approve, data: order({ ...swap, pusd: undefined }).transactions[0]?.data }, call])).toThrow("approve");
  expect(refused([approve, { ...call, to: pool(137).spokePool }])).toThrow("deposit");
  for (const pinned of [ACROSS_PUSD.swapProxy, ACROSS_PUSD.converter, pool(137).spokePool, payer]) {
    expect(refused([approve, { ...call, data: required(call).data.replaceAll(pinned.slice(2), stranger.slice(2).toLowerCase()) }]), pinned).toThrow("deposit");
  }
  // Within Polygon no relayer carries anything.
  expect(() => checkAcrossDeposit(data, expectation({ from: pusd, to: wallet(137) }))).toThrow("destination chain");
  expect(() => checkAcrossDeposit(data, expectation({ from: { ...pusd, chain_id: 42161 }, to: wallet(137) }))).toThrow("origin");
  // Into a venue account, with the message crediting it.
  const terms = { from: pusd, to: { venue: "gmx" }, amount_in: "100000000", min_out: "99000000", payer, recipient: stranger };
  const credited = { ...swap, recipient: ACROSS_DELIVERY.handler, message: acrossMessage("gmx", stranger, 99_000_000n) };
  expect(() => checkAcrossDeposit(order(credited, stranger), bridgeExpectation(terms, 100_000_000n))).not.toThrow();
});
