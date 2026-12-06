import { keccak_256 } from "@noble/hashes/sha3.js";
import { address, array, hex, isAddress, record, required, toHex, type Verified } from "./validation.ts";
import { ESCROW_DEPLOYMENTS, ESCROW_PROOF_DEPLOYMENTS, escrowDeployment, type DeploymentManifest, type EscrowDeployment } from "./deployments.ts";
/**
 * Production's proxy, the same address on HyperEVM and Polygon (contracts/README.md#deployments).
 * @deprecated Production's only: a deployment's escrows are its venues' `chain.escrow` (`getVenues`), checked against `ESCROW_DEPLOYMENTS`.
 */
export const ESCROW = "0x3100b7b49c0f9631c6af25877b5a4e13a47afad6";
/**
 * Each venue's escrow chain, token decimals and permit domain, and `escrow`: production's escrow on
 * an escrow venue, the contract of its signing domain on a venue settled inside itself. A venue the
 * API enables but that is not pinned here is not traded. `walletToken`: what a wallet delivery pays
 * on an escrow venue's chain, of `decimals` too; none on a venue settled inside itself.
 */
export const CHAINS: Record<string, { id: number; token: string; decimals: number; permit?: string; version?: string; escrow: string; walletToken?: string }> = {
  hyperliquid: { id: 999, token: "0xb88339cb7199b77e23db6e890353e22632ba630f", decimals: 6, permit: "USDC", version: "2", escrow: ESCROW, walletToken: "0xb88339cb7199b77e23db6e890353e22632ba630f" },
  // A wallet delivery is native USDC there, converted from pUSD.
  polymarket: { id: 137, token: "0xc011a7e12a19f7b1f670d46f03b03f3342e82dfb", decimals: 6, permit: "Polymarket USD", version: "1", escrow: ESCROW, walletToken: "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359" },
  // Settled inside the venue, no escrow. Quote sets and payment terms name a signing chain id,
  // contract and token: Lighter's L2 chain id, its zkLighter contract on Ethereum and its USDC;
  // BSC, Aster's vault and USDT.
  aster: { id: 56, token: "0x55d398326f99059ff775485246999027b3197955", decimals: 18, escrow: "0x128463a60784c4d3f46c23af3f65ed859ba87974" },
  lighter: { id: 304, token: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", decimals: 6, escrow: "0x3b4d794a66304f130a4db8f2551b0070dfcf5ca7" },
  // GMX Accounts, settled in an escrow on Arbitrum.
  gmx: { id: 42161, token: "0xaf88d065e77c8cc2239327c5edb3a432268e5831", decimals: 6, permit: "USD Coin", version: "2", escrow: "0x7b0c3eb38153614452a56bc9295d1bd084a9190a", walletToken: "0xaf88d065e77c8cc2239327c5edb3a432268e5831" },
};
/** The least share of the pUSD paid out, in basis points, that a Polygon wallet delivery's recipient receives in native USDC, as the escrow bounds it. */
export const WALLET_SWAP_MIN_BPS = 9_995;
/** The least a wallet delivery of `amountOut` to `to` pays its recipient, as the escrow checks it: on Polygon, rounded up; elsewhere all of it. */
export const minimumReceived = (to: string, amountOut: bigint): bigint =>
  to === "polymarket" ? (amountOut * BigInt(WALLET_SWAP_MIN_BPS) + 9_999n) / 10_000n : amountOut;
/** A wallet take's `minimum_received` on `to`: the least for all its fills deliver, bounded once over their total as the escrow checks it. */
export const takeMinimumReceived = (to: string, fills: readonly { amount_out: string }[]): bigint =>
  minimumReceived(to, fills.reduce((sum, fill) => sum + BigInt(fill.amount_out), 0n));
/**
 * GMX's MultichainTransferRouter on Arbitrum: an account's own `transferOut` moves its GMX Account funds to its address.
 * GMX replaces it when it upgrades its logic, and the retired one refuses every call.
 */
export const GMX_TRANSFER_ROUTER = "0xc993ef170859dae0241a3c12b8186e456fa1c1b0";
/**
 * Calldata of `transferOut((token, amount, 0, 0x0, 0x, (0x0, 0, [], 0)))`, GMX's `BridgeOutParams` with no bridge
 * provider and no bridge fee: `amount` of Arbitrum USDC from the sender's GMX Account to the sender's own address,
 * never elsewhere.
 */
export function gmxTransferOut(amount: bigint): `0x${string}` {
  insist(amount > 0n && amount < 1n << 256n, "Invalid amount");
  const word = (value: bigint) => value.toString(16).padStart(64, "0");
  const token = BigInt(required(CHAINS.gmx).token);
  // Selector of transferOut((address,uint256,uint256,address,bytes,(address,uint256,address[],uint256))): the tuple's
  // head, its bytes at 0xc0 and its fee at 0xe0; the empty bytes; the zero fee, its empty swap path at 0x80.
  const head = `${word(32n)}${word(token)}${word(amount)}${word(0n)}${word(0n)}${word(0xc0n)}${word(0xe0n)}`;
  return `0x794778ef${head}${word(0n)}${word(0n)}${word(0n)}${word(0x80n)}${word(0n)}${word(0n)}`;
}
export const VENUE_SETTLED = new Set(["lighter", "aster"]);
/** Venues whose account's funds leave only by their owner's own transaction (GMX's `transferOut`): LaMarge relays no withdrawal there. */
export const OWNER_WITHDRAWS = new Set(["gmx"]);
export const FINAL_FILL_STATES = new Set(["SETTLED", "EXPIRED", "REFUNDED", "TAKER_LOSS", "MAKER_LOSS"]);
/** A route whose first take pays inside a venue and goes through an escrow venue: LaMarge can have it signed at once. */
export const groupable = (from: string, via: string) => VENUE_SETTLED.has(from) && !VENUE_SETTLED.has(via) && CHAINS[via] !== undefined;
/** The most seconds to a route's second take's `pay_by` when signed at once: the server's 180 s bound and a clock margin. */
export const ROUTE_PAY_WINDOW_SECONDS = 210;
/** A take signed at once with its withdrawal is accepted until this long before its `pay_by`, while the withdrawal can still be sent. */
export const AT_ONCE_SEND_MARGIN_SECONDS = 30;
/** Left before that cutoff for each request of a take signed at once: signed, then submitted with the others. The server offers signing at once only to windows that leave it. */
export const AT_ONCE_SIGNING_SECONDS = 30;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
export const ASTER_CHAIN_ID = 56;
/** Aster's name of each chain a withdrawal may go to, by chain id; a withdrawal is signed at its chain's id. */
export const ASTER_WITHDRAW_CHAINS: Readonly<Record<number, string>> = { 56: "BSC", 42161: "Arbitrum", 1: "ETH" };
/** Chain id of Aster's signing domain for transfers between accounts; no such chain exists. */
export const ASTER_TRANSFER_CHAIN_ID = 1666;
const ASTER_DECIMALS = 18;
/** Maximum withdrawal fee: 2 USDT. */
const ASTER_MAX_FEE = 2n * 10n ** BigInt(ASTER_DECIMALS);
const ASTER_APPROVAL_DAYS = 365;
/** Registration replaces the previous occupant; environments must use distinct Aster names and Lighter key indexes. */
export const ENVIRONMENT_SLOTS = {
  production: { asterAgentName: "LaMarge", lighterKeyIndex: 254 },
  development: { asterAgentName: "LaMargeDev", lighterKeyIndex: 253 },
} as const;
const ASTER_AGENT_NAMES: readonly string[] = Object.values(ENVIRONMENT_SLOTS).map(slots => slots.asterAgentName);
export const MAKER_TIMEOUT_SECONDS = 3600;
/** The allowance a permit grants, once: the escrow spends it only on actions the owner signs. */
export const UNLIMITED_ALLOWANCE = (1n << 256n) - 1n;
/** Year-9999 admission sentinel for browser orders with no expiry. */
export const NEVER_VALID_UNTIL = 253_402_214_400;
/** The latest a take's payment refunds, `T2`: the escrow's `MAX_LOCK_DURATION`, whatever shorter `FILL_TAKER_TIMEOUT` the server runs. */
export const TAKER_TIMEOUT_SECONDS = 86_400;
export type Typed = { types: Record<string, { name: string; type: string }[]>; primaryType: string; domain: { name: string; version?: string; chainId: number; verifyingContract: string }; message: Record<string, unknown> };
/** A Polymarket operation (`Op`): no contract in its domain, and the `op` its `data` hashes, its strings exactly as sent. */
export type OpTyped = {
  types: Typed["types"]; primaryType: "Op"; domain: { name: string; version: string; chainId: number }; message: { data: string; salt: number; ts: number };
  op: { type: "internalTransfer"; args: { account: string; token: string; amount: string; to: string } };
};
export type TransferTyped = Typed | OpTyped;
export const isOpTyped = (typed: TransferTyped): typed is OpTyped => typed.primaryType === "Op";
export type SignItem = { kind: string; signer: string; typed_data: Typed; fill_id?: string | undefined };
export function convert(types: Typed["types"], kind: string, value: unknown): unknown {
  if (kind.endsWith("[]")) return array(value).map((item) => convert(types, kind.slice(0, -2), item));
  const fields = types[kind];
  if (fields) {
    const struct = record(value);
    return Object.fromEntries(fields.map((field) => [field.name, convert(types, field.type, struct[field.name])]));
  }
  if (kind === "address") return address(value);
  if (kind === "string" && typeof value === "string" || kind === "bool" && typeof value === "boolean") return value;
  const bytes = /^bytes(\d*)$/.exec(kind);
  if (bytes) {
    const data = hex(value);
    const width = bytes[1] ? Number(bytes[1]) : null;
    if (width !== null && (width < 1 || width > 32 || data.length !== 2 + width * 2)) throw new Error("Invalid signing bytes");
    return data;
  }
  const integer = /^(u?int)(\d*)$/.exec(kind);
  if (!integer) throw new Error("Invalid signing value");
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "bigint"
      || typeof value === "number" && !Number.isSafeInteger(value)
      || typeof value === "string" && !/^-?\d+$/.test(value)) throw new Error("Invalid signing integer");
  const width = integer[2] ? Number(integer[2]) : 256;
  if (width < 8 || width > 256 || width % 8 !== 0) throw new Error("Invalid integer width");
  const signed = integer[1] === "int";
  const limit = 1n << BigInt(width - (signed ? 1 : 0));
  const result = BigInt(value);
  if (result < (signed ? -limit : 0n) || result >= limit) throw new Error("Signing integer out of range");
  return result;
}
export const same = (a: unknown, b: unknown) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
const DIFFERS = "The signing request differs from your instructions";
export function insist(ok: unknown, message = DIFFERS): asserts ok { if (!ok) throw new Error(message); }
export const differs = (field: string) => `${DIFFERS}: ${field}`;
export const uint = (value: unknown): bigint => { insist(typeof value === "string" && /^\d+$/.test(value) || typeof value === "number" && Number.isSafeInteger(value) && value >= 0, "Invalid signing integer"); return BigInt(value); };
const fields = /* @__NO_SIDE_EFFECTS__ */ (description: string) => description.split(",").map(pair => { const [name, type] = pair.split(":"); return { name: required(name), type: required(type) }; });
export const EIP712Domain = fields("name:string,version:string,chainId:uint256,verifyingContract:address");
/** Polymarket's operations sign under a domain without contract. */
const OpDomain = fields("name:string,version:string,chainId:uint256");
const quote = fields("venue:string,chainId:uint256,token:address,recipient:address,supply:uint256,receive:uint256,minFill:uint256");
const lockPayment = fields("payer:address,swapId:bytes32,recipient:address,amount:uint256,hashlock:bytes32,refundAt:uint64,deadline:uint256,orderId:bytes32,sequence:uint64,amountOut:uint256,receiveChainId:uint256,receiveToken:address,receiveEscrow:address,receiveRecipient:address,dex:uint32");
export const schemas: Record<string, Record<string, { name: string; type: string }[]>> = {
  RefundPayment: { RefundPayment: fields("payer:address,swapId:bytes32,deadline:uint256") },
  FundOffer: { FundOffer: fields("owner:address,offerId:bytes32,amount:uint256,deposit:uint256,quoteSigner:address,operator:address,minQuoteSequence:uint64,nonce:uint256,deadline:uint256") },
  QuoteSet: { QuoteSet: fields("owner:address,offerId:bytes32,sequence:uint64,expiresAt:uint64,quotes:Quote[]"), Quote: quote },
  PayTake: { PayTake: fields("payer:address,deposit:uint256,payments:LockPayment[]"), LockPayment: lockPayment },
  CloseOrders: { CloseOrders: fields("account:address,orders:bytes32[],nonce:uint256,deadline:uint256") },
  Withdrawal: { Withdrawal: fields("owner:address,offerId:bytes32,amount:uint256,toMargin:bool,dex:uint32,nonce:uint256,deadline:uint256") },
  Permit: { Permit: fields("owner:address,spender:address,value:uint256,nonce:uint256,deadline:uint256") },
  Withdraw: { Withdraw: fields("account:address,token:address,amount:uint256,fee:uint256,to:address,salt:uint64,ts:uint64") },
  "HyperliquidTransaction:SendAsset": { "HyperliquidTransaction:SendAsset": fields("hyperliquidChain:string,destination:string,sourceDex:string,destinationDex:string,token:string,amount:string,fromSubAccount:string,nonce:uint64") },
  Action: { Action: fields("type:string,destination:address,destination Chain:string,token:string,amount:string,fee:string,nonce:uint256,aster chain:string") },
  Message: { Message: fields("msg:string") },
  Op: { Op: fields("data:bytes32,salt:uint64,ts:uint64") },
};
export function takePayments(typed: Typed): Record<string, unknown>[] {
  const payments = array(typed.message.payments).map(record);
  insist(payments.length > 0 && payments.length <= 8 && payments.every(payment => Object.keys(payment).length === lockPayment.length), "Unexpected signing fields");
  return payments;
}
function checkTypes(typed: TransferTyped) {
  const schema = schemas[typed.primaryType];
  insist(schema, "Unsupported signing request");
  const expected = { EIP712Domain: typed.primaryType === "Op" ? OpDomain : EIP712Domain, ...schema };
  insist(Object.keys(typed.types).length === Object.keys(expected).length && Object.entries(expected).every(([name, fields]) => JSON.stringify(typed.types[name]) === JSON.stringify(fields)), "Unexpected signing types");
  insist(Object.keys(typed.message).length === required(schema[typed.primaryType]).length, "Unexpected signing fields");
}
/**
 * Whether `venue`'s requests may name `contract` as their escrow: on an escrow venue, any pinned
 * deployment of its chain in `manifest`, whichever environment's; on a venue settled inside itself,
 * its one pinned signing domain.
 */
