import { LaMargeError, wait, type Answer, type Client } from "./client.ts";
import type { components } from "./generated/api.ts";
import { LIGHTER_MAX_TAKER_FEE, lighterAccountOwner, TAKER_API_KEYS, transferMessage } from "./protocol/lighter.ts";
import { CHAINS, differs, insist, same, uint } from "./protocol/protocol.ts";
import { CCTP_PROVIDERS, checkCctpBurn } from "./protocol/cctp.ts";
import { RELAY, bridgeAuthorization, bridgeLighterTransfer, sameRecipient, bridgeExpectation, bridgeSendAsset, bridgeTransactions, checkBridgeNonce, checkBridgeOrder, type Endpoint } from "./protocol/relay.ts";
import { address, array, hex, isRecord, record, required } from "./protocol/validation.ts";
import { notSent, sendJournalled, signText, signTyped, type BeforeSigning, type Hex, type Signer } from "./signer.ts";
import { exclusive, pinned, type SignatureStore } from "./store.ts";
import { observedRecently } from "./wallet.ts";

export type Bridge = components["schemas"]["Bridge"];
export type MoveRequest = components["schemas"]["MoveRequest"];
type Wallet = { chain_id: number; token: string };

/** The bridge providers this SDK checks and carries out a bridge of; a move's quote names them, and plans no other. */
export const BRIDGE_PROVIDERS: readonly string[] = ["relay", ...Object.keys(CCTP_PROVIDERS)];
/**
 * The venue origins this SDK carries a Relay bridge from through the venue's own step, named in a move's quote beside the
 * providers: an Aster withdrawal to the signer's BSC wallet, then that wallet's deposit; a Lighter transfer to Relay's account,
 * which the signer signs once and LaMarge's key sends.
 */
export const BRIDGE_ORIGINS: readonly string[] = ["relay_from_aster", "relay_from_lighter"];

/** `providers` in `BRIDGE_PROVIDERS`' order, each once: a move's narrowing as sent and stored. One this SDK does not carry out is refused. */
export function narrowing(providers: readonly string[]): string[] {
  insist(providers.every(provider => BRIDGE_PROVIDERS.includes(provider)), "Unsupported bridge provider");
  return BRIDGE_PROVIDERS.filter(provider => providers.includes(provider));
}

/** A move quote's `providers`: the carried providers `narrowed` keeps, every one without it, then the venue origins, which extend Relay, with Relay. */
export function providersQuery(narrowed: readonly string[] | undefined): string {
  const named = narrowed ?? BRIDGE_PROVIDERS;
  return [...named, ...named.includes("relay") ? BRIDGE_ORIGINS : []].join(",");
}

