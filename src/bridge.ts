import { LaMargeError, wait, type Answer, type Client } from "./client.ts";
import type { components } from "./generated/api.ts";
import { LIGHTER_MAX_TAKER_FEE, lighterAccountOwner, TAKER_API_KEYS, transferMessage } from "./protocol/lighter.ts";
import { CHAINS, differs, insist, same, uint } from "./protocol/protocol.ts";
import { acrossQuotedNow, checkAcrossDeposit } from "./protocol/across.ts";
import { CCTP_PROVIDERS, checkCctpBurn } from "./protocol/cctp.ts";
import { RELAY, bridgeAuthorization, bridgeLighterTransfer, sameRecipient, bridgeExpectation, bridgeSendAsset, bridgeTransactions, checkBridgeNonce, checkBridgeOrder, type Endpoint } from "./protocol/relay.ts";
import { address, array, hex, isRecord, record } from "./protocol/validation.ts";
import { notSent, sendApproval, sendJournalled, signText, signTyped, type BeforeSigning, type Hex, type Signer } from "./signer.ts";
import { exclusive, pinned, type SignatureStore } from "./store.ts";
import { observedRecently } from "./wallet.ts";

export type Bridge = components["schemas"]["Bridge"];
export type MoveRequest = components["schemas"]["MoveRequest"];
type Wallet = { chain_id: number; token: string };

/** The bridge providers this SDK carries out; a move's quote names them, and plans no other. */
export const BRIDGE_PROVIDERS: readonly string[] = ["relay", ...Object.keys(CCTP_PROVIDERS), "across"];
/** Venue origins this SDK bridges from with Relay: Aster through the signer's BSC wallet, Lighter by a transfer to Relay. */
export const BRIDGE_ORIGINS: readonly string[] = ["relay_from_aster", "relay_from_lighter"];

/** Wallet chains without a LaMarge venue this SDK bridges from and to, with any provider. */
export const WALLET_CHAINS: readonly string[] = ["from_base", "from_ethereum", "to_base", "to_ethereum"];

/** `providers` in `BRIDGE_PROVIDERS`' order, each once; throws on one this SDK does not carry out. */
export function narrowing(providers: readonly string[]): string[] {
  insist(providers.every(provider => BRIDGE_PROVIDERS.includes(provider)), "Unsupported bridge provider");
  return BRIDGE_PROVIDERS.filter(provider => providers.includes(provider));
}

/** A move quote's `providers`: `narrowed`, else all, plus the venue origins when Relay is among them and the wallet chains. */
export function providersQuery(narrowed: readonly string[] | undefined): string {
  const named = narrowed ?? BRIDGE_PROVIDERS;
  return [...named, ...named.includes("relay") ? BRIDGE_ORIGINS : [], ...named.length ? WALLET_CHAINS : []].join(",");
}

export interface BridgeInput {
  /** The move's terms as created: the order is checked against them, never against the API's copy. */
  terms: MoveRequest;
  /** Persist it before the first call: the same id finds the same bridge again. */
  client_bridge_id: string;
  /** In the origin token's base units. */
  amount_in: string;
  /** Bridge from the payer's wallet on the origin chain instead of the origin. */
  from_wallet?: Wallet | null | undefined;
  /** `relay` (default), `cctp_fast` or `cctp_standard` from a USDC wallet, or `across` from a USDC or Polygon pUSD wallet. */
  provider?: string | undefined;
  /** In the origin token: the venue withdrawal's fee on top of `amount_in`, or Lighter's transfer fee. The floor covers it. */
  origin_fee?: string | undefined;
}

export interface BridgeOptions {
  store: SignatureStore;
  beforeSigning?: BeforeSigning | undefined;
  signal?: AbortSignal | undefined;
  now?: (() => number) | undefined;
  /** To a Lighter account: the address Lighter must show owning it; the signer by default. */
  lighterOwner?: string | undefined;
}

/** The move cannot go on yet: run it again later with the same request and store. */
export class MovePending extends Error {
  override readonly name = "MovePending";
  constructor(readonly moveId: string, readonly reason: "payment" | "withdrawal" | "bridge" | "route", options?: ErrorOptions) {
    super(reason === "payment" ? "LaMarge's payment not executed yet" : reason === "withdrawal" ? "Funds not in the wallet yet"
      : reason === "route" ? "The route's second take cannot meet the move's floor yet" : "Bridge not settled yet", options);
  }
}

