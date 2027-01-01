import { CCTP_DOMAINS, checkOwnWallet, refusedRecipient } from "./cctp.ts";
import { addressWord, approveData, checkedCall, word } from "./direct.ts";
import { CHAINS, differs, insist, minimumReceived, same, uint, UNLIMITED_ALLOWANCE } from "./protocol.ts";
import { BSC_USDC, VENUE_DEPOSITS, type BridgeExpectation } from "./relay.ts";
import { address, hex, record, required } from "./validation.ts";

const pinned = (chainId: number, spokePool: string) => ({ chainId, spokePool, token: required(CCTP_DOMAINS.find(d => d.chainId === chainId)).usdc });

/**
 * Across's SpokePools and their chains' USDC: a deposit is accepted only if these pins and the caller's request rebuild it byte
 * for byte. A relayer pays the recipient; a deposit none filled by its deadline is refunded to its depositor on the origin.
 */
export const ACROSS_POOLS: readonly { chainId: number; spokePool: string; token: string }[] = [
  pinned(1, "0x5c7bcd6e7de5423a257d81b442095a1a6ced35c5"),
  pinned(42161, "0xe35e9842fceaca96570b734083f4a58e8f7c5f2a"),
  pinned(8453, "0x09aea4b2242abc8bb4bb78d537a67a245a7bec64"),
  pinned(137, "0x9295ee1d8c5b022be115a2ad3c30c72e34e7f096"),
  pinned(999, "0x35e63ea3eb0fb7a3bc543c71fb66412e1f6b0e04"),
  { chainId: 56, spokePool: "0x4e8e101924ede233c13e2d8622dc8aed2872d505", token: BSC_USDC },
];

/**
 * What a deposit into a venue account goes through: a relayer pays Across's handler, which runs the deposit's message, or reverts
 * the fill. The onramp wraps bridged USDC into pUSD one for one; PancakeSwap's router swaps BSC's USDC into USDT, at 0.01 %.
 */
export const ACROSS_DELIVERY = {
  handler: "0x0f7ae28de1c8532170ad4ee566b5801485c13a0e",
  polymarketOnramp: "0x93070a847efef7f70739046a929d47a521f5b8ee",
  pancakeRouter: "0x13f4ea83d0bd40e75c8222255bc855a974568dd4",
} as const;
/** The venue accounts Across reaches: their chain, and the token a relayer pays there. */
export const ACROSS_ACCOUNTS: Readonly<Record<string, { chainId: number; paid: string }>> = {
  aster: { chainId: 56, paid: BSC_USDC },
  polymarket: { chainId: 137, paid: "0x2791bca1f2de4661ed88a30c99a7a9449aa84174" },
  gmx: { chainId: 42161, paid: required(CHAINS.gmx).token },
};

/**
 * What a deposit paid in Polygon's pUSD goes through: Across's periphery pulls it, has its own proxy swap it into native USDC by
 * LaMarge's converter, and deposits all of that as the payer's, or reverts below the least the payer signed.
 */
export const ACROSS_PUSD = {
  periphery: "0x4e9ef0a5fe749079dd11e68aad5d75fccfaaf9af",
  swapProxy: "0x6a0b14b8ee058d54c50ed53af89f394a8b7abbf8",
  converter: "0xe556250eef64c316ed30e2893c4f8d1b65858e35",
} as const;

/** From the quote's time: how long a deposit may be kept for one relayer, and its earliest and latest fill deadline. */
export const ACROSS_MAX_EXCLUSIVITY_SECONDS = 600;
export const ACROSS_MIN_FILL_SECONDS = 1_800;
export const ACROSS_MAX_FILL_SECONDS = 14_400;
/** How old a deposit's quote may be when it is signed, and how far ahead of the signer's clock. */
export const ACROSS_MAX_QUOTE_AGE_SECONDS = 900;
export const ACROSS_MAX_QUOTE_AHEAD_SECONDS = 300;
/** Up to this, the SpokePool counts an exclusivity from the deposit's block; above, it is the deadline itself. */
const EXCLUSIVITY_OFFSET_LIMIT = 31_536_000;