export function isPinnedEscrow(venue: string, contract: unknown, manifest: DeploymentManifest = ESCROW_DEPLOYMENTS): boolean {
  const chain = CHAINS[venue];
  if (!chain || typeof contract !== "string") return false;
  return VENUE_SETTLED.has(venue) ? same(contract, chain.escrow) : escrowDeployment(chain.id, contract, manifest) !== undefined;
}
/** Exact EIP-712 field types and a pinned domain, before any wallet prompt: `manifest` lists the escrows a request may name. */
export function checkEscrowTyped(typed: Typed, venue: string, manifest: DeploymentManifest = ESCROW_DEPLOYMENTS): void {
  insist(CHAINS[venue], "Unknown venue");
  // A venue settled inside itself signs only quote sets, in its own domain.
  insist(!VENUE_SETTLED.has(venue) || typed.primaryType === "QuoteSet", "Unexpected signing request");
  checkEscrowTypedAt(typed, venue, escrow => isPinnedEscrow(venue, escrow, manifest));
}
export function checkEscrowProofTyped(typed: Typed, venue: string, manifest: DeploymentManifest = ESCROW_PROOF_DEPLOYMENTS): EscrowDeployment {
  insist(["QuoteSet", "FundOffer", "PayTake"].includes(typed.primaryType), "Unexpected signed agreement");
  const escrow = typed.domain.verifyingContract;
  const chain = CHAINS[venue];
  const deployment = chain && escrowDeployment(chain.id, escrow, manifest);
  insist(deployment, "Unexpected signing domain");
  checkEscrowTypedAt(typed, venue, contract => same(contract, escrow));
  return deployment;
}
function checkEscrowTypedAt(typed: Typed, venue: string, pinned: (escrow: unknown) => boolean): void {
  checkTypes(typed);
  const chain = CHAINS[venue];
  insist(chain, differs("venue"));
  insist(!["Withdraw", "HyperliquidTransaction:SendAsset", "Action", "Message"].includes(typed.primaryType), differs("primaryType"));
  const permit = typed.primaryType === "Permit";
  if (permit) insist(chain.permit !== undefined && chain.version !== undefined, "The token has no permit");
  insist(typed.domain.chainId === chain.id && (permit ? same(typed.domain.verifyingContract, chain.token) : pinned(typed.domain.verifyingContract)) && typed.domain.name === (permit ? chain.permit : "LaMarge") && typed.domain.version === (permit ? chain.version : "1"), "Unexpected signing domain");
  if (permit) insist(pinned(typed.message.spender), "Unexpected permit spender");
}
/** Validate the API's chain, token, decimals, permit domain and wallet token against the pins; `manifest` selects permitted escrows. */
export function checkRegistry(venue: string, chain: { id: number; token: string; decimals: number; escrow: string; permit?: { name: string; version: string } | null | undefined;
  wallet?: { token: string; decimals: number } | null | undefined }, manifest: DeploymentManifest = ESCROW_DEPLOYMENTS) {
  const known = CHAINS[venue], { permit, wallet } = chain;
  insist(known && known.id === chain.id && same(known.token, chain.token) && known.decimals === chain.decimals && isPinnedEscrow(venue, chain.escrow, manifest)
    && (permit === undefined || (permit === null ? known.permit === undefined : permit.name === known.permit && permit.version === known.version))
    && (!wallet || same(wallet.token, known.walletToken) && wallet.decimals === known.decimals), "API deployment differs from the reviewed deployment");
}
export function checkDeadline(value: unknown, seconds: number, now = Date.now() / 1000) {
  const at = Number(uint(value));
  insist(at > now && at <= now + seconds + 30, "Signing deadline is expired or too long");
}
export function checkPermit(item: SignItem, venue: string, owner: string, maxSeconds = 600, now = Date.now() / 1000): asserts item is SignItem & { typed_data: Verified<Typed> } {
  checkEscrowTyped(item.typed_data, venue);
  const m = item.typed_data.message;
  insist(item.kind === "permit" && item.typed_data.primaryType === "Permit" && same(item.signer, owner) && same(m.owner, owner) && uint(m.value) === UNLIMITED_ALLOWANCE, "Unexpected token allowance");
  checkDeadline(m.deadline, maxSeconds, now);
}
/** A decimal amount with at most six decimals, in base units of a token with `decimals`. */
export function decimalUnits(value: unknown, decimals: number): bigint {
  insist(typeof value === "string" && /^\d+(\.\d{1,6})?$/.test(value), "Invalid decimal amount");
  const [whole, fraction = ""] = value.split(".");
  return BigInt(required(whole)) * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, "0"));
}
export function decimalsOf(venue: string): number {
  const chain = CHAINS[venue];
  insist(chain, "Unknown venue");
  return chain.decimals;
}
/** One millionth of `venue`'s token: venues carry six decimals at most. */
export const venueStep = (venue: string): bigint => 10n ** BigInt(Math.max(decimalsOf(venue) - 6, 0));
/** `value` rounded up to whole millionths: what `venue` moves for it. */
export function venueUnits(value: bigint, venue: string): bigint {
  const step = venueStep(venue);
  return (value + step - 1n) / step * step;
}
export const sweepMinimum = (venue: string): bigint => 10n ** BigInt(decimalsOf(venue));
/**
 * `dex: "xyz"`: a standard Hyperliquid account's transfer leaves its trade.xyz balance instead of
 * its perps. A unified account's one balance includes trade.xyz.
 */
