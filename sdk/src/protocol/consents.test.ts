import { expect, test } from "bun:test";
import { canRefundPayment, checkEscrowWithdrawal, checkFundingPlan, checkLinkChallenge, checkPaymentRefund, checkRefundLocks, checkRegistry, checkSetupKind, CHAINS, EIP712Domain, ESCROW, required, schemas, type SignItem } from "./index.ts";

const address = "0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A", master = "0x14791697260E4c9A71f18484C9f997B308e59325";

test("a link challenge names the venue asked, the address and the master", () => {
  const expires = new Date(Date.now() + 300_000).toISOString();
  const challenge = (venue: string) => ({ nonce: "n1", expires_at: expires, message: [`LaMarge: link a ${venue} account`, "", `Account: ${address}`, `Master account: ${master}`, "Nonce: n1", `Expires: ${expires}`].join("\n") });
  expect(() => checkLinkChallenge(challenge("Polymarket Perps"), address, master, "polymarket")).not.toThrow();
  expect(() => checkLinkChallenge(challenge("Hyperliquid"), address, master, "polymarket")).toThrow("account-link challenge");
  expect(() => checkLinkChallenge(challenge("Polymarket Perps"), address, master, "dydx")).toThrow("account-link challenge");
});

test("a setup step asks the one kind of signature it is signed with", () => {
  for (const [step, kind] of [["permit", "permit"], ["agent", "aster_approval"], ["api_key", "lighter_api_key"]]) expect(() => checkSetupKind(required(step), required(kind))).not.toThrow();
  for (const [step, kind] of [["permit", "aster_approval"], ["agent", "permit"], ["api_key", "permit"], ["other", "permit"]]) expect(() => checkSetupKind(required(step), required(kind))).toThrow("another kind of signature");
});

test("a listed permit domain and wallet token are the pinned ones, and none on a venue settled inside itself", () => {
  const listed = (venue: string, listing: object) => { const { id, token, decimals, escrow } = required(CHAINS[venue]); return { id, token, decimals, escrow, ...listing }; };
  const usdc = required(CHAINS.polymarket?.walletToken);
  for (const [venue, listing] of [["hyperliquid", { permit: { name: "USDC", version: "2" } }], ["hyperliquid", {}], ["lighter", { permit: null }],
    ["polymarket", { wallet: null }], ["lighter", { wallet: null }], ["polymarket", { wallet: { token: usdc, decimals: 6 } }]] as const) expect(() => checkRegistry(venue, listed(venue, listing))).not.toThrow();
  for (const [venue, listing] of [["hyperliquid", { permit: { name: "USDC", version: "1" } }], ["hyperliquid", { permit: null }], ["lighter", { permit: { name: "USDC", version: "2" } }],
    ["polymarket", { wallet: { token: required(CHAINS.polymarket).token, decimals: 6 } }], ["polymarket", { wallet: { token: usdc, decimals: 18 } }],
    ["lighter", { wallet: { token: required(CHAINS.lighter).token, decimals: 6 } }]] as const) expect(() => checkRegistry(venue, listed(venue, listing))).toThrow("reviewed deployment");
});

test("a funding plan lists the permit first, only when a wallet deposit needs it, then the withdrawal and the payment", () => {
  const kinds = (...names: string[]) => names.map(kind => ({ kind, signer: master, chain_id: 137 }));
  const intent = (plan: Record<string, unknown>) => ({ from: "polymarket", payer: master, amount_in: "10000000", funding_plan: { observed_at: new Date().toISOString(), venue: "polymarket", owner: master,
    amount: "10000000", deposit: "7000000", withdrawal_amount: "7000000", withdrawal_to: "signer", payment_setup: "required", requests: kinds("permit", "margin_move", "pay_take"), ...plan } });
  expect(checkFundingPlan(intent({})).requests).toEqual(kinds("permit", "margin_move", "pay_take"));
  for (const plan of [
    { requests: kinds("margin_move", "permit", "pay_take") },
    { payment_setup: "done" },
    { payment_setup: "pending" },
    { requests: kinds("margin_move", "pay_take") },
    { deposit: "0", withdrawal_amount: "0", withdrawal_to: null, requests: kinds("permit", "pay_take") },
    { requests: [...kinds("permit", "margin_move", "pay_take"), { kind: "move", signer: master, chain_id: 999 }] },
  ]) expect(() => checkFundingPlan(intent(plan))).toThrow("Funding requests differ");
});

