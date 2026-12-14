import { keccak_256 } from "@noble/hashes/sha3.js";
import { addressWord, approveData, word } from "./direct.ts";
import { COLLATERAL_ROUTE, USDC_ASSET, type LighterTransfer } from "./lighter.ts";
import { CHAINS, differs, GMX_TRANSFER_ROUTER, insist, same, uint, type Typed } from "./protocol.ts";
import { address, array, fromHex, hex, record, required, toHex } from "./validation.ts";

/** A 32-byte ABI word of a non-negative integer. */
const w = (value: bigint | number) => word(value.toString());

/**
 * Relay (relay.link), the external bridge LaMarge plans and tracks. Every address here is pinned
 * from Relay's `/chains` and verified sources, never taken from an answer: an order is accepted only
 * if its hash, contracts, solver, recipients and amounts match what these pins and the caller's
 * request rebuild.
 */
export const RELAY = {
  /** The EVM depository, the same address on every EVM chain. */
  depository: "0x4cd00e387622c35bddb9b4c962c136462338bc31",
  /** HyperCore's depository account, which receives the payer's `SendAsset`. */
  hyperliquidDepository: "0x66cf0aace1b4e562593bec10ec7868fba9932224",
  /** The router that runs destination calls and executes EVM payouts, the same address on every EVM chain. */
  router: "0x0729e2a4716d9f7dd17858d5d504426d228697f7",
  /** The solver every order names: it is credited the deposit and owes the fill or the refund. */
  solver: "0xf70da97812cb96acdf810712aa562db8dfa3dbef",
  solverChainId: "base",
  /** Relay's Lighter account, which a Lighter origin's transfer pays, as its `/chains` names it. */
  lighterDepository: 731033,
} as const;

/** Binance-Peg USDC on BSC, as Relay's `/chains` lists it. */
const BSC_USDC = "0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d";

/** HyperCore perps USDC as Relay names it: 16 zero bytes, 8 decimals (LaMarge counts 6). */
const HYPERCORE_USDC = "0x00000000000000000000000000000000";

/** A Relay endpoint: Relay's chain name and numeric id, the currency as orders encode it, and decimals on each side. */
export type RelayEndpoint = { chain: string; chainId: number; currency: string; decimals: number; units: number; vm: "evm" | "hyperliquid" | "lighter" };

const evm = (chain: string, chainId: number, currency: string, decimals: number): RelayEndpoint =>
  ({ chain, chainId, currency, decimals, units: decimals, vm: "evm" });

/** Wallet tokens a bridge can start from or deliver to, by chain id and token. */
export const RELAY_WALLETS: readonly RelayEndpoint[] = [
  evm("hyperevm", 999, required(CHAINS.hyperliquid).token, 6),
  evm("polygon", 137, required(CHAINS.polymarket).token, 6),
  evm("polygon", 137, required(required(CHAINS.polymarket).walletToken), 6),
  evm("arbitrum", 42161, required(CHAINS.gmx).token, 6),
  evm("bnb", 56, required(CHAINS.aster).token, 18),
  /** Binance-Peg USDC on BSC, 18 decimals: a wallet delivery to an exchange that credits USDC there. */
  evm("bnb", 56, BSC_USDC, 18),
];

/** Each venue account as a bridge reaches it: HyperCore and Lighter natively, the others through destination calls on their chain. */
const ACCOUNTS: Record<string, RelayEndpoint> = {
  hyperliquid: { chain: "hyperliquid", chainId: 1337, currency: HYPERCORE_USDC, decimals: 8, units: 6, vm: "hyperliquid" },
  lighter: { chain: "lighter", chainId: 3586256, currency: "0", decimals: 6, units: 6, vm: "lighter" },
  polymarket: required(RELAY_WALLETS[1]),
  gmx: required(RELAY_WALLETS[3]),
  aster: required(RELAY_WALLETS[4]),
};