export type Dex = "xyz" | undefined;
/** The `sourceDex` a Hyperliquid transfer must sign: trade.xyz when asked, else the account mode's perps or spot. */
const sourceDexes = (dex: Dex) => dex === "xyz" ? ["xyz"] : ["", "spot"];
const HYPERLIQUID_DOMAIN = { name: "HyperliquidSignTransaction", version: "1", chainId: 999, verifyingContract: ZERO_ADDRESS };
const HYPERLIQUID_USDC = "USDC:0x6d1e7cde53ba9467b783cb7c530ce054";
/** USDC's HyperCore system address: a `SendAsset` there credits the sender's own HyperEVM address. */
export const HYPERLIQUID_BRIDGE = "0x2000000000000000000000000000000000000000";
const POLYMARKET_WITHDRAW_DOMAIN = { name: "Polymarket", version: "1", chainId: 137, verifyingContract: "0xdca4af75705dbb50f62437045aff9921947917d2" };
const POLYMARKET_OP_DOMAIN = { name: "Polymarket", version: "1", chainId: 137 };
/** Aster refuses a withdrawal to Ethereum signed at BSC's chain id as an invalid signature. */
const asterWithdrawDomain = (chainId: number) => ({ name: "Aster", version: "1", chainId, verifyingContract: ZERO_ADDRESS });
/** A HyperCore system address: `0x20`, then zeros up to a token index in its last five hex digits, or HYPE's `0x2222…`. Funds sent there are bridged, never credited to an account. */
const isHyperliquidSystem = (account: string) => /^0x20{34}/i.test(account) || /^0x(22){20}$/i.test(account);
/** `units` of a token with `decimals` as the decimal text venues sign, six decimals at most, exactly: `"5"`, `"5.25"`. */
export function decimalText(units: bigint, decimals: number): string {
  const unit = 10n ** BigInt(decimals), step = 10n ** BigInt(Math.max(decimals - 6, 0));
  insist(units >= 0n && units % step === 0n, "Invalid decimal amount");
  const fraction = (units % unit).toString().padStart(decimals, "0").replace(/0+$/, "");
  return fraction ? `${units / unit}.${fraction}` : String(units / unit);
}
/**
 * A venue's own transfer out of an account, read from what its owner signs. `withdrawal` leaves the
 * venue onto `chainId`; `send` pays another account of the same venue.
 */
