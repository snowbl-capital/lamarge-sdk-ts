import type { Bridge, MoveRequest } from "./bridge.ts";
import { createClient } from "./client.ts";
import { RELAY, bridgeExpectation, destinationCalls, relayEndpoint, relayOrderId, toRelayUnits, type Endpoint } from "./protocol/relay.ts";
import { WALLET_FEE_ON_PAYMENT } from "./protocol/fees.ts";
import { record } from "./protocol/validation.ts";

/** A third party's address a wallet delivery goes to, and a wallet take's swap id, fee zero. */
export const bybit = `0x${"55".repeat(20)}`, walletId = `${WALLET_FEE_ON_PAYMENT}${"00".repeat(10)}${"cc".repeat(16)}`;

const API = "http://localhost:8080";
/** A mocked route's answer: a Response as is, null as a 204, anything else as JSON. */
export type Handler = (body: Record<string, unknown>, query: URLSearchParams) => unknown;

export const apiError = (status: number, code: string, message = code, extra: Record<string, unknown> = {}) =>
  Response.json({ error: { code, message, request_id: "r", retryable: false, ...extra } }, { status });

/**
 * A client of an API answering `routes`, keyed `METHOD /path`, then `fallback`; any other route is a 404. Lighter's
 * reads go through it too. `calls` lists the API's own routes in order, `bodies` what each was sent.
 */
export function mockApi(routes: Record<string, Handler>, fallback: (route: string) => Handler | undefined = () => undefined) {
  const calls: string[] = [], bodies: Record<string, Record<string, unknown>[]> = {};
  const fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init), url = new URL(request.url), route = `${request.method} ${url.pathname}`;
    if (url.origin === API) calls.push(route);
    const body = record(await request.json().catch(() => ({})));
    (bodies[route] ??= []).push(body);
    const handler = routes[route] ?? fallback(route);
    const answer = handler ? await handler(body, url.searchParams) : apiError(404, "NOT_FOUND", route);
    return answer instanceof Response ? answer : answer === null ? new Response(null, { status: 204 }) : Response.json(answer);
  }, { preconnect: globalThis.fetch.preconnect });
  return { client: createClient({ apiUrl: API, fetch }), calls, bodies };
}

/** A signer counting its typed-data signatures, by primary type; it refuses those `decline` names. */
export function countingSigner(address: `0x${string}`, decline: (type: string) => boolean = () => false) {
  const signer = { address, signed: 0, kinds: [] as string[], messages: [] as unknown[], signMessage: async () => "0x00" as const, signTypedData: async ({ primaryType, message }: { primaryType: string; message: unknown }) => {
    if (decline(primaryType)) throw new Error("User rejected the request");
    signer.signed++;
    signer.kinds.push(primaryType);
    signer.messages.push(message);
    return "0x00" as const;
  } };
  return signer;
}

const ROUTER_EXTRA = `0x${RELAY.router.slice(2).padStart(64, "0")}`;
const extraData = (chain: string) => chain === "hyperliquid" || chain === "lighter" ? "0x" : ROUTER_EXTRA;

/** Relay's order as its quote returns it: one deposit of `amountIn`, one payment of at least `minimum`, a refund to the payer. */
export function relayOrder(from: Endpoint, to: Endpoint, amountIn: bigint, recipient: string, payer: string, minimum: bigint, credit: bigint | undefined, deadline: number) {
  const origin = relayEndpoint(from, "origin"), destination = relayEndpoint(to, "destination");
  const calls = credit === undefined ? [] : destinationCalls(to.venue, recipient, credit);
  return {
    version: "v1", solverChainId: RELAY.solverChainId, solver: RELAY.solver, salt: "0x01", fees: [],
    inputs: [{ payment: { chainId: origin.chain, currency: origin.currency, amount: toRelayUnits(amountIn, origin).toString(), weight: "1" },
      refunds: [{ chainId: origin.chain, recipient: payer, currency: origin.currency, minimumAmount: "0", deadline, extraData: extraData(origin.chain) }] }],
    output: { chainId: destination.chain, calls, deadline, extraData: extraData(destination.chain),
      payments: [{ recipient: calls.length ? RELAY.router : recipient, currency: destination.currency, minimumAmount: toRelayUnits(minimum, destination).toString(), expectedAmount: toRelayUnits(minimum, destination).toString() }] },
  };
}