/** Venue accounts a bridge can debit: HyperCore, and Lighter by a transfer to Relay's account (Polymarket, GMX and Aster first move to the payer's wallet). */
export const BRIDGE_ORIGIN_VENUES = new Set(["hyperliquid", "lighter"]);
/** Venue accounts credited through calls the router runs, rather than a plain payout. */
export const CALL_VENUES = new Set(["polymarket", "gmx", "aster"]);

/** An endpoint of a move or bridge: a venue account, or a wallet token on a chain. */
export type Endpoint = { venue: string; chain_id?: number | null | undefined; token?: string | null | undefined };

/** The Relay endpoint of `endpoint` as an origin or a destination; throws for anything LaMarge does not bridge. */
export function relayEndpoint(endpoint: Endpoint, side: "origin" | "destination"): RelayEndpoint {
  if (endpoint.venue === "wallet") {
    const found = RELAY_WALLETS.find(w => w.chainId === endpoint.chain_id && same(w.currency, endpoint.token));
    return required(found, "Unsupported bridge wallet");
  }
  insist(side === "destination" || BRIDGE_ORIGIN_VENUES.has(endpoint.venue), "Unsupported bridge origin");
  return required(ACCOUNTS[endpoint.venue], "Unsupported bridge venue");
}

/** `amount` in the endpoint's own units, in Relay's (HyperCore: × 100, exact). */
export const toRelayUnits = (amount: bigint, e: RelayEndpoint): bigint => amount * 10n ** BigInt(e.decimals - e.units);
/** A Relay amount in the endpoint's own units, rounded down. */
export const fromRelayUnits = (amount: bigint, e: RelayEndpoint): bigint => amount / 10n ** BigInt(e.decimals - e.units);

// Relay's order, an EIP-712 struct whose hash is the order's id (its settlement SDK's `getOrderId`).
const T = (spec: string) => spec.split(",").map(field => { const [type, name] = field.split(" "); return { name: required(name), type: required(type) }; });
const ORDER_TYPES: Record<string, { name: string; type: string }[]> = {
  Order: T("string version,string solverChainId,address solver,uint256 salt,Input[] inputs,Output output,Fee[] fees"),
  Input: T("InputPayment payment,InputRefund[] refunds"),
  InputPayment: T("string chainId,bytes currency,uint256 amount,uint256 weight"),
  InputRefund: T("string chainId,bytes recipient,bytes currency,uint256 minimumAmount,uint32 deadline,bytes extraData"),
  Output: T("string chainId,OutputPayment[] payments,uint32 deadline,bytes[] calls,bytes extraData"),
  OutputPayment: T("bytes recipient,bytes currency,uint256 minimumAmount,uint256 expectedAmount"),
  Fee: T("string recipientChainId,bytes recipient,string currencyChainId,bytes currency,uint256 amount"),
};
const utf8 = (text: string) => new TextEncoder().encode(text);
function dependencies(type: string, found = new Set<string>()): Set<string> {
  if (found.has(type) || !ORDER_TYPES[type]) return found;
  found.add(type);
  for (const field of required(ORDER_TYPES[type])) dependencies(field.type.replace(/\[\]$/, ""), found);
  return found;
}
function encodeType(type: string): string {
  const others = [...dependencies(type)].filter(name => name !== type).sort();
  return [type, ...others].map(name => `${name}(${required(ORDER_TYPES[name]).map(f => `${f.type} ${f.name}`).join(",")})`).join("");
}
function encodeField(type: string, value: unknown): Uint8Array {
  if (type.endsWith("[]")) {
    const items = array(value).map(item => encodeField(type.slice(0, -2), item));
    const joined = new Uint8Array(32 * items.length);
    items.forEach((item, i) => joined.set(item, 32 * i));
    return keccak_256(joined);
  }
  if (ORDER_TYPES[type]) return hashStruct(type, record(value));
  if (type === "string") { insist(typeof value === "string", "Invalid order"); return keccak_256(utf8(value)); }
  if (type === "bytes") return keccak_256(fromHex(hex(value).slice(2)));
  if (type === "address") return fromHex(addressWord(String(value)));
  // Relay writes `salt` in hex, amounts and deadlines in decimal.
  const n = typeof value === "string" && /^0x[0-9a-f]{1,64}$/i.test(value) ? BigInt(value) : uint(value);
  return fromHex(w(n));
}
function hashStruct(type: string, value: Record<string, unknown>): Uint8Array {
  const fields = required(ORDER_TYPES[type]);
  const out = new Uint8Array(32 * (fields.length + 1));
  out.set(keccak_256(utf8(encodeType(type))), 0);
  fields.forEach((field, i) => out.set(encodeField(field.type, value[field.name]), 32 * (i + 1)));
  return keccak_256(out);
}
/** A Lighter account index as orders encode it: 16 bytes, big-endian. */
const lighterBytes = (index: unknown) => `0x${uint(index).toString(16).padStart(32, "0")}`;
const encodeOn = (chain: unknown, value: unknown) => chain === "lighter" ? lighterBytes(value) : value;