export type VenueTransfer = {
  venue: "hyperliquid" | "polymarket" | "aster";
  kind: "withdrawal" | "send";
  /** The account paying, when the payload names it: a Hyperliquid transfer's is its signer. */
  account?: `0x${string}`;
  /** Who receives, when the payload names it: a Hyperliquid withdrawal pays its signer's own HyperEVM address. */
  recipient?: `0x${string}`;
  /** A withdrawal's chain id. */
  chainId?: number;
  /** Base units that arrive. */
  amount: bigint;
  /** Base units that leave the account: Aster adds its fee. */
  cost: bigint;
  /** A Hyperliquid transfer's `sourceDex`: `""` perps, `spot` a unified account, `xyz` a standard account's trade.xyz. */
  sourceDex?: string;
  /** An Aster send's `clientTranId`: Aster moves nothing more for a repeated one. */
  id?: string;
  /** Unix seconds, from the venue's own unit. */
  signedAt: number;
};
/**
 * Reads a withdrawal or send out of an account on `venue` from its typed data, refusing any field,
 * domain, token or chain the venue's own transfer does not carry. It judges no recipient, amount or
 * time: the caller compares them with what it asked for.
 */
/** An internal transfer's `op` arguments, each a string. */
const OP_ARGS = ["account", "token", "amount", "to"] as const;
/** An Aster `clientTranId` the builders write: letters and digits, 64 at most. */
const CLIENT_ID = /^[0-9A-Za-z]{1,64}$/;
export function readVenueTransfer(typed: TransferTyped, venue: string): VenueTransfer {
  if (isOpTyped(typed) || venue === "polymarket") insist(venue === "polymarket", differs("primaryType"));
  checkTypes(typed);
  if (isOpTyped(typed)) {
    const m = typed.message, d = typed.domain;
    insist(d.name === "Polymarket" && d.version === "1" && d.chainId === 137 && !("verifyingContract" in d), differs("domain"));
    const op: Record<string, unknown> = typed.op, args: Record<string, unknown> = typed.op.args;
    insist(Object.keys(op).length === 2 && op.type === "internalTransfer" && Object.keys(args).length === 4 && OP_ARGS.every(name => typeof args[name] === "string"), differs("op"));
    const { account, token, amount: sent, to } = typed.op.args;
    insist(same(token, required(CHAINS.polymarket).token), differs("token"));
    insist(m.data === opHash("internalTransfer", [account, token, sent, to]), differs("data"));
    insist(uint(m.salt) <= 0xffffffffffffffffn, differs("salt"));
    const amount = decimalUnits(sent, decimalsOf(venue));
    insist(amount > 0n, differs("amount"));
    return { venue: "polymarket", kind: "send", account: address(account), recipient: address(to), amount, cost: amount, signedAt: Number(uint(m.ts)) / 1000 };
  }
  const m = typed.message, d = typed.domain;
  if (venue === "hyperliquid") {
    insist(typed.primaryType === "HyperliquidTransaction:SendAsset", differs("primaryType"));
    insist(d.name === HYPERLIQUID_DOMAIN.name && d.version === "1" && d.chainId === HYPERLIQUID_DOMAIN.chainId && same(d.verifyingContract, ZERO_ADDRESS), differs("domain"));
    insist(m.hyperliquidChain === "Mainnet", differs("hyperliquidChain"));
    insist(m.token === HYPERLIQUID_USDC, differs("token"));
    insist(m.fromSubAccount === "", differs("fromSubAccount"));
    insist(["", "spot", "xyz"].includes(String(m.sourceDex)), differs("sourceDex"));
    const amount = decimalUnits(m.amount, decimalsOf(venue));
    insist(amount > 0n, differs("amount"));
    const common = { venue: "hyperliquid", amount, cost: amount, sourceDex: String(m.sourceDex), signedAt: Number(uint(m.nonce)) / 1000 } as const;
    if (same(m.destination, HYPERLIQUID_BRIDGE) && m.destinationDex === "spot") return { ...common, kind: "withdrawal", chainId: HYPERLIQUID_DOMAIN.chainId };
    insist(typeof m.destination === "string" && /^0x[0-9a-f]{40}$/.test(m.destination) && !isHyperliquidSystem(m.destination), differs("destination"));
    insist(["", "spot"].includes(String(m.destinationDex)), differs("destinationDex"));
    return { ...common, kind: "send", recipient: address(m.destination) };
  }
  if (venue === "polymarket") {
    insist(typed.primaryType === "Withdraw", differs("primaryType"));
    insist(d.name === POLYMARKET_WITHDRAW_DOMAIN.name && d.version === "1" && d.chainId === POLYMARKET_WITHDRAW_DOMAIN.chainId && same(d.verifyingContract, POLYMARKET_WITHDRAW_DOMAIN.verifyingContract), differs("domain"));
    insist(same(m.token, required(CHAINS.polymarket).token), differs("token"));
    insist(uint(m.fee) === 0n, differs("fee"));
    insist(uint(m.salt) <= 0xffffffffffffffffn, differs("salt"));
    const amount = uint(m.amount);
    insist(amount > 0n, differs("amount"));
    return { venue: "polymarket", kind: "withdrawal", account: address(m.account), recipient: address(m.to), chainId: POLYMARKET_WITHDRAW_DOMAIN.chainId, amount, cost: amount, signedAt: Number(uint(m.ts)) };
  }
  insist(venue === "aster", differs("venue"));
  if (typed.primaryType === "Message") {
    const transfer = asterTransfer(typed);
    insist(transfer.amount > 0n, differs("amount"));
    insist(CLIENT_ID.test(transfer.id), differs("clientTranId"));
    return { venue: "aster", kind: "send", account: transfer.user, recipient: transfer.to, amount: transfer.amount, cost: transfer.amount, id: transfer.id, signedAt: transfer.nonce };
  }
  // Aster takes the fee out of the signed amount: `amount` is what arrives on the chosen chain.
  insist(typed.primaryType === "Action", differs("primaryType"));
  const chain = Object.entries(ASTER_WITHDRAW_CHAINS).find(([, name]) => name === m["destination Chain"]);
  insist(chain, differs("destination Chain"));
  insist(d.name === "Aster" && d.version === "1" && d.chainId === Number(chain[0]) && same(d.verifyingContract, ZERO_ADDRESS), differs("domain"));
  insist(m.type === "Withdraw", differs("type"));
  insist(m.token === "USDT", differs("token"));
  insist(m["aster chain"] === "Mainnet", differs("aster chain"));
  const decimals = decimalsOf(venue), fee = decimalUnits(m.fee, decimals), cost = decimalUnits(m.amount, decimals);
  insist(fee <= ASTER_MAX_FEE, differs("fee"));
  insist(cost > fee, differs("amount"));
  const account = address(m.destination);
  return { venue: "aster", kind: "withdrawal", account, recipient: account, chainId: Number(chain[0]), amount: cost - fee, cost, signedAt: Number(uint(m.nonce)) / 1_000_000 };
}
/** Typed data under `domain`, with `primaryType`'s schema. */
const typedIn = (domain: Typed["domain"], primaryType: string, message: Record<string, unknown>): Typed =>
  ({ types: { EIP712Domain, ...required(schemas[primaryType]) }, primaryType, domain, message });