test("a missing funding plan throws the server's reason when it gives one", () => {
  const intent = { from: "polymarket", payer: master, amount_in: "10000000", funding_plan: null };
  expect(() => checkFundingPlan(intent)).toThrow("Funding details unavailable");
  expect(() => checkFundingPlan({ ...intent, funding_plan_error: { message: "Insufficient withdrawable balance on Polymarket Perps" } })).toThrow("Insufficient withdrawable balance on Polymarket Perps");
});

const owner = "0x84026d3beff123aab7dff957574d1362d6f880a5";
const chain = { id: 999, escrow: ESCROW, token: "0xb88339cb7199b77e23db6e890353e22632ba630f", decimals: 6 };
const order = {
  venue: "hyperliquid",
  order_id: "0x31bf807825710f2bd3fcde1fe005b28a77bd3355a90275391ff6d44d731c5cfe",
  owner,
};
const now = 1_790_000_000;

type PreparedWithdrawal = Parameters<typeof checkEscrowWithdrawal>[0];

const withdrawal = (): PreparedWithdrawal => ({
  venue: "hyperliquid",
  order_id: order.order_id,
  amount: "2000000",
  to_margin: true,
  dex: 4_294_967_295,
  nonce: "18446744073709551615",
  deadline: now + 3_600,
  to_sign: [
    {
      kind: "escrow_withdrawal",
      signer: owner,
      typed_data: {
        types: structuredClone({ EIP712Domain, ...schemas.Withdrawal }),
        primaryType: "Withdrawal",
        domain: { name: "LaMarge", version: "1", chainId: 999, verifyingContract: ESCROW },
        message: {
          owner,
          offerId: order.order_id,
          amount: "2000000",
          toMargin: true,
          dex: 4_294_967_295,
          nonce: "18446744073709551615",
          deadline: String(now + 3_600),
        },
      },
    },
  ],
});

test("the withdrawal asked passes", () => {
  expect(checkEscrowWithdrawal(withdrawal(), order, chain, 2_000_000n, now)).toBe(true);
});

const tamperings: [string, (prepared: PreparedWithdrawal) => void][] = [
  ["an extra message field", (prepared) => (required(prepared.to_sign[0]).typed_data.message.extra = "unexpected")],
  ["another kind", (prepared) => (required(prepared.to_sign[0]).kind = "close_orders")],
  ["another signer", (prepared) => (required(prepared.to_sign[0]).signer = chain.token)],
  ["a second item", (prepared) => prepared.to_sign.push(required(prepared.to_sign[0]))],
  ["another primary type", (prepared) => (required(prepared.to_sign[0]).typed_data.primaryType = "FundOffer")],
  ["a field more", (prepared) => required(required(prepared.to_sign[0]).typed_data.types.Withdrawal).push({ name: "to", type: "address" })],
  ["another chain", (prepared) => (required(prepared.to_sign[0]).typed_data.domain.chainId = 137)],
  ["another contract", (prepared) => (required(prepared.to_sign[0]).typed_data.domain.verifyingContract = chain.token)],
  ["another owner", (prepared) => (required(prepared.to_sign[0]).typed_data.message.owner = chain.token)],
  ["another order", (prepared) => (required(prepared.to_sign[0]).typed_data.message.offerId = `0x${"1".repeat(64)}`)],
  ["to an address", (prepared) => (required(prepared.to_sign[0]).typed_data.message.toMargin = false)],
  ["a dex unlike the body's", (prepared) => (required(prepared.to_sign[0]).typed_data.message.dex = 0)],
  ["a dex no venue takes, in both", (prepared) => {
    prepared.dex = 123;
    required(prepared.to_sign[0]).typed_data.message.dex = 123;
  }],
  ["a nonce unlike the body's", (prepared) => (prepared.nonce = "1")],
  ["a deadline past the hour", (prepared) => {
    prepared.deadline = now + 7_200;
    required(prepared.to_sign[0]).typed_data.message.deadline = String(now + 7_200);
  }],
  ["an expired deadline", (prepared) => {
    prepared.deadline = now - 1;
    required(prepared.to_sign[0]).typed_data.message.deadline = String(now - 1);
  }],
  ["another amount signed", (prepared) => (required(prepared.to_sign[0]).typed_data.message.amount = "3000000")],
  ["another amount in the body", (prepared) => (prepared.amount = "3000000")],
  ["a close's type", (prepared) => {
    const item = required(prepared.to_sign[0]);
    item.typed_data.types = { EIP712Domain, CloseOffer: required(item.typed_data.types.Withdrawal).filter(field => field.name !== "amount") };
    item.typed_data.primaryType = "CloseOffer";
    delete item.typed_data.message.amount;
  }],
];