/** The order's id: Relay's EIP-712 hash of `order`, with Lighter accounts as 16-byte indexes. */
export function relayOrderId(order: unknown): `0x${string}` {
  const o = record(order), output = record(o.output);
  const normalized = {
    ...o,
    inputs: array(o.inputs).map(input => {
      const i = record(input), payment = record(i.payment);
      return {
        payment: { ...payment, currency: encodeOn(payment.chainId, payment.currency) },
        refunds: array(i.refunds).map(r => { const refund = record(r); return { ...refund, recipient: encodeOn(refund.chainId, refund.recipient), currency: encodeOn(refund.chainId, refund.currency) }; }),
      };
    }),
    output: {
      ...output,
      payments: array(output.payments).map(p => { const payment = record(p); return { ...payment, recipient: encodeOn(output.chainId, payment.recipient), currency: encodeOn(output.chainId, payment.currency) }; }),
    },
  };
  return `0x${toHex(hashStruct("Order", normalized))}`;
}

/** The `extraData` Relay attaches to an EVM payout or refund: the router that executes it. Anything else could name another execution contract. */
const ROUTER_EXTRA = `0x${addressWord(RELAY.router)}`;
const canonicalExtra = (chain: unknown) => chain === "hyperliquid" || chain === "lighter" ? "0x" : ROUTER_EXTRA;

/** The contracts the router's calls credit a Polymarket, GMX or Aster account through. */
export const VENUE_DEPOSITS = {
  /** GMX's MultichainTransferRouter and its vault on Arbitrum: `bridgeIn` credits what the vault received. */
  gmx: GMX_TRANSFER_ROUTER,
  gmxVault: "0xceaadfaf6a8c489b250e407987877c5fdfcdbe6e",
  /** LaMarge's `RelayCredit`, the same address on Polygon and BSC: it deposits the router's whole balance into a Polymarket or Aster account. */
  relayCredit: "0x2a9775e3e4b88b1b4f96a71bb53d2c74c25e9cae",
} as const;
/** One call as Relay's orders encode it: `abi.encode((address to), (bytes data), (uint256 value))`, value 0. */
const call = (to: string, data: string): `0x${string}` =>
  `0x${addressWord(to)}${w(96)}${w(0)}${w(32)}${w((data.length - 2) / 2)}${data.slice(2).padEnd(Math.ceil((data.length - 2) / 64) * 64, "0")}`;
/** `cleanupErc20s([token], [to], [0], 0x)`: the router's whole balance of `token` to `to`. */
const sweepTo = (token: string, to: string): `0x${string}` =>
  `0x9bb43718${w(128)}${w(192)}${w(256)}${w(320)}${w(1)}${addressWord(token)}${w(1)}${addressWord(to)}${w(1)}${w(0)}${w(0)}`;