const FINAL = new Set(["completed", "refunded", "stuck", "failed", "expired"]);
/** Final with nothing debited. */
const DEAD = new Set(["failed", "expired"]);

export const sameEndpoint = (a: Endpoint, b: Endpoint) =>
  a.venue === b.venue && (a.venue !== "wallet" || a.chain_id === b.chain_id && same(a.token, b.token));
/** A refusal the API answered: nothing was created. */
export const answered = (error: unknown): error is LaMargeError => error instanceof LaMargeError && error.code !== "UNKNOWN";
/** A quote still signable: its deadline over 30 seconds away, the server's cutoff for a HyperCore send; for Across, also recent itself. */
export const inTime = (bridge: Bridge, nowMs: number) => {
  const now = Math.floor(nowMs / 1000);
  return uint(bridge.provider === "relay" ? record(bridge.order.data.output).deadline : bridge.order.deadline) > BigInt(now + 30)
    && (bridge.provider !== "across" || acrossQuotedNow(bridge.order.data, now));
};

/** A move's part as journalled: what it takes from the origin or the wallet, and credits to the wallet. Counted until released. */
export type BudgetPart = { ref: string; amount: string; from: "origin" | "wallet"; credit?: string | undefined; released?: true | undefined };
const partsKey = (terms: MoveRequest) => `move:${terms.client_move_id}:parts`;
const budgetLock = (terms: MoveRequest) => `move-budget:${terms.client_move_id}`;
const loadParts = async (store: SignatureStore, terms: MoveRequest): Promise<BudgetPart[]> => array(await store.load(partsKey(terms)) ?? []).map(entry => {
  const part = record(entry);
  return { ref: String(part.ref), amount: String(part.amount), from: part.from === "wallet" ? "wallet" : "origin",
    ...typeof part.credit === "string" ? { credit: part.credit } : {}, ...part.released === true ? { released: true } : {} };
});

/** Counts a new part against the move's `amount_in` and wallet credit; one already counted is left as is. */
export function reservePart(store: SignatureStore, terms: MoveRequest, part: BudgetPart): Promise<void> {
  return exclusive(store, budgetLock(terms), async () => {
    const known = await loadParts(store, terms);
    if (known.some(entry => entry.ref === part.ref)) return;
    const parts = [...known, part];
    const total = (from: BudgetPart["from"]) => parts.filter(entry => entry.from === from && !entry.released).reduce((sum, entry) => sum + BigInt(entry.amount), 0n);
    const credit = parts.reduce((sum, entry) => sum + BigInt(entry.credit ?? 0), 0n);
    insist(total("origin") <= uint(terms.amount_in) && total("wallet") <= credit, "The move's parts would exceed its amount_in");
    await store.save(partsKey(terms), parts);
  });
}

/** The amount part `ref` was counted with, if it was. */
export const countedPart = async (store: SignatureStore, terms: MoveRequest, ref: string) => (await loadParts(store, terms)).find(entry => entry.ref === ref)?.amount;

/** Records what a part's state shows; null forgets a part never created. */
export function amendPart(store: SignatureStore, terms: MoveRequest, ref: string, patch: Partial<BudgetPart> | null): Promise<void> {
  return exclusive(store, budgetLock(terms), async () => {
    const parts = await loadParts(store, terms);
    await store.save(partsKey(terms), patch ? parts.map(entry => entry.ref === ref ? { ...entry, ...patch } : entry) : parts.filter(entry => entry.ref !== ref));
  });
}

/**
 * Creates or resumes an external bridge of `amount_in` for move `moveId`, checks its order against `terms`, then signs or sends
 * it, journalling each step first. Calling again resubmits stored signatures and never resends a deposit of unknown outcome.
 * `waitForBridge` follows it to its end.
 */