for (const [name, tamper] of tamperings) {
  test(`a withdrawal with ${name} is refused`, () => {
    const prepared = withdrawal();
    tamper(prepared);
    expect(checkEscrowWithdrawal(prepared, order, chain, 2_000_000n, now)).toBe(false);
  });
}

test("a withdrawal of nothing is refused", () => {
  const prepared = withdrawal();
  prepared.amount = "0";
  required(prepared.to_sign[0]).typed_data.message.amount = "0";
  expect(checkEscrowWithdrawal(prepared, order, chain, 0n, now)).toBe(false);
});

test("wallet release requires an explicit matching choice in the request and signature", () => {
  const prepared = withdrawal();
  prepared.to_margin = false;
  prepared.dex = 0;
  required(prepared.to_sign[0]).typed_data.message.toMargin = false;
  required(prepared.to_sign[0]).typed_data.message.dex = 0;
  expect(checkEscrowWithdrawal(prepared, order, chain, 2_000_000n, now)).toBe(false);
  expect(checkEscrowWithdrawal(prepared, order, chain, 2_000_000n, now, false)).toBe(true);
  required(prepared.to_sign[0]).typed_data.message.toMargin = true;
  expect(checkEscrowWithdrawal(prepared, order, chain, 2_000_000n, now, false)).toBe(false);
});

test("a substituted registry cannot authorize another escrow", () => {
  const prepared = withdrawal();
  required(prepared.to_sign[0]).typed_data.domain.verifyingContract = chain.token;
  expect(checkEscrowWithdrawal(prepared, order, { ...chain, escrow: chain.token }, 2_000_000n, now)).toBe(false);
});

const maker = `0x${"11".repeat(20)}`, taker = `0x${"22".repeat(20)}`;
/** A maker's fill whose delivery inside Lighter was abandoned while the taker's payment stays locked, and its refund consent. */
function fixture() {
  const deadline = Math.floor(Date.now() / 1000) + 600;
  const payment = {
    id: "fill", role: "maker", maker_leg: "ABANDONED", payment_leg: "LOCKED", from_venue: "hyperliquid", to_venue: "lighter",
    maker_recipient: maker, payer: taker, swap_id: `0x${"12".repeat(32)}`, hashlock: taker, amount_in: "10000000",
    t1: new Date().toISOString(), t2: new Date((deadline + 600) * 1000).toISOString(), deliver_by: new Date().toISOString() as string | null, delivery_hash: null as string | null,
  };
  const to_sign: SignItem[] = [{ kind: "refund_payment", fill_id: payment.id, signer: maker, typed_data: {
    domain: { name: "LaMarge", version: "1", chainId: 999, verifyingContract: required(CHAINS.hyperliquid).escrow },
    primaryType: "RefundPayment", types: structuredClone({ EIP712Domain, ...schemas.RefundPayment }),
    message: { payer: payment.payer, swapId: payment.swap_id, deadline: String(deadline) },
  } }];
  return { payment, prepared: { deadline, to_sign } };
}