/**
 * The bridge routes of an API for the move `move`, each bridge quoted at its part's floor. `tamper` edits each new bridge;
 * `bridges` holds them as the server would. `funds` is the payer's wallet as a wallet bridge's funding read shows it; with
 * `unreadable` or `unavailable`, the read answers 502 `chain_unread` (no reader for that chain) or `chain_unavailable`.
 */
export function bridgeApi(move: MoveRequest & { id: string }, tamper: (bridge: Bridge) => void = () => {}) {
  const bridges: Bridge[] = [];
  const funds = { balance: BigInt(move.amount_in), allowance: 0n, unreadable: false, unavailable: false, spender: RELAY.depository as string };
  const view = (bridge: Bridge) => structuredClone(bridge);
  const create: Handler = body => {
    const known = bridges.find(bridge => bridge.client_bridge_id === body.client_bridge_id);
    if (known) return view(known);
    const amount = BigInt(String(body.amount_in)), wallet = body.from_wallet ? record(body.from_wallet) : null;
    const fromWallet = wallet ? { chain_id: Number(wallet.chain_id), token: String(wallet.token) } : null;
    const from = fromWallet ? { venue: "wallet" as const, ...fromWallet } : move.from;
    const { minOut: floor, credit } = bridgeExpectation(move, amount, fromWallet);
    const deadline = Math.floor(Date.now() / 1000) + 600, created = new Date().toISOString();
    const data = relayOrder(from, move.to, amount, move.recipient, move.payer, credit ?? floor, credit, deadline), id = relayOrderId(data);
    const bridge: Bridge = { id: `bridge-${bridges.length + 1}`, move_id: move.id, client_bridge_id: String(body.client_bridge_id), provider: "relay", request_id: id, state: "prepared",
      from, to: move.to, amount_in: amount.toString(), min_out: floor.toString(), payer: move.payer, recipient: move.recipient, order: { id, data, deadline },
      nonce: from.venue === "hyperliquid" ? String(Date.now()) : null, source_dex: from.venue === "hyperliquid" ? "" : null, account_credit: credit?.toString() ?? null, amount_out: null, wallet_surplus: null, refund: null,
      origin_txs: [], destination_txs: [], refund_txs: [], withdrawal_id: null, error: null, expires_at: new Date(deadline * 1000).toISOString(), created_at: created, updated_at: created };
    tamper(bridge);
    bridges.push(bridge);
    return Response.json(view(bridge), { status: 201 });
  };
  const fallback = (route: string): Handler | undefined => {
    const [, method, id, action] = /^(GET|POST) \/v1\/bridges\/([^/]+)(\/signatures|\/transactions|\/funding)?$/.exec(route) ?? [];
    const bridge = bridges.find(entry => entry.id === id);
    if (!bridge) return undefined;
    if (action === "/funding") return () => funds.unreadable || funds.unavailable
      ? apiError(502, "VENUE_UNAVAILABLE", "origin chain unread", { reason: funds.unreadable ? "chain_unread" : "chain_unavailable" }) : { owner: move.payer, token: bridge.from.token,
      spender: funds.spender, balance: funds.balance.toString(), allowance: funds.allowance.toString(), block: 1, observed_at: new Date().toISOString() };
    if (method === "GET") return () => view(bridge);
    if (action === "/signatures") return () => { if (bridge.state === "prepared") Object.assign(bridge, { state: "submitting", withdrawal_id: "withdrawal-bridge" }); return view(bridge); };
    return body => {
      if (body.unsent) bridge.state = "failed";
      else if (typeof body.tx_hash === "string") bridge.origin_txs.push(body.tx_hash);
      else if (bridge.state === "prepared") bridge.state = "submitting";
      else return apiError(409, "STATE_CONFLICT", "fenced", { reason: "fenced" });
      return view(bridge);
    };
  };
  return { bridges, funds, routes: { [`POST /v1/moves/${move.id}/bridges`]: create } as Record<string, Handler>, fallback };
}