/**
 * The calls the router runs to credit `recipient`'s account on Polymarket, GMX or Aster with its whole balance of the venue's
 * token, at least `least`, then sweep what any call left to `recipient`'s wallet.
 */
export function destinationCalls(venue: string, recipient: string, least: bigint): `0x${string}`[] {
  insist(least > 0n, "Invalid account credit");
  const token = required(ACCOUNTS[venue], "Unsupported bridge venue").currency;
  const to = address(recipient);
  // cleanupErc20sViaCall([token], [RelayCredit], [credit(to, least)], [0]): RelayCredit takes the router's whole balance.
  const credit = `0xef6506db${addressWord(to)}${w(least)}`;
  const viaCredit = `0x73b7bb2f${w(128)}${w(192)}${w(256)}${w(448)}${w(1)}${addressWord(token)}${w(1)}${addressWord(VENUE_DEPOSITS.relayCredit)}${w(1)}${w(32)}${w(68)}${credit.slice(2).padEnd(192, "0")}${w(1)}${w(0)}`;
  const credits = venue === "gmx"
    ? [call(RELAY.router, sweepTo(token, VENUE_DEPOSITS.gmxVault)), call(VENUE_DEPOSITS.gmx, `0x9a74db97${addressWord(to)}${addressWord(token)}`)]
    : venue === "polymarket" || venue === "aster"
      ? [call(RELAY.router, viaCredit)]
      : [];
  insist(credits.length > 0, "Unsupported bridge venue");
  return [...credits, call(RELAY.router, sweepTo(token, to))];
}

/** What a bridge must do, from the caller's own request: the order must match it exactly. */
export type BridgeExpectation = {
  from: Endpoint; to: Endpoint; payer: string;
  /** EVM address, or the Lighter account index the caller checked on Lighter. */
  recipient: string;
  amountIn: bigint;
  /** The part's floor, destination units. */
  minOut: bigint;
  /** Polymarket, GMX, Aster accounts: the least the account is credited (the part floor, at least the venue minimum); it is credited the whole output. */
  credit?: bigint | undefined;
  /** A Lighter origin's account index, the payer's, the caller checked on Lighter: the order refunds there only to it. */
  payerAccount?: string | undefined;
};

/** A part's floor, in destination units: its share of the move's `minOut` at the move's rate, rounded up. */
export const partFloor = (part: bigint, minOut: bigint, amountIn: bigint): bigint => (part * minOut + amountIn - 1n) / amountIn;

/** A move's terms as its creation request states them. */
export type MoveTerms = { from: Endpoint; to: Endpoint; amount_in: string; min_out: string; payer: string; recipient: string };

/** The least an account accepts as a deposit, in its venue's units: Polymarket's 5 pUSD. A bridge credits at least this much. */
export const ACCOUNT_MINIMUMS: Readonly<Record<string, bigint>> = { polymarket: 5_000_000n };

/**
 * What a bridge of `amountIn` must do for the move `terms`, from its origin or, with `fromWallet`, from the payer's wallet on
 * the origin chain: the part's floor, the least a Polymarket, GMX or Aster account is credited (at least the account's minimum),
 * the account receiving the whole output. `originFee`, what the origin charged on top (an Aster withdrawal's fee to that wallet,
 * Lighter's transfer fee), is part of what the part took from the origin: the floor covers it too.
 */
export function bridgeExpectation(terms: MoveTerms, amountIn: bigint, fromWallet?: { chain_id: number; token: string } | null, originFee = 0n): BridgeExpectation {
  insist(amountIn > 0n && originFee >= 0n && (originFee === 0n || fromWallet || terms.from.venue === "lighter"), "Invalid bridge amount");
  const minOut = partFloor(amountIn + originFee, uint(terms.min_out), uint(terms.amount_in)), least = ACCOUNT_MINIMUMS[terms.to.venue] ?? 0n;
  return { from: fromWallet ? { venue: "wallet", ...fromWallet } : terms.from, to: terms.to, payer: terms.payer, recipient: terms.recipient, amountIn, minOut,
    credit: terms.to.venue !== "wallet" && CALL_VENUES.has(terms.to.venue) ? minOut > least ? minOut : least : undefined };
}