test("only a maker payment abandoned inside its venue can be reviewed for an early refund", () => {
  const { payment, prepared } = fixture();
  expect(canRefundPayment(payment)).toBe(true);
  expect(() => checkPaymentRefund(payment, prepared)).not.toThrow();
  for (const change of [{ role: "taker" as const }, { maker_leg: "LOCKED" as const }, { to_venue: "polymarket", deliver_by: null },
    { maker_leg: "CLAIMED" as const }, { payment_leg: "REFUNDED" as const }, { t2: "2000-01-01T00:00:00Z" }]) {
    expect(() => checkPaymentRefund({ ...payment, ...change }, prepared)).toThrow("This payment cannot be refunded early");
  }
});

test("refund consent binds the payment, recipient, chain, contract, fields and expiry", () => {
  const changed = "Refund terms changed", domain = "Unexpected signing domain";
  const mutations: [(item: SignItem) => void, string][] = [
    [item => { item.kind = "escrow_withdrawal"; }, changed],
    [item => { item.fill_id = "other-fill"; }, changed],
    [item => { item.signer = taker; }, changed],
    [item => { item.typed_data.message.payer = maker; }, changed],
    [item => { item.typed_data.message.swapId = `0x${"34".repeat(32)}`; }, changed],
    [item => { item.typed_data.message.deadline = "0"; }, changed],
    [item => { item.typed_data.message.recipient = maker; }, "Unexpected signing fields"],
    [item => { item.typed_data.domain.chainId = 137; }, domain],
    [item => { item.typed_data.domain.verifyingContract = taker; }, domain],
    [item => { item.typed_data.domain.version = "2"; }, domain],
    [item => { required(required(item.typed_data.types.RefundPayment)[0]).type = "bytes32"; }, "Unexpected signing types"],
  ];
  for (const [mutate, reason] of mutations) {
    const { payment, prepared } = fixture();
    mutate(required(prepared.to_sign[0]));
    expect(() => checkPaymentRefund(payment, prepared)).toThrow(reason);
  }
  for (const delta of [-1, 3601 + 30]) {
    const { payment, prepared } = fixture();
    prepared.deadline = Math.floor(Date.now() / 1000) + delta;
    required(prepared.to_sign[0]).typed_data.message.deadline = String(prepared.deadline);
    expect(() => checkPaymentRefund({ ...payment, t2: "2099-01-01T00:00:00Z" }, prepared)).toThrow("Signing deadline is expired or too long");
  }
  const { payment, prepared } = fixture();
  expect(() => checkPaymentRefund(payment, { ...prepared, to_sign: [] })).toThrow("Unexpected refund signatures");
  expect(() => checkPaymentRefund(payment, { ...prepared, to_sign: [...prepared.to_sign, ...prepared.to_sign] })).toThrow("Unexpected refund signatures");
  expect(() => checkPaymentRefund({ ...payment, t2: new Date((prepared.deadline - 1) * 1000).toISOString() }, prepared)).toThrow("Refund terms changed");
});

test("an early refund needs the payment locked and no venue delivery", () => {
  type Lock = [bigint, string, string, bigint, number, number];
  const payment = { ...fixture().payment, to_venue: "lighter", deliver_by: fixture().payment.t1 };
  const lock = (state: number): Lock => [BigInt(payment.amount_in), payment.hashlock, payment.maker_recipient, BigInt(Math.floor(Date.parse(payment.t2) / 1000)), state, 0];
  expect(() => checkRefundLocks(payment, lock(1))).not.toThrow();
  expect(() => checkRefundLocks({ ...payment, deliver_by: null }, lock(1))).toThrow("Unsupported refund chain");
  expect(() => checkRefundLocks({ ...payment, delivery_hash: "ab" }, lock(1))).toThrow("This fill was delivered");
  expect(() => checkRefundLocks(payment, lock(2))).toThrow("The onchain locks no longer permit this refund");
});
