import { insist, type TransferTyped, type Typed } from "./protocol/protocol.ts";
import { array, hex, isRecord, record } from "./protocol/validation.ts";
import type { SignedItem } from "./signer.ts";

/** Persist signatures before submission so restarts replay identical bytes. One writer process per store; operations are serialized only within it. */
export interface SignatureStore {
  load(key: string): unknown | Promise<unknown>;
  save(key: string, value: unknown): void | Promise<void>;
  delete(key: string): void | Promise<void>;
}

/** The same JSON whatever its keys' order: what a request is, to compare it with the one signed. */
export const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, field: unknown) => isRecord(field) ? Object.fromEntries(Object.entries(field).sort(([a], [b]) => a < b ? -1 : 1)) : field);

/** Saves `value` under `key`, refusing a value other than the one stored: a resumed operation keeps its first terms. */
export async function pinned(store: SignatureStore, key: string, value: unknown, changed: string): Promise<void> {
  const kept = await store.load(key);
  insist(kept === undefined || canonical(kept) === canonical(value), changed);
  await store.save(key, value);
}

export function signedItems(value: unknown): SignedItem[] | undefined {
  if (value === undefined) return undefined;
  return array(value).map(entry => {
    const item = record(entry);
    return { kind: String(item.kind), ...(typeof item.fill_id === "string" ? { fill_id: item.fill_id } : {}), signature: hex(item.signature) };
  });
}

/** Typed data read back from a store, in the shape the checks take; the checks still decide whether it may be submitted. */
function typedData(value: unknown): Typed {
  const typed = record(value);
  const domain = record(typed.domain);
  if (typeof typed.primaryType !== "string" || typeof domain.name !== "string" || typeof domain.chainId !== "number" || typeof domain.verifyingContract !== "string") throw new Error("Unreadable typed data");
  const types = Object.fromEntries(Object.entries(record(typed.types)).map(([name, fields]) => [name, array(fields).map(field => {
    const { name: key, type } = record(field);
    if (typeof key !== "string" || typeof type !== "string") throw new Error("Unreadable typed data");
    return { name: key, type };
  })]));
  return { types, primaryType: typed.primaryType, message: record(typed.message),
    domain: { name: domain.name, chainId: domain.chainId, verifyingContract: domain.verifyingContract, ...(typeof domain.version === "string" ? { version: domain.version } : {}) } };
}

/** A withdrawal's or send's typed data read back from a store or the API: a Polymarket operation keeps the `op` its hash covers, without a contract. */
export function transferTypedData(value: unknown): TransferTyped {
  const typed = record(value);
  if (typed.primaryType !== "Op") return typedData(value);
  const domain = record(typed.domain), message = record(typed.message), op = record(typed.op), args = record(op.args);
  const text = (value: unknown) => { if (typeof value !== "string") throw new Error("Unreadable typed data"); return value; };
  const whole = (value: unknown) => { if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new Error("Unreadable typed data"); return value; };
  if (typeof domain.chainId !== "number" || "verifyingContract" in domain || op.type !== "internalTransfer") throw new Error("Unreadable typed data");
  const { types } = typedData({ ...typed, domain: { ...domain, verifyingContract: "" } });
  return {
    types, primaryType: "Op", domain: { name: text(domain.name), version: text(domain.version), chainId: domain.chainId },
    message: { data: text(message.data), salt: whole(message.salt), ts: whole(message.ts) },
    op: { type: "internalTransfer", args: { account: text(args.account), token: text(args.token), amount: text(args.amount), to: text(args.to) } },
  };
}

/** Lost with the process: enough for one run, not for recovery after a restart. */
export function memoryStore(): SignatureStore {
  const values = new Map<string, unknown>();
  return { load: key => values.get(key), save: (key, value) => { values.set(key, value); }, delete: key => { values.delete(key); } };
}

const running = new WeakMap<SignatureStore, Map<string, Promise<unknown>>>();

/** Runs `run` alone among this process's calls on `store` for `key`: a second call waits, then reads what the first stored. */
export async function exclusive<T>(store: SignatureStore, key: string, run: () => Promise<T>): Promise<T> {
  const queue = running.get(store) ?? new Map<string, Promise<unknown>>();
  running.set(store, queue);
  const previous = queue.get(key) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(run);
  queue.set(key, current);
  try { return await current; } finally { if (queue.get(key) === current) queue.delete(key); }
}