/**
 * A deposit's terms. `recipient` is whom a relayer pays `outputToken`, and `message` what it runs then, `0x` for a wallet. Amounts
 * are in each chain's own units. With `pusd`, the payer spends that much pUSD, and `inputAmount` is the least USDC it must become.
 */
export type AcrossDeposit = {
  originChainId: number; destinationChainId: number; depositor: string; recipient: string; outputToken: string; inputAmount: bigint; outputAmount: bigint;
  exclusiveRelayer: string; quoteTimestamp: number; fillDeadline: number; exclusivityParameter: number; message: `0x${string}`; pusd?: bigint | undefined;
};

const pool = (chainId: number) => required(ACROSS_POOLS.find(p => p.chainId === chainId), "Unsupported Across chain");
/** A 32-byte ABI word of a non-negative integer. */
const w = (value: bigint | number) => word(value.toString());
/** ABI `bytes`: their length, then their data, padded. */
const bytes = (data: string) => `${w((data.length - 2) / 2)}${data.slice(2).padEnd(Math.ceil((data.length - 2) / 64) * 64, "0")}`;

/** One of the handler's calls, `(target, data, value 0)`. */
const call = (target: string, data: string) => `${addressWord(target)}${w(96)}${w(0)}${bytes(data)}`;
/** `makeCallWithBalance(target, data, 0, [(token, offset)])`: the handler writes its whole `token` balance at `offset` of `data`, over a zero. */
const whole = (target: string, data: string, token: string, offset: number) =>
  call(ACROSS_DELIVERY.handler, `0xc41e8295${addressWord(target)}${w(128)}${w(0)}${w(128 + bytes(data).length / 2)}${bytes(data)}${w(1)}${addressWord(token)}${w(offset)}`);

/**
 * The message crediting `recipient`'s account at `venue` with all a relayer paid, at least `least` where its credit checks it (into
 * GMX the deposit's output is the floor), then sending the recipient's wallet what a swap left. No fallback: a call that fails
 * reverts the fill, and the deposit is refunded.
 */
export function acrossMessage(venue: string, recipient: string, least: bigint): `0x${string}` {
  insist(least > 0n, "Invalid account credit");
  const { handler, polymarketOnramp, pancakeRouter } = ACROSS_DELIVERY, { paid } = required(ACROSS_ACCOUNTS[venue], "Unsupported Across destination");
  const to = addressWord(recipient), token = required(CHAINS[venue]).token;
  const converted = (spender: string, data: string, offset: number) => [whole(paid, approveData(spender, "0"), paid, 36), whole(spender, data, paid, offset),
    call(token, approveData(VENUE_DEPOSITS.relayCredit, UNLIMITED_ALLOWANCE.toString())), call(VENUE_DEPOSITS.relayCredit, `0xef6506db${to}${w(least)}`)];
  const credits = venue === "aster"
    // exactInputSingle((USDC, USDT, 100, handler, 0, least, 0)).
    ? converted(pancakeRouter, `0x04e45aaf${addressWord(paid)}${addressWord(token)}${w(100)}${addressWord(handler)}${w(0)}${w(least)}${w(0)}`, 132)
    : venue === "polymarket"
      // wrap(USDC.e, handler, 0).
      ? converted(polymarketOnramp, `0x62355638${addressWord(paid)}${addressWord(handler)}${w(0)}`, 68)
      // transfer(vault, 0), then bridgeIn(recipient, USDC).
      : [whole(paid, `0xa9059cbb${addressWord(VENUE_DEPOSITS.gmxVault)}${w(0)}`, paid, 36), call(VENUE_DEPOSITS.gmx, `0x9a74db97${to}${addressWord(paid)}`)];
  const calls = [...credits, call(handler, `0xef8738d3${addressWord(paid)}${to}`)];
  let offset = calls.length * 32;
  const offsets = calls.map(c => { const at = w(offset); offset += c.length / 2; return at; });
  return `0x${w(32)}${w(64)}${w(0)}${w(calls.length)}${offsets.join("")}${calls.join("")}`;
}

