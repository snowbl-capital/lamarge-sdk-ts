import { keccak_256 } from "@noble/hashes/sha3.js";
import { CHAINS, differs, insist, minimumReceived, same, uint } from "./protocol.ts";
import { address, array, fromHex, record, required, toHex } from "./validation.ts";

/** Input token and minimum shared by the direct sender and isolated transaction inspection. */
export function checkDirectAmounts(venue: string, token: string, amount: bigint, minimum: bigint, deposit: boolean) {
  const chain = required(CHAINS[venue], "Unknown direct chain");
  insist(amount > 0n && minimum > 0n, "Invalid direct amount");
  if (same(token, chain.token)) insist(amount === minimum, "Direct amount changed");
  else insist(deposit && venue === "polymarket" && same(token, chain.walletToken)
    && amount >= 10_000n && minimum >= minimumReceived(venue, amount), "Unsupported direct token or conversion floor");
}

export const word = (value: unknown) => { const n = uint(value); insist(n < 1n << 256n, "Invalid calldata integer"); return n.toString(16).padStart(64, "0"); };
export const addressWord = (value: string) => address(value).slice(2).toLowerCase().padStart(64, "0");
export const approveData = (spender: string, amount: unknown): `0x${string}` => `0x095ea7b3${addressWord(spender)}${word(amount)}`;

/**
 * A bridge's one call from the payer's wallet, `data` to `spender`, which takes `amount` of `token`. `transactions` must be exactly
 * its `approve` then the call, else throws, naming `call`. Its id is the keccak256 of its data.
 */
export function checkedCall(transactions: unknown, { chainId, token, spender, amount, data }: { chainId: number; token: string; spender: string; amount: bigint; data: `0x${string}` }, call: string) {
  const approve = { to: token, data: approveData(spender, amount.toString()) }, deposit = { to: address(spender), data };
  const steps = array(transactions).map(t => record(t));
  insist(steps.length === 2, differs("transactions"));
  for (const [step, sent, name] of [[steps[0], approve, "approve"], [steps[1], deposit, call]] as const) {
    insist(step?.chain_id === chainId && same(step.to, sent.to) && same(step.data, sent.data), differs(name));
  }
  return { id: `0x${toHex(keccak_256(fromHex(data.slice(2))))}` as const, chainId, token, spender, approve, deposit };
}

/** A direct or conversion deadline, in seconds: after `nowMs`, at most the server's 30 minutes and 15 seconds of skew later. */
export function inWindow(deadline: bigint, nowMs: number): boolean {
  const now = BigInt(Math.floor(nowMs / 1000));
  return deadline > now && deadline <= now + 1815n;
}
