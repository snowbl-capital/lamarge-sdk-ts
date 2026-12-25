import { expect, test } from "bun:test";
import { CCTP, CCTP_DOMAINS, cctpBurnData, cctpHookData, checkCctpBurn, type CctpBurn } from "./cctp.ts";
import { CHAINS } from "./protocol.ts";
import type { BridgeExpectation } from "./relay.ts";
import { required } from "./validation.ts";
import vectors from "./cctp-vectors.json";

type Recorded = (typeof vectors.burns)[keyof typeof vectors.burns];

/** A recorded burn's terms, read from Circle's message for it. */
function terms(recorded: Recorded): CctpBurn {
  const message = required(recorded.messages.messages[0]), decoded = message.decodedMessage, body = decoded.decodedMessageBody;
  const hook = body.hookData.slice(2), hypercore = hook.length > 64;
  return { sourceDomain: Number(decoded.sourceDomain), destinationDomain: Number(decoded.destinationDomain), amount: BigInt(body.amount), maxFee: BigInt(body.maxFee),
    threshold: Number(decoded.minFinalityThreshold), recipient: hypercore ? `0x${hook.slice(64, 104)}` : body.mintRecipient, dex: hypercore ? Number.parseInt(hook.slice(104, 112), 16) : null };
}

test("each recorded burn is rebuilt byte for byte", () => {
  for (const recorded of Object.values(vectors.burns)) {
    expect(recorded.tx.to).toBe(CCTP.tokenMessenger);
    expect(String(cctpBurnData(terms(recorded)))).toBe(recorded.tx.input);
  }
  expect(cctpHookData()).toBe("0x636374702d666f72776172640000000000000000000000000000000000000000");
  expect(() => cctpHookData({ recipient: CCTP.forwarder, dex: 7 })).toThrow("hypercore dex");
});

const payer = "0x2e88de7bb0eaf3581b0ddb2930f13a485856d603", arbitrum = { venue: "wallet", chain_id: 42161, token: required(CHAINS.gmx).token };
const expectation = (overrides: Partial<BridgeExpectation> = {}): BridgeExpectation =>
  ({ from: arbitrum, to: { venue: "hyperliquid" }, payer, recipient: payer, amountIn: 10_350_000n, minOut: 10_100_000n, ...overrides });

/** The bridge's `order.data` for a recorded burn, as the server writes it. */
function order(recorded: Recorded, recipient = payer) {
  const burn = terms(recorded), data = cctpBurnData(burn), source = required(CCTP_DOMAINS.find(d => d.domain === burn.sourceDomain));
  const hypercore = burn.dex === null ? undefined : { recipient: burn.recipient, dex: burn.dex };
  return { source_domain: burn.sourceDomain, destination_domain: burn.destinationDomain, messenger: CCTP.tokenMessenger, burn_token: source.usdc,
    amount: burn.amount.toString(), max_fee: burn.maxFee.toString(), min_finality_threshold: burn.threshold, recipient, hypercore_dex: burn.dex,
    mint_recipient: hypercore ? CCTP.forwarder : burn.recipient, destination_caller: hypercore ? CCTP.forwarder : `0x${"0".repeat(40)}`, hook_data: cctpHookData(hypercore),
    transactions: [{ chain_id: source.chainId, to: source.usdc, data: `0x095ea7b3${CCTP.tokenMessenger.slice(2).padStart(64, "0")}${burn.amount.toString(16).padStart(64, "0")}` },
      { chain_id: source.chainId, to: CCTP.tokenMessenger, data }] };
}

test("a burn is accepted only as the caller's terms and the pins rebuild it", () => {
  const perps = vectors.burns.arbitrum_to_hypercore_perps, data = order(perps);
  const checked = checkCctpBurn(data, expectation(), "cctp_fast");
  expect([checked.chainId, checked.spender, String(checked.deposit.data)]).toEqual([42161, CCTP.tokenMessenger, perps.tx.input]);
  const refused = (changes: Record<string, unknown>, expect_: Partial<BridgeExpectation> = {}, provider = "cctp_fast") =>
    () => checkCctpBurn({ ...data, ...changes }, expectation(expect_), provider);
  expect(refused({}, {}, "cctp_standard")).toThrow("minFinalityThreshold");
  expect(refused({}, {}, "relay")).toThrow("Unsupported bridge provider");
  expect(refused({ destination_domain: 7 })).toThrow("domain");
  expect(refused({ amount: "10350001" })).toThrow("amount");
  // A fee past the part's floor, or taking everything, is refused before anything is signed.
  expect(refused({}, { minOut: 10_150_001n })).toThrow("maxFee");
  expect(refused({ max_fee: "10350000" })).toThrow("maxFee");
  expect(refused({}, { recipient: "0x000000000000000000000000000000000000dEaD" })).toThrow("recipient");
  expect(refused({ hypercore_dex: 7 })).toThrow("hypercore dex");
  expect(refused({ hypercore_dex: null })).toThrow("hypercore dex");
  expect(refused({ mint_recipient: payer })).toThrow("mintRecipient");
  // The transactions sent are the ones rebuilt: another spender or burn is refused.
  const [approve, burn] = data.transactions;
  expect(refused({ transactions: [{ ...approve, to: CCTP.coreDepositWallet }, burn] })).toThrow("approve");
  expect(refused({ transactions: [approve, { ...burn, to: CCTP.coreDepositWallet }] })).toThrow("burn");
  // The spot dex credits the same account.
  const spotRecipient = terms(vectors.burns.arbitrum_to_hypercore_spot).recipient, spot = order(vectors.burns.arbitrum_to_hypercore_spot, spotRecipient);
  expect(() => checkCctpBurn(spot, expectation({ recipient: spotRecipient, amountIn: 39_062_000_000n, minOut: 1n }), "cctp_fast")).not.toThrow();
});

test("a wallet delivery mints to the caller's recipient and never to Circle's contracts", () => {
  const recorded = vectors.burns.arbitrum_to_base_wallet, base = order(recorded, terms(recorded).recipient);
  const to = { venue: "wallet", chain_id: 8453, token: required(CCTP_DOMAINS.find(d => d.chainId === 8453)).usdc };
  const recipient = terms(recorded).recipient, amountIn = 103_000_000n;
  expect(checkCctpBurn(base, expectation({ to, payer: recipient, recipient, amountIn, minOut: 102_000_000n }), "cctp_standard").token).toBe(arbitrum.token);
  // On Base and Ethereum, only the payer's own wallet.
  expect(() => checkCctpBurn(base, expectation({ to, recipient, amountIn, minOut: 102_000_000n }), "cctp_standard")).toThrow("own wallet");
  // HyperEVM's CoreDepositWallet keeps a plain mint forever.
  const hyperevm = { venue: "wallet", chain_id: 999, token: required(CHAINS.hyperliquid).token };
  const toCore = { ...base, destination_domain: 19, recipient: CCTP.coreDepositWallet, mint_recipient: CCTP.coreDepositWallet };
  expect(() => checkCctpBurn(toCore, expectation({ to: hyperevm, recipient: CCTP.coreDepositWallet, amountIn, minOut: 1n }), "cctp_standard")).toThrow("recipient");
  // No burn within one domain.
  expect(() => checkCctpBurn(base, expectation({ to: arbitrum, recipient, amountIn, minOut: 1n }), "cctp_standard")).toThrow("destination domain");
});