/**
 * Hyperliquid's `SendAsset` of USDC from an account's main balance: to `recipient`, another
 * account, or without one to the signer's own HyperEVM address. `nonce` in milliseconds, its
 * `sourceDex` `""` perps, `spot` a unified account, `xyz` a standard account's trade.xyz.
 */
export function hyperliquidSendAsset(terms: { amount: bigint; nonce: number; sourceDex: string; recipient?: string | undefined }): Typed {
  insist(terms.amount > 0n && Number.isSafeInteger(terms.nonce) && terms.nonce > 0, "Invalid send");
  insist(["", "spot", "xyz"].includes(terms.sourceDex), differs("sourceDex"));
  insist(terms.recipient === undefined || isAddress(terms.recipient) && !isHyperliquidSystem(terms.recipient), differs("recipient"));
  return typedIn(HYPERLIQUID_DOMAIN, "HyperliquidTransaction:SendAsset", {
    hyperliquidChain: "Mainnet", destination: terms.recipient?.toLowerCase() ?? HYPERLIQUID_BRIDGE, sourceDex: terms.sourceDex, destinationDex: terms.recipient ? "" : "spot",
    token: HYPERLIQUID_USDC, amount: decimalText(terms.amount, decimalsOf("hyperliquid")), fromSubAccount: "", nonce: terms.nonce,
  });
}
/** Polymarket's withdrawal of `amount` pUSD from `account`'s Perps margin to `recipient` on Polygon, without fee; `ts` in seconds. */
export function polymarketWithdrawal(terms: { account: string; recipient: string; amount: bigint; salt: number; ts: number }): Typed {
  insist(terms.amount > 0n && Number.isSafeInteger(terms.salt) && terms.salt >= 0 && Number.isSafeInteger(terms.ts) && terms.ts > 0, "Invalid withdrawal");
  return typedIn(POLYMARKET_WITHDRAW_DOMAIN, "Withdraw", {
    account: checksummed(terms.account), token: checksummed(required(CHAINS.polymarket).token), amount: terms.amount.toString(), fee: "0", to: checksummed(terms.recipient), salt: terms.salt, ts: terms.ts,
  });
}
/** Polymarket's internal transfer of `amount` pUSD from `account` to `recipient`'s Perps account; `ts` in milliseconds. */
export function polymarketSend(terms: { account: string; recipient: string; amount: bigint; salt: number; ts: number }): OpTyped {
  insist(terms.amount > 0n && Number.isSafeInteger(terms.salt) && terms.salt >= 0 && Number.isSafeInteger(terms.ts) && terms.ts > 0, "Invalid send");
  const args = { account: checksummed(terms.account), token: checksummed(required(CHAINS.polymarket).token), amount: decimalText(terms.amount, decimalsOf("polymarket")), to: checksummed(terms.recipient) };
  return {
    types: { EIP712Domain: OpDomain, ...required(schemas.Op) }, primaryType: "Op", domain: POLYMARKET_OP_DOMAIN,
    message: { data: opHash("internalTransfer", [args.account, args.token, args.amount, args.to]), salt: terms.salt, ts: terms.ts },
    op: { type: "internalTransfer", args },
  };
}
/**
 * Aster's withdrawal from `account` to its own address on `chainId` (BSC, Arbitrum or Ethereum):
 * `amount` arrives, `fee` on top, both whole millionths of USDT. `nonce`: microseconds, 16 digits.
 * Aster relays it in `asterWithdrawalEnvelope`, which the account signs second.
 */
