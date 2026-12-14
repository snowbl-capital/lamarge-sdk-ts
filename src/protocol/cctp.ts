import { keccak_256 } from "@noble/hashes/sha3.js";
import { addressWord, approveData, word } from "./direct.ts";
import { CHAINS, differs, insist, same, uint } from "./protocol.ts";
import type { BridgeExpectation } from "./relay.ts";
import { address, array, fromHex, hex, record, required, toHex } from "./validation.ts";

/**
 * Circle's CCTP V2, the bridge LaMarge plans for USDC: burned on one chain, minted on another by Circle's forwarding service.
 * Every address is pinned from Circle's documentation and checked on chain; a burn is accepted only if it is the one these pins
 * and the caller's own request rebuild, byte for byte.
 */
export const CCTP = {
  /** TokenMessengerV2, the same address on every chain: the payer approves it and calls its `depositForBurnWithHook`. */
  tokenMessenger: "0x28b5a0e9c621a5badaa536219b3a228c8168cf5d",
  messageTransmitter: "0x81d40f21f12a8f0e3252bccb954d722d4c464b64",
  /** Circle's CctpForwarder on HyperEVM: a HyperCore delivery's mint recipient and only caller, which credits the hook's account. */
  forwarder: "0xb21d281dedb17ae5b501f6aa8256fe38c4e45757",
  /** Circle's CoreDepositWallet on HyperEVM: USDC sent to it otherwise than through its deposit is lost. */
  coreDepositWallet: "0x6b9e773128f453f5c2c60935ee2de2cbc5390a24",
} as const;