/** A HyperCore bridge's nonce, which the payer's send spends: a millisecond timestamp under 30 minutes old and at most 5 minutes ahead. */
export function checkBridgeNonce(nonce: unknown, nowMs: number): bigint {
  const n = uint(nonce), now = BigInt(Math.floor(nowMs));
  insist(n > now - 1_800_000n && n < now + 300_000n, differs("nonce"));
  return n;
}

/** Checks Relay's `order` against the caller's expectation and returns its id; throws on any difference. */
export function checkBridgeOrder(order: unknown, expect: BridgeExpectation, nowSeconds = Date.now() / 1000): `0x${string}` {
  const o = record(order);
  const origin = relayEndpoint(expect.from, "origin"), destination = relayEndpoint(expect.to, "destination");
  insist(destination.vm !== "lighter" || /^\d+$/.test(expect.recipient), differs("recipient"));
  const toAccount = expect.to.venue !== "wallet" && CALL_VENUES.has(expect.to.venue);
  insist(o.version === "v1", differs("version"));
  insist(o.solverChainId === RELAY.solverChainId && same(o.solver, RELAY.solver), differs("solver"));
  insist(array(o.fees).length === 0, differs("fees"));
  const inputs = array(o.inputs);
  insist(inputs.length === 1, differs("inputs"));
  const input = record(inputs[0]), payment = record(input.payment);
  insist(payment.chainId === origin.chain && same(payment.currency, origin.currency), differs("input"));
  insist(uint(payment.amount) === toRelayUnits(expect.amountIn, origin) && uint(payment.weight) === 1n, differs("amount"));
  const chains = new Set([origin.chain, destination.chain, "hyperliquid"]);
  for (const r of array(input.refunds)) {
    const refund = record(r);
    const toPayer = refund.chainId === "lighter" ? expect.payerAccount !== undefined && refund.recipient === expect.payerAccount : same(refund.recipient, expect.payer);
    const toRecipient = refund.chainId === destination.chain && sameRecipient(refund.recipient, expect.recipient);
    insist(chains.has(String(refund.chainId)) && (toPayer || toRecipient), differs("refund"));
    insist(refund.extraData === canonicalExtra(refund.chainId), differs("refund extraData"));
  }
  const output = record(o.output);
  insist(output.chainId === destination.chain, differs("output chain"));
  insist(output.extraData === canonicalExtra(output.chainId), differs("output extraData"));
  insist(uint(output.deadline) > BigInt(Math.floor(nowSeconds)), "Expired bridge order");
  const payments = array(output.payments);
  insist(payments.length === 1, differs("payments"));
  const paid = record(payments[0]);
  insist(same(paid.currency, destination.currency), differs("output currency"));
  const minimum = fromRelayUnits(uint(paid.minimumAmount), destination);
  insist(minimum >= expect.minOut, differs("minimumAmount"));
  const calls = array(output.calls).map(c => hex(c).toLowerCase());
  if (toAccount) {
    const credit = required(expect.credit, "Missing account credit");
    insist(credit >= expect.minOut && minimum >= credit, differs("account credit"));
    insist(same(paid.recipient, RELAY.router), differs("recipient"));
    const expected = destinationCalls(expect.to.venue, expect.recipient, credit);
    insist(calls.length === expected.length && calls.every((c, i) => c === expected[i]), differs("calls"));
  } else {
    insist(calls.length === 0, differs("calls"));
    insist(sameRecipient(paid.recipient, expect.recipient), differs("recipient"));
  }
  return relayOrderId(o);
}
/** An address, compared in any case, or a Lighter account index, compared exactly. */
export const sameRecipient = (value: unknown, recipient: string) => /^\d+$/.test(recipient) ? value === recipient : same(value, recipient);