export function asterWithdrawal(terms: { account: string; chainId: number; amount: bigint; fee: bigint; nonce: string }): Typed {
  const chain = ASTER_WITHDRAW_CHAINS[terms.chainId];
  insist(chain, differs("destination Chain"));
  insist(terms.amount > 0n && terms.fee >= 0n && terms.fee <= ASTER_MAX_FEE, "Invalid withdrawal");
  insist(/^\d{16}$/.test(terms.nonce), "Invalid nonce");
  const decimals = decimalsOf("aster");
  return typedIn(asterWithdrawDomain(terms.chainId), "Action", {
    type: "Withdraw", destination: address(terms.account).toLowerCase(), "destination Chain": chain, token: "USDT",
    amount: decimalText(terms.amount + terms.fee, decimals), fee: decimalText(terms.fee, decimals), nonce: terms.nonce, "aster chain": "Mainnet",
  });
}
/** Aster's transfer of `amount` USDT, whole millionths, from `account`'s Spot wallet to `recipient`'s, under `id`; `nonce`: microseconds, 16 digits. */
export function asterSend(terms: { account: string; recipient: string; amount: bigint; id: string; nonce: string }): Typed {
  insist(terms.amount > 0n && CLIENT_ID.test(terms.id), "Invalid send");
  insist(/^\d{16}$/.test(terms.nonce), "Invalid nonce");
  const msg = `asset=USDT&amount=${decimalText(terms.amount, decimalsOf("aster"))}&toAddress=${checksummed(terms.recipient)}&clientTranId=${terms.id}&nonce=${terms.nonce}&user=${checksummed(terms.account)}`;
  return asterRequest(msg, ASTER_TRANSFER_CHAIN_ID);
}
const STALE = { withdrawal: "Stale withdrawal", send: "Stale transfer" } as const;
/** `transfer` was signed within a minute of `now`, in the unit the venue names it. */
function checkFresh(transfer: VenueTransfer, now: number) {
  const unit = transfer.venue === "polymarket" ? "timestamp" : "nonce";
  insist(Math.abs(transfer.signedAt - now) <= 60, `${STALE[transfer.kind]} ${unit}`);
}
/** `asterChain`: the chain id an Aster withdrawal was asked to go to, BSC by default. */
export function checkWithdrawal(typed: Typed, venue: string, signer: string, destination: string, amount: bigint, now = Date.now() / 1000, dex?: Dex, asterChain = ASTER_CHAIN_ID): asserts typed is Verified<Typed> {
  insist(amount > 0n, differs("amount"));
  insist(venue === "hyperliquid" || !dex, differs("venue"));
  const transfer = readVenueTransfer(typed, venue);
  insist(transfer.kind === "withdrawal", differs(venue === "hyperliquid" ? "destination" : "primaryType"));
  insist(transfer.account === undefined || same(transfer.account, signer), differs(venue === "aster" ? "destination" : "account"));
  if (venue === "polymarket") insist(same(transfer.recipient, destination), differs("to"));
  else insist(same(destination, signer), differs("destination"));
  if (venue === "hyperliquid") insist(sourceDexes(dex).includes(String(transfer.sourceDex)), differs("sourceDex"));
  if (venue === "aster") insist(transfer.chainId === asterChain, differs("destination Chain"));
  insist(transfer.amount === amount, differs("amount"));
  checkFresh(transfer, now);
}
/** MessagePack of `[name, [args…]]` for strings shorter than 256 bytes and at most 15 arguments: the only shape a Polymarket internal transfer hashes. */
function msgpack(name: string, args: string[]): Uint8Array {
  const bytes: number[] = [0x92];
  const text = (value: string) => {
    const encoded = new TextEncoder().encode(value);
    insist(encoded.length < 256, "Unexpected operation");
    bytes.push(...(encoded.length < 32 ? [0xa0 | encoded.length] : [0xd9, encoded.length]), ...encoded);
  };
  text(name);
  insist(args.length < 16, "Unexpected operation");
  bytes.push(0x90 | args.length);
  args.forEach(text);
  return Uint8Array.from(bytes);
}
/** A Polymarket operation's `data`: keccak256 of its MessagePack, over the exact strings sent. */
export const opHash = (name: string, args: string[]): string => `0x${toHex(keccak_256(msgpack(name, args)))}`;
/**
 * Checks a send to `recipient`, another account on the same venue, against the requested amount
 * at `now` seconds; on Hyperliquid, from trade.xyz with `dex`. A Polymarket wallet shows only the
 * operation's hash: it is rebuilt here from `op`, whose terms are checked.
 */
export function checkSend(typed: TransferTyped, venue: string, signer: string, recipient: string, amount: bigint, now = Date.now() / 1000, dex?: Dex): asserts typed is Verified<TransferTyped> {
  insist(amount > 0n, differs("amount"));
  insist(!same(recipient, signer), differs("recipient"));
  insist(venue === "hyperliquid" || !dex, differs("venue"));
  const transfer = readVenueTransfer(typed, venue);
  insist(transfer.kind === "send", differs(venue === "hyperliquid" ? "destination" : "primaryType"));
  insist(transfer.account === undefined || same(transfer.account, signer), differs(venue === "aster" ? "user" : "account"));
  insist(same(transfer.recipient, recipient), differs(venue === "hyperliquid" ? "destination" : venue === "aster" ? "toAddress" : "to"));
  if (venue === "hyperliquid") insist(sourceDexes(dex).includes(String(transfer.sourceDex)), differs("sourceDex"));
  // A send's own id: an `s` and 32 lowercase hex digits, never a fill's or a margin move's.
  if (venue === "aster") insist(/^s[0-9a-f]{32}$/.test(String(transfer.id)), differs("clientTranId"));
  insist(transfer.amount === (venue === "aster" ? venueUnits(amount, venue) : amount), differs("amount"));
  checkFresh(transfer, now);
}
/** `now` is Unix time in seconds. */
export function checkTransfer(typed: TransferTyped, venue: string, signer: string, destination: string, amount: bigint, send: boolean, now?: number, dex?: Dex, asterChain?: number): asserts typed is Verified<TransferTyped> {
  if (send) checkSend(typed, venue, signer, destination, amount, now, dex);
  else if (isOpTyped(typed)) throw new Error("Unsupported signing request");
  else checkWithdrawal(typed, venue, signer, destination, amount, now, dex, asterChain);
}
/** When a withdrawal or send was signed, in seconds, from each venue's own unit. */
export function signedAt(typed: TransferTyped): number {
  if (isOpTyped(typed)) return typed.message.ts / 1000;
  const m = typed.message;
  switch (typed.primaryType) {
    case "HyperliquidTransaction:SendAsset": return Number(m.nonce) / 1000;
    case "Action": return Number(m.nonce) / 1_000_000;
    case "Message": return asterTransfer(typed).nonce;
    default: return Number(m.ts);
  }
}
/** What a venue withdrawal moves out of the margin for `amount` to arrive: Aster adds its fee. */
export function withdrawalCost(venue: string, typed: Typed): bigint {
  const m = typed.message;
  if (venue === "hyperliquid") return decimalUnits(m.amount, decimalsOf(venue));
  if (venue === "aster") return decimalUnits(m.amount, decimalsOf(venue)) - decimalUnits(m.fee, decimalsOf(venue));
  return uint(m.amount);
}
/** EIP-55: `account` with the case its keccak hash gives, as Aster writes addresses in a request. */
function checksummed(account: string): string {
  const lower = address(account).slice(2).toLowerCase();
  const hash = toHex(keccak_256(new TextEncoder().encode(lower)));
  return `0x${[...lower].map((char, i) => parseInt(required(hash[i]), 16) >= 8 ? char.toUpperCase() : char).join("")}`;
}
/** r ‖ s ‖ v in lowercase hex, v 27 or 28: the one spelling the server relays a signature in. */
function canonicalSignature(signature: string): string {
  const bytes = hex(signature).toLowerCase();
  insist(bytes.length === 132, "Unexpected signature");
  const v = parseInt(bytes.slice(130), 16);
  insist([0, 1, 27, 28].includes(v), "Unexpected signature");
  return `${bytes.slice(0, 130)}${(v < 27 ? v + 27 : v).toString(16)}`;
}
/**
 * The envelope Aster relays a checked withdrawal in, for its account to sign second: `Message{msg}` at the
 * withdrawal's chain id, `msg` that chain and the fields with its `signature`, `signatureChainId` (that chain
 * again, the id its `Action` is signed at), then `nonce`
 * (microseconds, now: Aster takes it within a minute) and the account as both `user` and `signer`.
 */