export async function bridge(client: Client, signer: Signer, moveId: string, request: BridgeInput, options: BridgeOptions): Promise<Bridge> {
  const { terms, client_bridge_id, amount_in, from_wallet } = request, provider = request.provider ?? "relay";
  insist(BRIDGE_PROVIDERS.includes(provider), "Unsupported bridge provider");
  const { store, signal, beforeSigning } = options, now = options.now ?? Date.now;
  insist(same(terms.payer, signer.address), "Bridge payer differs from signer");
  const amount = uint(amount_in), originFee = uint(request.origin_fee ?? "0");
  const lighter = terms.from.venue === "lighter" && !from_wallet;
  insist(originFee === 0n || lighter || from_wallet && terms.from.venue !== "wallet", "origin_fee applies only to a bridge from Lighter or from a venue's withdrawal");
  insist(!lighter || originFee <= LIGHTER_MAX_TAKER_FEE, "Lighter's fee on the transfer is above 1 USDC");
  // Lighter must confirm the linked account is the signer's: the order refunds there.
  const payerAccount = lighter ? await linkedLighterAccount(client, signer, options.signal) : undefined;
  const expect = { ...bridgeExpectation(terms, amount, from_wallet, originFee), payerAccount };
  // Base and Ethereum have no venue: the signing names the wallet, and its bridge the chain.
  const venue = expect.from.venue === "wallet" ? Object.keys(CHAINS).find(name => CHAINS[name]?.id === expect.from.chain_id) ?? "wallet" : expect.from.venue;
  const key = `bridge:${moveId}:${client_bridge_id}`;
  return exclusive(store, key, async () => {
    // Relay's is pinned without `provider`, so that older stored requests still match.
    const { provider: _named, origin_fee: _fee, ...pinnedRequest } = request;
    // From Lighter the fee is always sent, 0 included, so that a changed fee is refused rather than taken.
    const named = lighter || originFee !== 0n ? { origin_fee: originFee.toString() } : {};
    await pinned(store, `${key}:request`, { moveId, ...pinnedRequest, from_wallet: from_wallet ?? null, ...provider === "relay" ? {} : { provider }, ...named },
      "Stored bridge request changed");
    const part = { ref: client_bridge_id, amount: amount_in, from: from_wallet ? "wallet" : "origin" } as const;
    await reservePart(store, terms, part);
    /** A CCTP burn or an Across deposit: the one call the payer's wallet sends. */
    let orderId: string | undefined, call: ReturnType<typeof checkAcrossDeposit> | undefined;
    /** This run reported a call's hash: the bridge is not read as debiting nothing until the next run. */
    let reportedCall = false;
    // true once fenced (outcome unknown), the hash once broadcast, false when the wallet refused.
    const sentKey = `${key}:sent`;
    let journal: unknown = await store.load(sentKey);
    const journalSent = async (value: boolean | Hex) => { journal = value; await store.save(sentKey, value); };
    /** A dead bridge certainly debited nothing: Relay's by its state; a call expired, never sent, or reverted with only our hash. */
    const free = (bridge: Bridge) => {
      const sent = journal;
      return provider === "relay" || bridge.state === "expired" || bridge.origin_txs.length === 0 && (sent === undefined || sent === false)
        || bridge.failure === "reverted" && typeof sent === "string" && bridge.origin_txs.length === 1 && same(bridge.origin_txs[0], sent);
    };
    const check = async (bridge: Bridge) => {
      insist(bridge.move_id === moveId && bridge.client_bridge_id === client_bridge_id && bridge.provider === provider && bridge.amount_in === amount_in
        && uint(bridge.origin_fee ?? "0") === originFee && sameEndpoint(bridge.from, expect.from)
        && sameEndpoint(bridge.to, terms.to) && same(bridge.payer, signer.address) && sameRecipient(bridge.recipient, terms.recipient) && uint(bridge.min_out) >= expect.minOut, "Bridge terms changed");
      // A call's deadline is its bridge's expiry.
      if (provider !== "relay") call = provider === "across" ? checkAcrossDeposit(bridge.order.data, expect) : checkCctpBurn(bridge.order.data, expect, provider);
      const id = call?.id ?? checkBridgeOrder(bridge.order.data, expect, 0);
      insist(same(id, bridge.order.id), differs("order id"));
      await pinned(store, `${key}:identity`, { id: bridge.id, order: id, nonce: bridge.nonce }, "Bridge identity changed");
      if (DEAD.has(bridge.state) && free(bridge) && !reportedCall) await amendPart(store, terms, part.ref, { released: true });
      orderId = id;
      return bridge;
    };
    const known: unknown = await store.load(`${key}:identity`);
    let current: Bridge;
    if (known !== undefined) current = await check(await client.call("getBridge", { path: { id: String(record(known).id) }, signal }));
    else {
      try {
        const body = { client_bridge_id, amount_in, ...(from_wallet ? { from_wallet } : {}), ...provider === "relay" ? {} : { provider }, ...named };
        current = await check(await client.call("createBridge", { path: { id: moveId }, body, signal, retry: true }));
      } catch (error) {
        if (answered(error)) await amendPart(store, terms, part.ref, null);
        throw error;
      }
    }
    const path = { id: current.id };
    // Once signed or fenced the bridge may still debit: a failure leaves it pending, except a wallet refusal or a request never made.
    const committed = async <T>(run: () => Promise<T>): Promise<T> => {
      try {
        return await run();
      } catch (error) {
        throw error instanceof MovePending || isRecord(error) && error.code === 4001 || notSent(error) ? error : new MovePending(moveId, "bridge", { cause: error });
      }
    };
    const report = async (body: { tx_hash?: Hex; unsent?: boolean }, retry: boolean) => {
      const answer = await client.call("reportBridgeTransaction", { path, body, signal, retry });
      reportedCall ||= call !== undefined && body.tx_hash !== undefined;
      current = await check(answer);
    };
    /** A call that may have debited keeps its part counted: the move waits, and no other bridge replaces it. */
    const settled = (bridge: Bridge) => {
      if (call && DEAD.has(bridge.state) && (reportedCall || !free(bridge))) throw new MovePending(moveId, "bridge");
      return bridge;
    };
    // A hash journalled but never reported is reported first.
    const journalled = journal;
    if (call && typeof journalled === "string" && !current.origin_txs.some(hash => same(hash, journalled))) await committed(() => report({ tx_hash: hex(journalled) }, true));
    if (FINAL.has(current.state)) return settled(current);
    const read = async () => check(await client.call("getBridge", { path, signal }));
    const sign = (body: { l1_signature: Hex } | { authorization: Hex; send_asset: Hex }) =>
      committed(async () => check(await client.call("signBridge", { path, body, signal, retry: true })));
    const live = () => current.state === "prepared" && inTime(current, now());
    const owned = async () => {
      if (terms.to.venue !== "lighter") return;
      insist(/^\d+$/.test(terms.recipient) && same(await lighterAccountOwner(Number(terms.recipient), signal, client.fetch), options.lighterOwner ?? signer.address),
        "The bridge delivers to another Lighter account than yours");
    };

    if (lighter) {
      const signature = `${key}:l1`;
      // Signed once for its nonce, and submitted again: never signed anew.
      let saved: unknown = await store.load(signature);
      if (saved === undefined) {
        if (!live()) return current;
        await owned();
        const asked = record(current.lighter);
        insist(String(asked.account_index) === payerAccount && TAKER_API_KEYS.includes(Number(asked.api_key_index)), differs("lighter"));
        const message = transferMessage(bridgeLighterTransfer(String(orderId), Number(payerAccount), Number(asked.api_key_index), Number(uint(asked.nonce)), amount, originFee));
        insist(asked.message === message, differs("lighter.message"));
        await beforeSigning?.({ kind: "bridge", step: "sign", venue, bridge: current });
        saved = await signText(signer, message);
        await store.save(signature, saved);
        signal?.throwIfAborted();
      }
      if (current.state !== "prepared") return current;
      return sign({ l1_signature: hex(saved) });
    }

    if (expect.from.venue === "hyperliquid") {
      const signatures = `${key}:signatures`;
      // Each signature is kept as soon as given: a bundle interrupted after the mapping asks only for the send.
      let saved: unknown = await store.load(signatures);
      if (saved === undefined || record(saved).send_asset === undefined) {
        if (!live()) return current;
        await owned();
        const nonce = checkBridgeNonce(current.nonce, now()), mapped = saved !== undefined, send = bridgeSendAsset(amount, nonce, current.source_dex ?? null);
        await beforeSigning?.({ kind: "bridge", step: "sign", venue, bridge: current, ...mapped ? { mapped } : {} });
        const authorization = mapped ? hex(record(saved).authorization) : await signTyped(signer, bridgeAuthorization(String(orderId), signer.address, nonce));
        if (!mapped) await store.save(signatures, { authorization });
        signal?.throwIfAborted();
        saved = { authorization, send_asset: await signTyped(signer, send) };
        await store.save(signatures, saved);
        signal?.throwIfAborted();
      }
      if (current.state !== "prepared") return current;
      return sign({ authorization: hex(record(saved).authorization), send_asset: hex(record(saved).send_asset) });
    }

    const sent = journal;
    await committed(async () => {
      if (typeof sent === "string" && !current.origin_txs.some(hash => same(hash, sent))) await report({ tx_hash: hex(sent) }, true);
      if (sent === false && current.state === "submitting" && current.origin_txs.length === 0) await report({ unsent: true }, true);
    });
    if (sent !== undefined || !live()) return settled(current);
    insist(signer.sendTransaction, "This wallet cannot send bridge transactions");
    await owned();
    const tx = call ?? bridgeTransactions(String(orderId), expect.from, signer.address, amount);
    const spender = call?.spender ?? RELAY.depository;
    /** The allowance to the pinned depository; null where the server reads no such chain. Short funds are still arriving. */
    const allowance = async () => {
      let funds: Answer<"getBridgeFunding">;
      try {
        funds = await client.call("getBridgeFunding", { path, signal });
      } catch (error) {
        if (error instanceof LaMargeError && error.status === 502 && error.reason === "chain_unread") {
          if (from_wallet && terms.from.venue !== "wallet") throw new MovePending(moveId, "withdrawal", { cause: error });
          return null;
        }
        // Nothing approved or fenced yet: the next run reads again.
        if (error instanceof LaMargeError && error.status === 502 && error.reason === "chain_unavailable") throw new MovePending(moveId, "bridge", { cause: error });
        throw error;
      }
      insist(same(funds.owner, signer.address) && same(funds.spender, spender) && same(funds.token, tx.token), "Bridge funding names another target");
      insist(observedRecently(funds.observed_at, now()), "Bridge funding unavailable");
      if (uint(funds.balance) < amount) throw new MovePending(moveId, "withdrawal");
      return uint(funds.allowance);
    };
    const approval = `${key}:approval`, approved: unknown = await store.load(approval);
    const allowed = await allowance();
    if (allowed === null ? approved !== "mined" : allowed < amount) {
      // An approval is never repeated: one of unknown outcome waits for the quote to expire.
      if (approved !== undefined) return current;
      await beforeSigning?.({ kind: "bridge", step: "approve", venue, bridge: current });
      signal?.throwIfAborted();
      await sendApproval(signer, store, approval, { chainId: tx.chainId, to: address(tx.approve.to), data: tx.approve.data });
      await store.save(approval, "mined");
      const after = await allowance();
      if (after !== null && after < amount) return current;
    }
    await beforeSigning?.({ kind: "bridge", step: "deposit", venue, bridge: current });
    signal?.throwIfAborted();
    // Past its window a burn's fee may no longer cover Circle's forwarding, nor a deposit's output a relayer's: left to expire for a fresh one.
    if (call && !live()) return current;
    // Switch the wallet's network before the fence, so that a failure there leaves the bridge unfenced.
    const undo = await signer.prepare?.(tx.chainId);
    // Journalled, then fenced, before the prompt: only the first fence succeeds, so the wallet is never prompted twice.
    await journalSent(true);
    return committed(async () => {
      await report({}, false).catch((error: unknown) => { undo?.(); throw error; });
      if (call && !inTime(current, now())) {
        undo?.();
        await journalSent(false);
        await report({ unsent: true }, true);
        return current;
      }
      let reported: Hex | undefined;
      // A call signed past its window is still reported and followed, never replaced by one that would debit twice.
      await sendJournalled(signer, { chainId: tx.chainId, ...tx.deposit }, async hash => {
        if (reported && same(reported, hash)) return;
        await journalSent(hash);
        await report({ tx_hash: hash }, true);
        reported = hash;
      }, async () => {
        await journalSent(false);
        await report({ unsent: true }, true);
      });
      return settled(await read());
    });
  });
}

/** The signer's linked Lighter account index, its owner confirmed by Lighter. */
async function linkedLighterAccount(client: Client, signer: Signer, signal: AbortSignal | undefined): Promise<string> {
  const row = (await client.call("getBalances", { signal })).find(entry => entry.venue === "lighter");
  insist(row && same(row.address, signer.address) && typeof row.venue_wallet === "string" && /^\d+$/.test(row.venue_wallet), "No linked Lighter account");
  insist(same(await lighterAccountOwner(Number(row.venue_wallet), signal, client.fetch), signer.address), "The Lighter account is another owner's");
  return row.venue_wallet;
}

/** Reads the bridge until it is final: `completed`, `refunded`, `stuck`, `failed` or `expired`. */
export async function waitForBridge(client: Client, id: string, options: { signal?: AbortSignal | undefined; pollMs?: number | undefined } = {}): Promise<Bridge> {
  for (;;) {
    const current = await client.call("getBridge", { path: { id }, signal: options.signal });
    if (FINAL.has(current.state)) return current;
    await wait(options.pollMs ?? 5_000, options.signal);
  }
}
