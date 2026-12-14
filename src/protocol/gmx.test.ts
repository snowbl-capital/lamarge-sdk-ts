import { expect, test } from "bun:test";
import { checkFundingPlan, gmxTransferOut } from "./index.ts";

test("transferOut moves Arbitrum USDC from the GMX Account to the sender, as GMX encodes it", () => {
  // cast calldata "transferOut((address,uint256,uint256,address,bytes,(address,uint256,address[],uint256)))" "(<Arbitrum USDC>,2000000,0,0x0000000000000000000000000000000000000000,0x,(0x0000000000000000000000000000000000000000,0,[],0))"
  expect<string>(gmxTransferOut(2_000_000n)).toBe("0x794778ef"
    + "0000000000000000000000000000000000000000000000000000000000000020"
    + "000000000000000000000000af88d065e77c8cc2239327c5edb3a432268e5831"
    + "00000000000000000000000000000000000000000000000000000000001e8480"
    + "0000000000000000000000000000000000000000000000000000000000000000"
    + "0000000000000000000000000000000000000000000000000000000000000000"
    + "00000000000000000000000000000000000000000000000000000000000000c0"
    + "00000000000000000000000000000000000000000000000000000000000000e0"
    + "0000000000000000000000000000000000000000000000000000000000000000"
    + "0000000000000000000000000000000000000000000000000000000000000000"
    + "0000000000000000000000000000000000000000000000000000000000000000"
    + "0000000000000000000000000000000000000000000000000000000000000080"
    + "0000000000000000000000000000000000000000000000000000000000000000"
    + "0000000000000000000000000000000000000000000000000000000000000000");
  expect(() => gmxTransferOut(0n)).toThrow("Invalid amount");
});

test("a transfer from GMX lists its own transferOut where another venue lists a margin move", () => {
  const payer = `0x${"11".repeat(20)}`;
  const intent = (from: string, chainId: number, ...kinds: string[]) => ({ from, payer, amount_in: "2000000", funding_plan: { observed_at: new Date().toISOString(), venue: from, owner: payer,
    amount: "2000000", deposit: "2000000", withdrawal_amount: "2000000", withdrawal_to: "signer", payment_setup: "done",
    requests: kinds.map(kind => ({ kind, signer: payer, chain_id: chainId })) } });
  expect(checkFundingPlan(intent("gmx", 42161, "transfer_out", "pay_take")).requests).toHaveLength(2);
  expect(() => checkFundingPlan(intent("gmx", 42161, "margin_move", "pay_take"))).toThrow("Funding requests differ");
  expect(() => checkFundingPlan(intent("gmx", 42161, "pay_take"))).toThrow("Funding requests differ");
  expect(() => checkFundingPlan(intent("polymarket", 137, "transfer_out", "pay_take"))).toThrow("Funding requests differ");
});

test("paid from the GMX Account alone, a plan withdraws all of it until its transferOut is recorded, then nothing", () => {
  const payer = `0x${"11".repeat(20)}`;
  const intent = (withdrawn: string, recorded: string | null, terms: { from?: string; funding?: string } = {}) => {
    const from = terms.from ?? "gmx", chainId = from === "gmx" ? 42161 : 137, out = from === "gmx" ? "transfer_out" : "margin_move";
    return { from, payer, amount_in: "2000000", withdraw: "whole", transfer_out_hash: recorded, ...terms.funding ? { funding: terms.funding } : {},
      funding_plan: { observed_at: new Date().toISOString(), venue: from, owner: payer, amount: "2000000", deposit: "2000000", withdrawal_amount: withdrawn,
        withdrawal_to: withdrawn === "0" ? null : "signer", payment_setup: "done",
        requests: [...withdrawn === "0" ? [] : [{ kind: out, signer: payer, chain_id: chainId }], { kind: "pay_take", signer: payer, chain_id: chainId }] } };
  };
  const hash = `0x${"cd".repeat(32)}`;
  expect(checkFundingPlan(intent("2000000", null)).withdrawal_amount).toBe("2000000");
  expect(checkFundingPlan(intent("0", hash)).withdrawal_amount).toBe("0");
  // The wallet, the account's free margin, would pay what it does not withdraw.
  expect(() => checkFundingPlan(intent("0", null))).toThrow("Funding details changed");
  expect(() => checkFundingPlan(intent("1999999", null))).toThrow("Funding details changed");
  // Withdrawn once, never again.
  expect(() => checkFundingPlan(intent("2000000", hash))).toThrow("Funding details changed");
  expect(() => checkFundingPlan(intent("2000000", null, { from: "polymarket" }))).toThrow("Funding details changed");
  expect(() => checkFundingPlan(intent("0", null, { funding: "wallet" }))).toThrow("Funding details changed");
});