export function asterWithdrawalEnvelope(typed: Typed, signature: string, nonce: string): Typed {
  const m = typed.message;
  const chainId = asterWithdrawalChain(typed);
  const account = checksummed(String(m.destination));
  insist(/^\d{16}$/.test(nonce), "Unexpected envelope nonce");
  const msg = [["chainId", chainId], ["asset", m.token], ["amount", m.amount], ["fee", m.fee], ["receiver", account], ["userNonce", m.nonce],
    ["userSignature", canonicalSignature(signature)], ["signatureChainId", chainId], ["nonce", nonce], ["user", account], ["signer", account]]
    .map(([name, value]) => `${String(name)}=${String(value)}`).join("&");
  return asterRequest(msg, chainId);
}
/** The chain id of the chain an Aster withdrawal names in `destination Chain`: the id it and its envelope are signed at. */
export function asterWithdrawalChain(typed: Typed): number {
  const chain = required(Object.entries(ASTER_WITHDRAW_CHAINS).find(([, name]) => name === typed.message["destination Chain"]), "Unknown Aster withdrawal chain");
  return Number(chain[0]);
}
export type AsterChallenge = { message: string; nonce: string; expires_at: string; typed_data?: Typed | undefined };
/** `Message{msg}` in Aster's signing domain at `chainId`: its transfers' chain, BSC's for agent approvals, a withdrawal's own chain for its envelope. */
export const asterRequest = (msg: string, chainId: number): Typed => ({
  types: { EIP712Domain, ...schemas.Message }, primaryType: "Message",
  domain: { name: "AsterSignTransaction", version: "1", chainId, verifyingContract: ZERO_ADDRESS }, message: { msg },
});
export function checkAsterRequest(typed: Typed, chainId: number): asserts typed is Verified<Typed> {
  checkTypes(typed);
  const d = typed.domain;
  insist(typed.primaryType === "Message" && d.name === "AsterSignTransaction" && d.version === "1" && d.chainId === chainId && same(d.verifyingContract, ZERO_ADDRESS) && typeof typed.message.msg === "string", "Unexpected Aster request");
}
function asterMessage(typed: Typed, chainId: number): string {
  checkAsterRequest(typed, chainId);
  return String(typed.message.msg);
}
function asterFields(msg: string, names: string[], message: string): string[] {
  const pairs = msg.split("&").map(pair => pair.split("="));
  insist(pairs.length === names.length && pairs.every((pair, index) => pair.length === 2 && pair[0] === names[index]), message);
  return pairs.map(pair => required(pair[1]));
}
const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
/** Public IPs only: at most eight, with ranges no wider than IPv4 /24 or IPv6 /64. Reject aliases and embedded addresses. */
function narrowAddresses(list: string): boolean {
  const entries = list.split(/[ ,]/);
  return entries.length <= 8 && entries.every(entry => {
    const [host = "", prefix, ...rest] = entry.split("/");
    if (rest.length || prefix !== undefined && !/^(0|[1-9]\d{0,2})$/.test(prefix)) return false;
    const width = prefix === undefined ? null : Number(prefix);
    if (IPV4.test(host)) {
      const first = Number(host.split(".")[0]);
      return first >= 1 && first <= 223 && (width === null || width >= 24 && width <= 32);
    }
    const halves = host.split("::"), groups = halves.flatMap(half => half === "" ? [] : half.split(":"));
    const first = parseInt(host.split(":")[0] ?? "", 16);
    return halves.length <= 2 && groups.every(group => /^[0-9a-f]{1,4}$/i.test(group)) && (halves.length === 2 ? groups.length < 8 : groups.length === 8)
      && first >= 0x2000 && first <= 0x3fff && (width === null || width >= 64 && width <= 128);
  });
}
/** Trade-only Aster approval for one year on BSC. Pin `agentName` to avoid revoking another environment's agent. */
export function checkAsterApproval(challenge: AsterChallenge, address: string, now = Date.now(), agentName?: string): asserts challenge is AsterChallenge & { typed_data: Verified<Typed> } {
  insist(challenge.typed_data, "Missing agent approval");
  const msg = asterMessage(challenge.typed_data, ASTER_CHAIN_ID);
  const names = ["user", "nonce", "agentName", "agentAddress", "expired", "signatureChainId", "canSpotTrade", "canPerpTrade", "canWithdraw"];
  const whitelisted = msg.split("&").length > names.length;
  const [user, nonce, name, agent, expired, chain, spot, perp, withdraw, ips] = asterFields(msg, whitelisted ? [...names, "ipWhitelist"] : names, "Unexpected agent approval");
  insist(msg === challenge.message, "Unexpected agent approval");
  insist(same(user, address), "The approval names another account");
  insist(nonce === challenge.nonce && /^\d{16}$/.test(nonce) && Math.abs(Number(nonce) / 1_000_000 - now / 1000) <= 60, "Stale agent approval");
  insist(ASTER_AGENT_NAMES.includes(required(name)) && (agentName === undefined || name === agentName) && isAddress(agent) && !same(agent, address), "Unexpected agent");
  insist(BigInt(required(expired)) === BigInt(nonce) / 1000n + BigInt(ASTER_APPROVAL_DAYS) * 86_400_000n, "Unexpected approval expiry");
  insist(chain === String(ASTER_CHAIN_ID) && spot === "false" && perp === "true" && withdraw === "false" && ips !== "", "The agent may only move margin to Spot");
  insist(ips === undefined || narrowAddresses(ips), "The agent may be used from too many addresses, or too wide a range");
}
export function asterTransfer(typed: Typed) {
  const msg = asterMessage(typed, ASTER_TRANSFER_CHAIN_ID);
  const [asset, amount, to, id, nonce, user] = asterFields(msg, ["asset", "amount", "toAddress", "clientTranId", "nonce", "user"], "Unexpected Aster transfer");
  insist(asset === "USDT" && /^\d{16}$/.test(required(nonce)), "Unexpected Aster transfer");
  return { msg, amount: decimalUnits(amount, ASTER_DECIMALS), to: address(to), id: required(id), nonce: Number(nonce) / 1_000_000, user: address(user) };
}
/** The id a fill's Aster transfer carries: its UUID without dashes, 32 lowercase hex digits. A repeated request with it moves nothing more. */
export const asterClientId = (fillId: string) => fillId.replaceAll("-", "").toLowerCase();
/** Base units of USDT as Aster takes them: a decimal amount of six decimals at most, rounded up, so the recipient never gets less. */
export const asterAmount = (units: bigint): string => {
  const rounded = venueUnits(units, "aster"), unit = 10n ** BigInt(ASTER_DECIMALS);
  const fraction = (rounded % unit).toString().padStart(ASTER_DECIMALS, "0").replace(/0+$/, "");
  return fraction ? `${rounded / unit}.${fraction}` : String(rounded / unit);
};
/** The transfer pays `amount_in`, as Aster carries it in six decimals rounded up, from `payer` to the maker's `recipient`, under the fill id. */
export function checkAsterTransfer(transfer: ReturnType<typeof asterTransfer>, fill: { id: string; amount_in: string; payer: string; maker_recipient: string }) {
  const owed = BigInt(fill.amount_in);
  insist(transfer.amount >= owed && transfer.amount < owed + venueStep("aster") && same(transfer.to, fill.maker_recipient) && same(transfer.user, fill.payer) && transfer.id === asterClientId(fill.id), "The Aster transfer differs from the take");
}
export type QuoteIntent = { venue: string; recipient: string; supply: string; receive: string; min_fill: string };
type QuoteOrder = { id: string; venue: string; owner_address: string; quote_signer: string };
export type PreparedQuote = { draft_id: string; sequence: number; valid_until: number; quote_size: string; expires_at: number; quotes: QuoteIntent[]; to_sign: SignItem[] };
export function checkPreparedQuote(prepared: PreparedQuote, order: QuoteOrder & { last_sequence: number }, quotes: QuoteIntent[], validUntil: number, size: string): asserts prepared is PreparedQuote & { to_sign: Verified<SignItem[]> } {
  insist(quotes.length > 0, differs("quotes"));
  insist(prepared.valid_until === validUntil, differs("valid_until"));
  insist(prepared.quote_size === size, differs("quote_size"));
  insist(prepared.expires_at === validUntil + MAKER_TIMEOUT_SECONDS + 1, differs("expires_at"));
  insist(Number.isSafeInteger(prepared.sequence) && prepared.sequence > order.last_sequence, differs("sequence"));
  insist(prepared.to_sign.length === 1, differs("to_sign"));
  insist(prepared.quotes.length === quotes.length, differs("quotes"));
  quotes.forEach((quote, index) => {
    const received = required(prepared.quotes[index]);
    insist(received.venue === quote.venue, differs(`quotes[${index}].venue`));
    insist(same(received.recipient, quote.recipient), differs(`quotes[${index}].recipient`));
    insist(received.supply === quote.supply, differs(`quotes[${index}].supply`));
    insist(received.receive === quote.receive, differs(`quotes[${index}].receive`));
    insist(received.min_fill === quote.min_fill, differs(`quotes[${index}].min_fill`));
  });
  checkSignedQuote(required(prepared.to_sign[0]), order, quotes, prepared.sequence, prepared.expires_at);
}
/** The entire replacement set is reviewed, in order: no extra route, recipient or amount may be
 * added, and each position is the quote index a fill names. */