/** The deposit `{to, data}` a wallet-origin bridge sends, after an `approve` of `amount` to the depository when the allowance is short. */
export function bridgeTransactions(orderId: string, from: Endpoint, payer: string, amount: bigint) {
  const origin = relayEndpoint(from, "origin");
  insist(origin.vm === "evm", "Not a wallet origin");
  insist(/^0x[0-9a-f]{64}$/.test(orderId), "Invalid order id");
  return {
    chainId: origin.chainId,
    token: origin.currency,
    approve: { to: origin.currency, data: approveData(RELAY.depository, amount.toString()) },
    deposit: { to: RELAY.depository, data: `0xe8017952${addressWord(payer)}${addressWord(origin.currency)}${w(amount)}${orderId.slice(2)}` as `0x${string}` },
  };
}

/**
 * The transfer a Lighter origin's payer signs: `amount` and Lighter's `fee` from its `account` to Relay's pinned account,
 * through LaMarge's key `apiKey` at `nonce`, its memo the order's id, so that it pays that one order.
 */
export function bridgeLighterTransfer(orderId: string, account: number, apiKey: number, nonce: number, amount: bigint, fee: bigint): LighterTransfer {
  insist(/^0x[0-9a-f]{64}$/.test(orderId), "Invalid order id");
  return { from: account, apiKey, to: RELAY.lighterDepository, asset: USDC_ASSET, fromRoute: COLLATERAL_ROUTE, toRoute: COLLATERAL_ROUTE, amount, fee,
    memo: fromHex(orderId.slice(2)), expiredAt: 0, nonce };
}

/** Relay's nonce mapping the HyperCore payer signs: it ties `nonce` to the order before the `SendAsset` with that nonce reaches Relay. */
export function bridgeAuthorization(orderId: string, payer: string, nonce: bigint): Typed {
  insist(/^0x[0-9a-f]{64}$/.test(orderId), "Invalid order id");
  return {
    domain: { name: "RelayNonceMapping", version: "2", chainId: 1, verifyingContract: "0x0000000000000000000000000000000000000000" },
    types: { NonceMapping: T("string chainId,address wallet,address depositor,bytes32 id,uint256 nonce") },
    primaryType: "NonceMapping",
    message: { chainId: "hyperliquid", wallet: address(payer).toLowerCase(), depositor: address(payer).toLowerCase(), id: orderId, nonce: nonce.toString() },
  };
}

/**
 * The HyperCore `SendAsset` of `amount` (6 decimals) to Relay's depository, signed with Hyperliquid's user-signed action domain.
 * It leaves from the bridge's `sourceDex`: the payer's perps (`""`) or, for a unified account, spot; nothing else.
 */
export function bridgeSendAsset(amount: bigint, nonce: bigint, sourceDex: string | null): Typed {
  insist(amount > 0n && nonce > 0n, "Invalid send");
  insist(sourceDex === "" || sourceDex === "spot", differs("sourceDex"));
  const units = amount.toString().padStart(7, "0");
  return {
    domain: { name: "HyperliquidSignTransaction", version: "1", chainId: 999, verifyingContract: "0x0000000000000000000000000000000000000000" },
    types: { "HyperliquidTransaction:SendAsset": T("string hyperliquidChain,string destination,string sourceDex,string destinationDex,string token,string amount,string fromSubAccount,uint64 nonce") },
    primaryType: "HyperliquidTransaction:SendAsset",
    message: {
      hyperliquidChain: "Mainnet", destination: RELAY.hyperliquidDepository, sourceDex, destinationDex: "",
      token: "USDC:0x6d1e7cde53ba9467b783cb7c530ce054", amount: `${units.slice(0, -6)}.${units.slice(-6)}`, fromSubAccount: "", nonce: Number(nonce),
    },
  };
}
