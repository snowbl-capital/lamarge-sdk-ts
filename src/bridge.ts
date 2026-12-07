import { LaMargeError, wait, type Answer, type Client } from "./client.ts";
import type { components } from "./generated/api.ts";
import { lighterAccountOwner } from "./protocol/lighter.ts";
import { CHAINS, differs, insist, same, uint } from "./protocol/protocol.ts";
import { RELAY, bridgeAuthorization, sameRecipient, bridgeExpectation, bridgeSendAsset, bridgeTransactions, checkBridgeNonce, checkBridgeOrder, type Endpoint } from "./protocol/relay.ts";
import { address, array, hex, isRecord, record, required } from "./protocol/validation.ts";
import { sendJournalled, signTyped, type BeforeSigning, type Hex, type Signer } from "./signer.ts";
import { exclusive, pinned, type SignatureStore } from "./store.ts";
import { observedRecently } from "./wallet.ts";

export type Bridge = components["schemas"]["Bridge"];
export type MoveRequest = components["schemas"]["MoveRequest"];
type Wallet = { chain_id: number; token: string };

export interface BridgeInput {
  /** The move's terms, exactly as it was created: the order is checked against them, never against the API's copy. */
  terms: MoveRequest;
  /** Persist it before the first call: the same id finds the same bridge again. */
  client_bridge_id: string;
  /** In the origin token's base units. */
  amount_in: string;
  /** From the payer's wallet on the origin chain, after a withdrawal there, instead of the origin. */
  from_wallet?: Wallet | null | undefined;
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
/** A quote still signable: its order's deadline over 30 seconds away, as the server sends a HyperCore one until then. */
export const inTime = (bridge: Bridge, nowMs: number) => uint(record(bridge.order.data.output).deadline) > BigInt(Math.floor(nowMs / 1000) + 30);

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
  const { terms, client_bridge_id, amount_in, from_wallet } = request;
  const { store, signal, beforeSigning } = options, now = options.now ?? Date.now;
  insist(same(terms.payer, signer.address), "Bridge payer differs from signer");
  const amount = uint(amount_in);
  const expect = bridgeExpectation(terms, amount, from_wallet);
  const venue = expect.from.venue === "wallet" ? required(Object.keys(CHAINS).find(name => CHAINS[name]?.id === expect.from.chain_id)) : expect.from.venue;
  const key = `bridge:${moveId}:${client_bridge_id}`;
  return exclusive(store, key, async () => {
    await pinned(store, `${key}:request`, { moveId, ...request, from_wallet: from_wallet ?? null }, "Stored bridge request changed");
    const part = { ref: client_bridge_id, amount: amount_in, from: from_wallet ? "wallet" : "origin" } as const;
    await reservePart(store, terms, part);
    let orderId: string | undefined;
    const check = async (bridge: Bridge) => {
      insist(bridge.move_id === moveId && bridge.client_bridge_id === client_bridge_id && bridge.amount_in === amount_in && sameEndpoint(bridge.from, expect.from)
        && sameEndpoint(bridge.to, terms.to) && same(bridge.payer, signer.address) && sameRecipient(bridge.recipient, terms.recipient) && uint(bridge.min_out) >= expect.minOut, "Bridge terms changed");
      const id = checkBridgeOrder(bridge.order.data, expect, 0);
      insist(same(id, bridge.order.id), differs("order id"));
      await pinned(store, `${key}:identity`, { id: bridge.id, order: id, nonce: bridge.nonce }, "Bridge identity changed");
      if (DEAD.has(bridge.state)) await amendPart(store, terms, part.ref, { released: true });
      orderId = id;
      return bridge;
    };
    const known: unknown = await store.load(`${key}:identity`);
    let current: Bridge;
    if (known !== undefined) current = await check(await client.call("getBridge", { path: { id: String(record(known).id) }, signal }));
    else {
      try {
        current = await check(await client.call("createBridge", { path: { id: moveId }, body: { client_bridge_id, amount_in, ...(from_wallet ? { from_wallet } : {}) }, signal, retry: true }));
      } catch (error) {
        if (answered(error)) await amendPart(store, terms, part.ref, null);
        throw error;
      }
    }
    if (FINAL.has(current.state)) return current;
    const path = { id: current.id };
    // Once signed or fenced, the bridge may still debit: a failure leaves it pending, never refused. A wallet refusal stays itself.
    const committed = (error: unknown) => error instanceof MovePending || isRecord(error) && error.code === 4001 ? error : new MovePending(moveId, "bridge", { cause: error });
    const read = async () => check(await client.call("getBridge", { path, signal }));
    const live = () => current.state === "prepared" && inTime(current, now());
    const owned = async () => {
      if (terms.to.venue !== "lighter") return;
      insist(/^\d+$/.test(terms.recipient) && same(await lighterAccountOwner(Number(terms.recipient), signal, client.fetch), options.lighterOwner ?? signer.address),
        "The bridge delivers to another Lighter account than yours");
    };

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

    const report = async (body: { tx_hash?: Hex; unsent?: boolean }, retry: boolean) => {
      current = await check(await client.call("reportBridgeTransaction", { path, body, signal, retry }));
    };
    const sentKey = `${key}:sent`, sent: unknown = await store.load(sentKey);
    try {
      if (typeof sent === "string" && !current.origin_txs.some(hash => same(hash, sent))) await report({ tx_hash: hex(sent) }, true);
      if (sent === false && current.state === "submitting" && current.origin_txs.length === 0) await report({ unsent: true }, true);
    } catch (error) {
      throw committed(error);
    }
    if (sent !== undefined || !live()) return current;
    insist(signer.sendTransaction, "This wallet cannot send bridge transactions");
    await owned();
    const tx = bridgeTransactions(String(orderId), expect.from, signer.address, amount);
    /** The allowance to the pinned depository, null where the server reads no such chain (BSC); funds short of the deposit are still arriving. */
    const allowance = async () => {
      let funds: Answer<"getBridgeFunding">;
      try {
        funds = await client.call("getBridgeFunding", { path, signal });
      } catch (error) {
        if (error instanceof LaMargeError && error.status === 502 && error.reason === "chain_unread") return null;
        // A passing RPC failure: nothing approved or fenced yet, the next run reads again.
        if (error instanceof LaMargeError && error.status === 502 && error.reason === "chain_unavailable") throw new MovePending(moveId, "bridge", { cause: error });
        throw error;
      }
      insist(same(funds.owner, signer.address) && same(funds.spender, RELAY.depository) && same(funds.token, tx.token), "Bridge funding names another target");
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
    // Journalled, then fenced, before the prompt: only the first fence succeeds, and a lost answer or a fence another store
    // holds (409 `fenced`) never prompts here again.
    await store.save(sentKey, true);
    try {
      await report({}, false);
      let reported: Hex | undefined;
      await sendJournalled(signer, { chainId: tx.chainId, ...tx.deposit }, async hash => {
        if (reported && same(reported, hash)) return;
        await store.save(sentKey, hash);
        await report({ tx_hash: hash }, true);
        reported = hash;
      }, async () => {
        await store.save(sentKey, false);
        await report({ unsent: true }, true);
      });
      return await read();
    } catch (error) {
      throw committed(error);
    }
  });
}

/** Reads the bridge until it is final: `completed`, `refunded`, `stuck`, `failed` or `expired`. */
export async function waitForBridge(client: Client, id: string, options: { signal?: AbortSignal | undefined; pollMs?: number | undefined } = {}): Promise<Bridge> {
  for (;;) {
    const current = await client.call("getBridge", { path: { id }, signal: options.signal });
    if (FINAL.has(current.state)) return current;
    await wait(options.pollMs ?? 5_000, options.signal);
  }
}
