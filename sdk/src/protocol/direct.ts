import { CHAINS, insist, minimumReceived, same, uint } from "./protocol.ts";
import { address, required } from "./validation.ts";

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

/** A direct or conversion deadline, in seconds: after `nowMs`, at most the server's 30 minutes and 15 seconds of skew later. */
export function inWindow(deadline: bigint, nowMs: number): boolean {
  const now = BigInt(Math.floor(nowMs / 1000));
  return deadline > now && deadline <= now + 1815n;
}