/** CCTP's chains: their domain and USDC. Ethereum and Base are pinned for when LaMarge reads them. */
export const CCTP_DOMAINS: readonly { chainId: number; domain: number; usdc: string }[] = [
  { chainId: 1, domain: 0, usdc: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" },
  { chainId: 42161, domain: 3, usdc: required(CHAINS.gmx).token },
  { chainId: 8453, domain: 6, usdc: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" },
  { chainId: 137, domain: 7, usdc: required(required(CHAINS.polymarket).walletToken) },
  { chainId: 999, domain: 19, usdc: required(CHAINS.hyperliquid).token },
];

/** Each CCTP provider's `minFinalityThreshold`: attested at confirmation, or at hard finality. */
export const CCTP_PROVIDERS: Readonly<Record<string, number>> = { cctp_fast: 1000, cctp_standard: 2000 };
/** The HyperCore dex a deposit credits: perps, or spot for a unified or portfolio-margin account. */
const DEXES = new Set([0, 0xffffffff]);

const HOOK_MAGIC = `${toHex(new TextEncoder().encode("cctp-forward"))}${"0".repeat(24)}`;
const uint32 = (n: number) => n.toString(16).padStart(8, "0");
/** A 32-byte ABI word of a non-negative integer. */
const w = (value: bigint | number) => word(value.toString());

/** Circle's forwarding request: its header, and into HyperCore the account and dex it credits. */
export function cctpHookData(hypercore?: { recipient: string; dex: number } | undefined): `0x${string}` {
  if (!hypercore) return `0x${HOOK_MAGIC}${uint32(0)}${uint32(0)}`;
  insist(DEXES.has(hypercore.dex), differs("hypercore dex"));
  return `0x${HOOK_MAGIC}${uint32(0)}${uint32(24)}${address(hypercore.recipient).slice(2).toLowerCase()}${uint32(hypercore.dex)}`;
}

/** The burn's terms as the server records them in a bridge's `order.data`. */
export type CctpBurn = {
  sourceDomain: number; destinationDomain: number; amount: bigint; maxFee: bigint; threshold: number;
  recipient: string; dex: number | null;
};

/** `depositForBurnWithHook(amount, destinationDomain, mintRecipient, burnToken, destinationCaller, maxFee, minFinalityThreshold, hookData)`. */
export function cctpBurnData(burn: CctpBurn): `0x${string}` {
  const source = required(CCTP_DOMAINS.find(d => d.domain === burn.sourceDomain), "Unsupported CCTP chain");
  const hypercore = burn.dex === null ? undefined : { recipient: burn.recipient, dex: burn.dex };
  const mint = hypercore ? CCTP.forwarder : burn.recipient, caller = hypercore ? CCTP.forwarder : "0x0000000000000000000000000000000000000000";
  const hook = cctpHookData(hypercore).slice(2), length = hook.length / 2;
  return `0x779b432d${w(burn.amount)}${w(burn.destinationDomain)}${addressWord(mint)}${addressWord(source.usdc)}${addressWord(caller)}${w(burn.maxFee)}${w(burn.threshold)}${w(256)}${w(length)}${hook.padEnd(Math.ceil(length / 32) * 64, "0")}`;
}

const SYSTEM = /^0x200{33}[0-9a-f]{5}$|^0x(22){20}$/;
/** Where a burn may not mint: zero, the token, Circle's contracts, which would keep it, and on HyperEVM a HyperCore system address. */
function refusedRecipient(recipient: string, chainId: number, usdc: string): boolean {
  const lower = recipient.toLowerCase();
  return /^0x0{40}$/.test(lower) || same(lower, usdc) || Object.values(CCTP).some(pinned => same(pinned, lower)) || chainId === 999 && SYSTEM.test(lower);
}

/**
 * Checks a CCTP bridge's `order.data` against the caller's expectation and returns the burn's id and its transactions; throws on
 * any difference. The burn leaves the payer's USDC on the expected origin chain for exactly `amountIn`, at the provider's finality,
 * Circle keeping at most `maxFee` so that the part's floor is delivered; into HyperCore it mints to the pinned forwarder, which
 * alone may mint, for the caller's account; to a wallet it mints to the caller's recipient, anyone minting.
 */
export function checkCctpBurn(data: unknown, expect: BridgeExpectation, provider: string) {
  const d = record(data), threshold = required(CCTP_PROVIDERS[provider], "Unsupported bridge provider");
  insist(expect.from.venue === "wallet", differs("origin"));
  const source = required(CCTP_DOMAINS.find(c => c.chainId === expect.from.chain_id && same(c.usdc, expect.from.token)), "Unsupported CCTP origin");
  const hypercore = expect.to.venue === "hyperliquid";
  const destination = required(hypercore ? CCTP_DOMAINS.find(c => c.chainId === 999)
    : expect.to.venue === "wallet" ? CCTP_DOMAINS.find(c => c.chainId === expect.to.chain_id && same(c.usdc, expect.to.token)) : undefined, "Unsupported CCTP destination");
  insist(source.domain !== destination.domain, differs("destination domain"));
  insist(d.source_domain === source.domain && d.destination_domain === destination.domain, differs("domain"));
  insist(same(d.messenger, CCTP.tokenMessenger) && same(d.burn_token, source.usdc), differs("messenger"));
  insist(d.min_finality_threshold === threshold, differs("minFinalityThreshold"));
  const amount = uint(d.amount), maxFee = uint(d.max_fee);
  insist(amount === expect.amountIn, differs("amount"));
  // Circle keeps at most `maxFee`: what is left is what the part delivers at least.
  insist(maxFee < amount && amount - maxFee >= expect.minOut, differs("maxFee"));
  insist(same(d.recipient, expect.recipient) && !refusedRecipient(String(d.recipient), destination.chainId, destination.usdc), differs("recipient"));
  const dex = hypercore && typeof d.hypercore_dex === "number" ? d.hypercore_dex : null;
  insist(hypercore ? dex !== null && DEXES.has(dex) : d.hypercore_dex === null, differs("hypercore dex"));
  const burn = { sourceDomain: source.domain, destinationDomain: destination.domain, amount, maxFee, threshold, recipient: expect.recipient, dex };
  const data_ = cctpBurnData(burn), approve = approveData(CCTP.tokenMessenger, amount.toString());
  const transactions = array(d.transactions).map(t => record(t));
  insist(transactions.length === 2, differs("transactions"));
  const [first, second] = [required(transactions[0]), required(transactions[1])];
  insist(first.chain_id === source.chainId && same(first.to, source.usdc) && same(first.data, approve), differs("approve"));
  insist(second.chain_id === source.chainId && same(second.to, CCTP.tokenMessenger) && same(second.data, data_), differs("burn"));
  insist(same(d.hook_data, cctpHookData(dex === null ? undefined : { recipient: expect.recipient, dex })), differs("hookData"));
  insist(same(d.mint_recipient, hypercore ? CCTP.forwarder : expect.recipient) && same(d.destination_caller, hypercore ? CCTP.forwarder : `0x${"0".repeat(40)}`), differs("mintRecipient"));
  return {
    id: `0x${toHex(keccak_256(fromHex(data_.slice(2))))}` as `0x${string}`,
    chainId: source.chainId,
    token: source.usdc,
    spender: CCTP.tokenMessenger,
    approve: { to: source.usdc, data: approve },
    deposit: { to: CCTP.tokenMessenger as `0x${string}`, data: hex(data_) },
  };
}