export function checkSignedQuote(item: SignItem, order: QuoteOrder, requested: QuoteIntent[], sequence: number, expires: number) {
  checkEscrowTyped(item.typed_data, order.venue);
  const m = item.typed_data.message;
  const quotes = array(m.quotes).map(record);
  insist(item.kind === "quote_set", differs("kind"));
  insist(item.typed_data.primaryType === "QuoteSet", differs("primaryType"));
  insist(same(item.signer, order.quote_signer), differs("signer"));
  insist(same(m.owner, order.owner_address), differs("owner"));
  insist(same(m.offerId, order.id), differs("offerId"));
  insist(uint(m.sequence) === BigInt(sequence), differs("sequence"));
  insist(uint(m.expiresAt) === BigInt(expires), differs("expiresAt"));
  insist(requested.length > 0 && quotes.length === requested.length, differs("quotes"));
  for (const [index, expected] of requested.entries()) {
    const q = required(quotes[index]), chain = CHAINS[expected.venue];
    const field = (name: string) => differs(`quotes[${index}].${name}`);
    insist(chain && q.venue === expected.venue && expected.venue !== order.venue, field("venue"));
    insist(Object.keys(q).length === quote.length, field("fields"));
    insist(uint(q.chainId) === BigInt(chain.id), field("chainId"));
    insist(same(q.token, chain.token), field("token"));
    insist(same(q.recipient, expected.recipient), field("recipient"));
    insist(uint(q.supply) === BigInt(expected.supply) && uint(q.supply) > 0n, field("supply"));
    insist(uint(q.receive) === BigInt(expected.receive) && uint(q.receive) > 0n, field("receive"));
    insist(uint(q.minFill) === BigInt(expected.min_fill) && uint(q.minFill) <= uint(q.supply), field("minFill"));
  }
}
export function checkCloseOrders(items: SignItem[], ids: string[], master: string): asserts items is Verified<SignItem[]> {
  insist(items.length === 1, differs("to_sign"));
  const item = required(items[0]), m = item.typed_data.message;
  // CloseOrders is an off-chain operator authorization in the HyperEVM domain.
  checkEscrowTyped(item.typed_data, "hyperliquid");
  const orders = array(m.orders);
  insist(item.kind === "close_orders", differs("kind"));
  insist(item.typed_data.primaryType === "CloseOrders", differs("primaryType"));
  insist(same(item.signer, master), differs("signer"));
  insist(same(m.account, master), differs("account"));
  insist(orders.length > 0 && new Set(orders).size === orders.length && orders.every(id => ids.some(asked => same(id, asked))), differs("orders"));
  checkDeadline(m.deadline, 3600);
}
/** SIWE intent pinned to `origin`, tolerating two minutes of local clock skew. */
export function checkLoginChallenge(challenge: { message: string; nonce: string; expires_at: string; address: string }, origin: string, now = Date.now()): void {
  const lines = challenge.message.split("\n");
  const issued = Date.parse(lines[9]?.slice("Issued At: ".length) ?? "");
  const expires = Date.parse(challenge.expires_at);
  insist(lines.length === 11 && lines[0] === `${new URL(origin).host} wants you to sign in with your Ethereum account:` && same(lines[1], challenge.address) && lines[2] === "" && lines[3] === "Sign in to LaMarge." && lines[4] === "" && lines[5] === `URI: ${origin}` && lines[6] === "Version: 1" && lines[7] === "Chain ID: 1" && lines[8] === `Nonce: ${challenge.nonce}` && lines[9]?.startsWith("Issued At: ") && lines[10] === `Expiration Time: ${challenge.expires_at}` && issued <= now + 120_000 && expires > now - 120_000 && expires > issued && expires - issued <= 600_000, "Unexpected sign-in challenge");
}