/**
 * The payer's call. `deposit(depositor, recipient, inputToken, outputToken, inputAmount, outputAmount, destinationChainId,
 * exclusiveRelayer, quoteTimestamp, fillDeadline, exclusivityParameter, message)` of the SpokePool, each address a 32-byte word;
 * from pUSD, `swapAndBridge` of the periphery.
 */
export function acrossDepositData(d: AcrossDeposit): `0x${string}` {
  if (d.pusd !== undefined) return swapAndBridge(d, d.pusd);
  return `0xad5425c6${addressWord(d.depositor)}${addressWord(d.recipient)}${addressWord(pool(d.originChainId).token)}${addressWord(d.outputToken)}${w(d.inputAmount)}${w(d.outputAmount)}${w(d.destinationChainId)}${addressWord(d.exclusiveRelayer)}${w(d.quoteTimestamp)}${w(d.fillDeadline)}${w(d.exclusivityParameter)}${w(12 * 32)}${bytes(hex(d.message).toLowerCase())}`;
}

/**
 * `swapAndBridge((fee 0 to nobody, (inputToken, outputToken, outputAmount, depositor, recipient, destinationChainId, exclusiveRelayer,
 * quoteTimestamp, fillDeadline, exclusivityParameter, message), pUSD, converter, pulled by approval, pusd, inputAmount,
 * convert(swapProxy, pusd), output as signed, spokePool, nonce 0))`.
 */
function swapAndBridge(d: AcrossDeposit, pusd: bigint): `0x${string}` {
  const { spokePool, token } = pool(d.originChainId), message = bytes(hex(d.message).toLowerCase());
  const deposit = `${addressWord(token)}${addressWord(d.outputToken)}${w(d.outputAmount)}${addressWord(d.depositor)}${addressWord(d.recipient)}${w(d.destinationChainId)}${addressWord(d.exclusiveRelayer)}${w(d.quoteTimestamp)}${w(d.fillDeadline)}${w(d.exclusivityParameter)}${w(11 * 32)}${message}`;
  const convert = bytes(`0x67c6e39c${addressWord(ACROSS_PUSD.swapProxy)}${w(pusd)}`);
  return `0x110560ad${w(32)}${w(0)}${w(0)}${w(12 * 32)}${addressWord(required(CHAINS.polymarket).token)}${addressWord(ACROSS_PUSD.converter)}${w(0)}${w(pusd)}${w(d.inputAmount)}${w(12 * 32 + deposit.length / 2)}${w(0)}${addressWord(spokePool)}${w(0)}${deposit}${convert}`;
}

const seconds = (value: unknown) => {
  insist(typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value < 2 ** 32, "Invalid deposit time");
  return value;
};

/**
 * Whether a deposit's quote is recent enough to sign at `nowSeconds`. A SpokePool refuses a deposit over an hour past its quote,
 * but from pUSD a time under a year counts from the block: signed, such a deposit would never grow old.
 */
export function acrossQuotedNow(data: unknown, nowSeconds: number): boolean {
  const age = nowSeconds - seconds(record(data).quote_timestamp);
  return age <= ACROSS_MAX_QUOTE_AGE_SECONDS && age >= -ACROSS_MAX_QUOTE_AHEAD_SECONDS;
}

/** Whom a relayer pays for `expect`, in which token, at least what, and what it runs then: the recipient's wallet, or its venue account's credit. */
function delivery(expect: BridgeExpectation) {
  const { to, recipient } = expect;
  if (to.venue === "wallet") {
    const destination = required(ACROSS_POOLS.find(p => p.chainId === to.chain_id && same(p.token, to.token)), "Unsupported Across destination");
    return { destination, outputToken: destination.token, recipient, message: "0x" as const, least: expect.minOut };
  }
  const account = required(ACROSS_ACCOUNTS[to.venue], "Unsupported Across destination"), credit = required(expect.credit, "Missing account credit");
  insist(credit >= expect.minOut, differs("account credit"));
  // Into Aster the floor is in USDT, which the swap alone can tell: the message reverts below it.
  return { destination: pool(account.chainId), outputToken: account.paid, recipient: ACROSS_DELIVERY.handler, message: acrossMessage(to.venue, recipient, credit),
    least: to.venue === "aster" ? 1n : credit };
}