export interface BridgeInput {
  /** The move's terms, exactly as it was created: the order is checked against them, never against the API's copy. */
  terms: MoveRequest;
  /** Persist it before the first call: the same id finds the same bridge again. */
  client_bridge_id: string;
  /** In the origin token's base units. */
  amount_in: string;
  /** From the payer's wallet on the origin chain, after a withdrawal there, instead of the origin. */
  from_wallet?: Wallet | null | undefined;
  /** The plan's provider, `relay` when omitted: Relay, or Circle's CCTP (`cctp_fast`, `cctp_standard`) from a USDC wallet. */
  provider?: string | undefined;
  /**
   * With `from_wallet` from a venue origin: what that venue's withdrawal to the wallet cost on top of `amount_in`, in the origin
   * token (Aster's fee); from Lighter, Lighter's transfer fee. The bridge's floor covers both.
   */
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

/** Nothing failed, but the move cannot go on yet: run it again with the same request and store later. */
export class MovePending extends Error {
  override readonly name = "MovePending";
  constructor(readonly moveId: string, readonly reason: "payment" | "withdrawal" | "bridge" | "route", options?: ErrorOptions) {
    super(reason === "payment" ? "LaMarge's payment not executed yet" : reason === "withdrawal" ? "Funds not in the wallet yet"
      : reason === "route" ? "The route's second take cannot meet the move's floor yet" : "A bridge awaits its approval, its outcome or its expiry", options);
  }
}

const FINAL = new Set(["completed", "refunded", "stuck", "failed", "expired"]);
/** Final with nothing debited. */
const DEAD = new Set(["failed", "expired"]);

export const sameEndpoint = (a: Endpoint, b: Endpoint) =>
  a.venue === b.venue && (a.venue !== "wallet" || a.chain_id === b.chain_id && same(a.token, b.token));
/** A refusal the API answered: nothing was created. */
export const answered = (error: unknown): error is LaMargeError => error instanceof LaMargeError && error.code !== "UNKNOWN";
/** A quote still signable: its order's deadline over 30 seconds away, as the server sends a HyperCore one until then; a burn's, its bridge's. */
export const inTime = (bridge: Bridge, nowMs: number) =>
  uint(bridge.provider === "relay" ? record(bridge.order.data.output).deadline : bridge.order.deadline) > BigInt(Math.floor(nowMs / 1000) + 30);

/**
 * One part of a move as the SDK journals it, what it takes from the origin or from the payer's wallet there, and
 * what it put in that wallet. A part counts from before it is created until its final state shows nothing debited.
 */
export type BudgetPart = { ref: string; amount: string; from: "origin" | "wallet"; credit?: string | undefined; released?: true | undefined };
const partsKey = (terms: MoveRequest) => `move:${terms.client_move_id}:parts`;
const budgetLock = (terms: MoveRequest) => `move-budget:${terms.client_move_id}`;
const loadParts = async (store: SignatureStore, terms: MoveRequest): Promise<BudgetPart[]> => array(await store.load(partsKey(terms)) ?? []).map(entry => {
  const part = record(entry);
  return { ref: String(part.ref), amount: String(part.amount), from: part.from === "wallet" ? "wallet" : "origin",
    ...typeof part.credit === "string" ? { credit: part.credit } : {}, ...part.released === true ? { released: true } : {} };
});

/** Counts a new part against the move's `amount_in` and what the move put in the wallet; one already counted is left as is. */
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
 * An external bridge of `amount_in` for the move `moveId`: created, or found again by the store and its client id, its
 * order checked against the caller's own terms, then signed (HyperCore) or sent (a wallet), each step journalled first.
 * Call again to resume: stored signatures are submitted again, never signed anew; a deposit whose outcome is unknown is
 * never sent again. Returns the bridge; `waitForBridge` follows it to its end.
 */
export async function bridge(client: Client, signer: Signer, moveId: string, request: BridgeInput, options: BridgeOptions): Promise<Bridge> {
  const { terms, client_bridge_id, amount_in, from_wallet } = request, provider = request.provider ?? "relay";
  insist(BRIDGE_PROVIDERS.includes(provider), "Unsupported bridge provider");
  const { store, signal, beforeSigning } = options, now = options.now ?? Date.now;
  insist(same(terms.payer, signer.address), "Bridge payer differs from signer");
  const amount = uint(amount_in), originFee = uint(request.origin_fee ?? "0");
  const lighter = terms.from.venue === "lighter" && !from_wallet;
  insist(originFee === 0n || lighter || from_wallet && terms.from.venue !== "wallet", "origin_fee goes with a bridge from Lighter, or from the wallet a venue's withdrawal fills");
  insist(!lighter || originFee <= LIGHTER_MAX_TAKER_FEE, "Lighter's fee on the transfer is above 1 USDC");
  // From Lighter, the signer's linked account, as Lighter itself says it is the signer's: the order refunds there only to it.
  const payerAccount = lighter ? await linkedLighterAccount(client, signer, options.signal) : undefined;
  const expect = { ...bridgeExpectation(terms, amount, from_wallet, originFee), payerAccount };
  const venue = expect.from.venue === "wallet" ? required(Object.keys(CHAINS).find(name => CHAINS[name]?.id === expect.from.chain_id)) : expect.from.venue;
  const key = `bridge:${moveId}:${client_bridge_id}`;
  return exclusive(store, key, async () => {
    // Pinned as before providers were named when it is Relay's, so a stored request still matches.
    const { provider: _named, origin_fee: _fee, ...pinnedRequest } = request;
    // From Lighter the fee is always sent, 0 included, so that a fee Lighter changed is refused rather than taken.
    const named = lighter || originFee !== 0n ? { origin_fee: originFee.toString() } : {};
    await pinned(store, `${key}:request`, { moveId, ...pinnedRequest, from_wallet: from_wallet ?? null, ...provider === "relay" ? {} : { provider }, ...named },
      "Stored bridge request changed");
    const part = { ref: client_bridge_id, amount: amount_in, from: from_wallet ? "wallet" : "origin" } as const;
    await reservePart(store, terms, part);
    let orderId: string | undefined, burn: ReturnType<typeof checkCctpBurn> | undefined;
    /** Whether this run reported a burn's hash: the bridge is then never read as debiting nothing until the next run. */
    let reportedBurn = false;
    // The deposit's journal: true once fenced or asked (outcome unknown), its hash once broadcast, false when the wallet refused.
    const sentKey = `${key}:sent`;
    let journal: unknown = await store.load(sentKey);
    const journalSent = async (value: boolean | Hex) => { journal = value; await store.save(sentKey, value); };
    /**
     * A dead bridge debited nothing for certain: Relay's by its state; a burn once expired unfenced, failed holding no hash while
     * this store journalled none sent, or failed as reverted holding only the one hash its one prompt sent.
     */
    const free = (bridge: Bridge) => {
      const sent = journal;
      return provider === "relay" || bridge.state === "expired" || bridge.origin_txs.length === 0 && (sent === undefined || sent === false)
        || bridge.failure === "reverted" && typeof sent === "string" && bridge.origin_txs.length === 1 && same(bridge.origin_txs[0], sent);
    };
    const check = async (bridge: Bridge) => {
      insist(bridge.move_id === moveId && bridge.client_bridge_id === client_bridge_id && bridge.provider === provider && bridge.amount_in === amount_in
        && uint(bridge.origin_fee ?? "0") === originFee && sameEndpoint(bridge.from, expect.from)
        && sameEndpoint(bridge.to, terms.to) && same(bridge.payer, signer.address) && sameRecipient(bridge.recipient, terms.recipient) && uint(bridge.min_out) >= expect.minOut, "Bridge terms changed");
      // A burn has no deadline of its own: its bridge's expiry is checked as Relay's order deadline is.
      if (provider !== "relay") burn = checkCctpBurn(bridge.order.data, expect, provider);
      const id = burn?.id ?? checkBridgeOrder(bridge.order.data, expect, 0);
      insist(same(id, bridge.order.id), differs("order id"));
      await pinned(store, `${key}:identity`, { id: bridge.id, order: id, nonce: bridge.nonce }, "Bridge identity changed");
      if (DEAD.has(bridge.state) && free(bridge) && !reportedBurn) await amendPart(store, terms, part.ref, { released: true });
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
    // Once signed or fenced, the bridge may still debit: a failure leaves it pending, never refused. A wallet refusal, or a request
    // never made, stays itself.
    const committed = (error: unknown) => error instanceof MovePending || isRecord(error) && error.code === 4001 || notSent(error) ? error
      : new MovePending(moveId, "bridge", { cause: error });
    const report = async (body: { tx_hash?: Hex; unsent?: boolean }, retry: boolean) => {
      const answer = await client.call("reportBridgeTransaction", { path, body, signal, retry });
      reportedBurn ||= burn !== undefined && body.tx_hash !== undefined;
      current = await check(answer);
    };
    /** A burn that may have debited is never read as debiting nothing: the move waits, its part counted, and no other bridge is made for it. */
    const settled = (bridge: Bridge) => {
      if (burn && DEAD.has(bridge.state) && (reportedBurn || !free(bridge))) throw new MovePending(moveId, "bridge");
      return bridge;
    };
    // A burn's journal comes before its state: a hash journalled but never reported is reported first.
    const journalled = journal;
    if (burn && typeof journalled === "string" && !current.origin_txs.some(hash => same(hash, journalled))) {
      try {
        await report({ tx_hash: hex(journalled) }, true);
      } catch (error) {
        throw committed(error);
      }
    }
    if (FINAL.has(current.state)) return settled(current);
    const read = async () => check(await client.call("getBridge", { path, signal }));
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
      try {
        return await check(await client.call("signBridge", { path, body: { l1_signature: hex(saved) }, signal, retry: true }));
      } catch (error) {
        throw committed(error);
      }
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
      const body = { authorization: hex(record(saved).authorization), send_asset: hex(record(saved).send_asset) };
      try {
        return await check(await client.call("signBridge", { path, body, signal, retry: true }));
      } catch (error) {
        throw committed(error);
      }
    }

    const sent = journal;
    try {
      if (typeof sent === "string" && !current.origin_txs.some(hash => same(hash, sent))) await report({ tx_hash: hex(sent) }, true);
      if (sent === false && current.state === "submitting" && current.origin_txs.length === 0) await report({ unsent: true }, true);
    } catch (error) {
      throw committed(error);
    }
    if (sent !== undefined || !live()) return settled(current);
    insist(signer.sendTransaction, "This wallet cannot send bridge transactions");
    await owned();
    const tx = burn ?? bridgeTransactions(String(orderId), expect.from, signer.address, amount);
    const spender = burn?.spender ?? RELAY.depository;
    /**
     * The allowance to the pinned depository, null where the server reads no such chain (a BSC wallet origin); funds short of the
     * deposit are still arriving. Funds a venue's withdrawal brings are never deposited unseen.
     */
    const allowance = async () => {
      let funds: Answer<"getBridgeFunding">;
      try {
        funds = await client.call("getBridgeFunding", { path, signal });
      } catch (error) {
        if (error instanceof LaMargeError && error.status === 502 && error.reason === "chain_unread") {
          if (from_wallet && terms.from.venue !== "wallet") throw new MovePending(moveId, "withdrawal", { cause: error });
          return null;
        }
        // A passing RPC failure: nothing approved or fenced yet, the next run reads again.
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
      // An approval sent for this bridge is never repeated: one of unknown outcome waits for the quote to expire.
      if (approved !== undefined) return current;
      await beforeSigning?.({ kind: "bridge", step: "approve", venue, bridge: current });
      signal?.throwIfAborted();
      await store.save(approval, true);
      await sendJournalled(signer, { chainId: tx.chainId, to: address(tx.approve.to), data: tx.approve.data },
        hash => store.save(approval, hash), () => store.delete(approval));
      await store.save(approval, "mined");
      const after = await allowance();
      if (after !== null && after < amount) return current;
    }
    await beforeSigning?.({ kind: "bridge", step: "deposit", venue, bridge: current });
    signal?.throwIfAborted();
    // A burn's fee was read when its bridge was made: past its signing window it may no longer cover Circle's forwarding.
    // Unfenced, it is left to expire and the move asks for a fresh one.
    if (burn && !live()) return current;
    // The wallet is readied (its network switched) before the fence: a failure there leaves the bridge unfenced, and shown.
    const undo = await signer.prepare?.(tx.chainId);
    // Journalled, then fenced, before the prompt: only the first fence succeeds, and a lost answer or a fence another store
    // holds (409 `fenced`) never prompts here again.
    await journalSent(true);
    try {
      await report({}, false).catch((error: unknown) => { undo?.(); throw error; });
      if (burn && !inTime(current, now())) {
        undo?.();
        await journalSent(false);
        await report({ unsent: true }, true);
        return current;
      }
      let reported: Hex | undefined;
      // The wallet signs and broadcasts at once: a burn signed past its window cannot be held back, so it is reported and
      // followed, never replaced by a fresh bridge that would burn twice. Its fee may then fall short of Circle's
      // forwarding: Circle mints it later, or the bridge ends `stuck`.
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
    } catch (error) {
      throw committed(error);
    }
  });
}

/** The signer's Lighter account index: the one linked to LaMarge, whose owner Lighter says is the signer. */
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