/**
 * Checks an Across bridge's `order.data` against `expect` and returns the deposit's id and transactions; throws on any difference.
 * The payer is the depositor, whom Across refunds. The recipient's wallet is paid exactly the output, at least the part's floor; its
 * venue account is credited at least the floor, or the fill reverts. pUSD becomes at least 99.95 % as much USDC before it is
 * deposited, which is also what a refund gives. Its times are only checked against each other: `acrossQuotedNow` tells whether the
 * deposit may still be signed.
 */
export function checkAcrossDeposit(data: unknown, expect: BridgeExpectation) {
  const d = record(data);
  insist(expect.from.venue === "wallet", differs("origin"));
  checkOwnWallet(expect);
  const { id, token } = required(CHAINS.polymarket), pusd = expect.from.chain_id === id && same(expect.from.token, token) ? expect.amountIn : undefined;
  const source = required(ACROSS_POOLS.find(p => p.chainId === expect.from.chain_id && (pusd !== undefined || same(p.token, expect.from.token))), "Unsupported Across origin");
  const { destination, outputToken, recipient, message, least } = delivery(expect);
  insist(source.chainId !== destination.chainId, differs("destination chain"));
  insist(d.origin_chain_id === source.chainId && d.destination_chain_id === destination.chainId, differs("chain"));
  insist(same(d.spoke_pool, source.spokePool) && same(d.destination_spoke_pool, destination.spokePool), differs("spoke pool"));
  insist(same(d.input_token, source.token) && same(d.output_token, outputToken), differs("token"));
  insist(same(d.depositor, expect.payer), differs("depositor"));
  // A SpokePool would keep the payment.
  insist(same(d.recipient, expect.recipient) && !refusedRecipient(expect.recipient, destination.chainId, destination.token)
    && !ACROSS_POOLS.some(p => same(p.spokePool, expect.recipient)), differs("recipient"));
  const inputAmount = uint(d.input_amount), outputAmount = uint(d.output_amount);
  insist(pusd === undefined ? inputAmount === expect.amountIn : inputAmount >= minimumReceived("polymarket", pusd), differs("input amount"));
  insist(outputAmount > 0n && outputAmount >= least, differs("output amount"));
  const quoteTimestamp = seconds(d.quote_timestamp), fillDeadline = seconds(d.fill_deadline), exclusivityParameter = seconds(d.exclusivity_parameter);
  insist(fillDeadline >= quoteTimestamp + ACROSS_MIN_FILL_SECONDS && fillDeadline <= quoteTimestamp + ACROSS_MAX_FILL_SECONDS, differs("fill deadline"));
  const exclusiveRelayer = address(d.exclusive_relayer);
  const bounded = exclusivityParameter <= EXCLUSIVITY_OFFSET_LIMIT ? exclusivityParameter <= ACROSS_MAX_EXCLUSIVITY_SECONDS
    : exclusivityParameter <= quoteTimestamp + ACROSS_MAX_EXCLUSIVITY_SECONDS && exclusivityParameter < fillDeadline;
  insist(bounded && (exclusivityParameter === 0 || !/^0x0{40}$/.test(exclusiveRelayer)), differs("exclusivity"));
  insist(d.message === message, differs("message"));
  const data_ = acrossDepositData({ originChainId: source.chainId, destinationChainId: destination.chainId, depositor: expect.payer, recipient, outputToken,
    inputAmount, outputAmount, exclusiveRelayer, quoteTimestamp, fillDeadline, exclusivityParameter, message, pusd });
  const sent = pusd === undefined ? { token: source.token, spender: source.spokePool } : { token, spender: ACROSS_PUSD.periphery };
  return checkedCall(d.transactions, { chainId: source.chainId, ...sent, amount: expect.amountIn, data: data_ }, "deposit");
}
