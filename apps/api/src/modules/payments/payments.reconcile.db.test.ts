import { Cashfree } from "cashfree-pg";
import { eq, or } from "drizzle-orm";
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { ClaimLostError } from "../../common/errors.js";
import { env } from "../../config/env.js";
import { db } from "../../db/client.js";
import { creditsLedger, paymentOrders } from "../../db/schema.js";
import { jobClaim } from "../../lib/job-claim.js";
import { log } from "../../middleware/logger.js";
import { getCreditSummary } from "../credits/index.js";
import { reconcilePayment, recordReviewedPurchase } from "./payments.reconcile.js";
import { findOrderById, insertOrder, recordRefund } from "./payments.repo.js";
import { handleWebhook } from "./payments.service.js";

const secret = "test-secret";
const webhook = readFileSync(
  new URL("../../../fixtures/cashfree/payment-success.json", import.meta.url),
  "utf8",
);

beforeEach(() => {
  env.PAYMENTS_ENABLED = false;
  env.CASHFREE_STUB = false;
  env.CASHFREE_APP_ID = "test-id";
  env.CASHFREE_SECRET_KEY = secret;
  vi.spyOn(log, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

function response(data: unknown) {
  return { data } as Awaited<ReturnType<Cashfree["PGOrderFetchPayments"]>>;
}

async function setup() {
  const id = randomUUID();
  const userId = randomUUID();
  const paymentId = randomUUID();
  onTestFinished(async () => {
    await db
      .delete(creditsLedger)
      .where(or(eq(creditsLedger.userId, userId), eq(creditsLedger.paymentOrderId, id)));
    await db
      .delete(paymentOrders)
      .where(or(eq(paymentOrders.userId, userId), eq(paymentOrders.id, id)));
  });
  await insertOrder({ id, userId, packId: "pack_5", credits: 5, amount: 19900 });
  const payment = {
    order_id: id,
    cf_payment_id: paymentId,
    payment_amount: 199,
    payment_currency: "INR",
    payment_status: "SUCCESS",
  };
  const payments = vi.spyOn(Cashfree.prototype, "PGOrderFetchPayments");
  const refunds = vi.spyOn(Cashfree.prototype, "PGOrderFetchRefunds");
  const single = vi.spyOn(Cashfree.prototype, "PGOrderFetchPayment");
  payments.mockResolvedValue(response([payment]));
  refunds.mockResolvedValue({ data: [] } as Awaited<ReturnType<Cashfree["PGOrderFetchRefunds"]>>);
  function detail(data: unknown) {
    single.mockResolvedValue({ data } as Awaited<ReturnType<Cashfree["PGOrderFetchPayment"]>>);
  }
  detail(payment);
  const check = () => reconcilePayment(id, new Date(Date.now() + 25 * 3_600_000));
  const review = () => recordReviewedPurchase(id, paymentId);
  const ledger = () => db.select().from(creditsLedger).where(eq(creditsLedger.paymentOrderId, id));
  async function deliver(ref: string = paymentId) {
    const body = JSON.parse(webhook);
    body.data.order.order_id = id;
    body.data.payment.cf_payment_id = ref;
    const raw = JSON.stringify(body);
    const timestamp = "1791830000000";
    const signature = createHmac("sha256", secret)
      .update(timestamp + raw)
      .digest("base64");
    env.PAYMENTS_ENABLED = true;
    await handleWebhook(raw, (name) => (name === "x-webhook-signature" ? signature : timestamp));
  }
  return {
    id,
    userId,
    paymentId,
    payment,
    payments,
    refunds,
    single,
    detail,
    check,
    review,
    ledger,
    deliver,
  };
}

test("a paused checkout can receive one pack across a check and a late webhook", async () => {
  const { check, payments, payment, ledger, deliver, userId } = await setup();
  payments.mockResolvedValue(response([{ payment_status: "FAILED" }, payment, payment]));
  await check();
  expect((await getCreditSummary(userId, false)).credits).toBe(5);
  await deliver();
  expect(await ledger()).toMatchObject([{ delta: 5, reason: "purchase" }]);
  expect(log.warn).not.toHaveBeenCalled();
});

test.each([
  { order_id: randomUUID() },
  { payment_status: "PENDING" },
  { payment_status: undefined },
  { payment_currency: "USD" },
  { payment_currency: undefined },
  { payment_amount: 199.001 },
  { payment_amount: 198.999 },
  { payment_amount: "199" },
  { payment_amount: Infinity },
  { cf_payment_id: "" },
  { cf_payment_id: undefined },
  { cf_payment_id: 1.5 },
])("both paths reject conflicting payment evidence %o", async (change) => {
  const { payments, payment, detail, check, review, ledger } = await setup();
  const invalid = { ...payment, ...change };
  payments.mockResolvedValue(response([invalid]));
  detail(invalid);
  await check();
  expect(log.warn).toHaveBeenCalled();
  await expect(review()).rejects.toThrow();
  expect(await ledger()).toEqual([]);
});

test.each([42, "00042", "9007199254740993"])("a payment preserves ID %s", async (ref) => {
  const { payments, payment, check, ledger } = await setup();
  payments.mockResolvedValue(response([{ ...payment, cf_payment_id: ref }]));
  await check();
  expect(await ledger()).toMatchObject([{ paymentRef: String(ref), delta: 5 }]);
});

test.each(["PENDING", "CANCELLED", "SUCCESS"])("a %s refund blocks credit", async (status) => {
  const { check, refunds, ledger } = await setup();
  refunds.mockResolvedValue({
    data: [{ refund_status: status }],
  } as Awaited<ReturnType<Cashfree["PGOrderFetchRefunds"]>>);
  await check();
  expect(await ledger()).toEqual([]);
  expect(log.warn).toHaveBeenCalledOnce();
});

test("a refund arriving during the provider read also blocks automatic credit", async () => {
  const { id, check, refunds, ledger } = await setup();
  const order = (await findOrderById(id))!;
  refunds.mockImplementationOnce(async () => {
    await recordRefund(order, randomUUID(), 19900, () => 5);
    return { data: [] } as Awaited<ReturnType<Cashfree["PGOrderFetchRefunds"]>>;
  });
  await check();
  expect(await ledger()).toMatchObject([{ reason: "refund", delta: -5 }]);
  expect(log.warn).toHaveBeenCalled();
});

test("review fetches the exact dashboard ID and records one purchase across replays", async () => {
  const { id, payments, payment, detail, single, refunds, check, ledger, deliver } = await setup();
  const ref = "9007199254740993";
  const rounded = { ...payment, cf_payment_id: Number(ref) };
  payments.mockResolvedValue(response([rounded]));
  await check();
  expect(await ledger()).toEqual([]);
  expect(log.warn).toHaveBeenCalledOnce();
  detail(rounded);
  const info = vi.spyOn(log, "info");
  await recordReviewedPurchase(id, ref);
  expect(single).toHaveBeenCalledWith(id, ref, undefined, undefined, expect.anything());
  expect(info).toHaveBeenCalledWith(expect.stringContaining(id));
  await expect(recordReviewedPurchase(id, ref)).rejects.toThrow();
  expect(single).toHaveBeenCalledTimes(2);
  expect(refunds).not.toHaveBeenCalled();
  await deliver(ref);
  expect(await ledger()).toMatchObject([{ reason: "purchase", paymentRef: ref, delta: 5 }]);
});

test.each(["other", 42, Number("9007199254740993")])(
  "review stops for a different payment ID %s",
  async (ref) => {
    const { detail, payment, review, ledger } = await setup();
    detail({ ...payment, cf_payment_id: ref });
    await expect(review()).rejects.toThrow();
    expect(await ledger()).toEqual([]);
  },
);

test("different successes prefer the smallest ID and never replace a purchase", async () => {
  const { id, payment, payments, check, ledger } = await setup();
  const refs = ["2", "10", "10"].map((prefix) => prefix + id);
  const attempts = refs.map((cf_payment_id) => ({ ...payment, cf_payment_id }));
  payments.mockResolvedValue(response(attempts));
  await check();
  expect(log.warn).toHaveBeenCalledOnce();
  await check();
  expect(payments).toHaveBeenCalledTimes(2);
  expect(await ledger()).toMatchObject([{ paymentRef: refs[1], delta: 5 }]);
});

test("concurrent webhook and check leave one purchase and flag another success", async () => {
  const { payment, payments, check, deliver, ledger, paymentId } = await setup();
  await Promise.all([deliver(), check()]);
  expect(log.warn).not.toHaveBeenCalled();
  payments.mockResolvedValue(response([{ ...payment, cf_payment_id: randomUUID() }]));
  await check();
  expect(log.warn).toHaveBeenCalledOnce();
  expect(await ledger()).toMatchObject([{ paymentRef: paymentId, delta: 5 }]);
});

test.each(["purchase", "refund"] as const)("a %s reference needs review", async (reason) => {
  const { paymentId, userId, check, ledger } = await setup();
  const other = randomUUID();
  await insertOrder({ id: other, userId, packId: "pack_5", credits: 5, amount: 19900 });
  await db.insert(creditsLedger).values({
    userId,
    paymentRef: paymentId,
    paymentOrderId: other,
    reason,
    delta: reason === "purchase" ? 5 : -5,
  });
  await check();
  expect(await ledger()).toEqual([]);
  expect(log.warn).toHaveBeenCalledOnce();
});

test.each(["FAILED", "USER_DROPPED", "NOT_ATTEMPTED", "empty", "missing"])(
  "a final %s result leaves the order available to a late webhook",
  async (status) => {
    const { check, payments, ledger, deliver } = await setup();
    if (status === "missing") payments.mockRejectedValueOnce({ response: { status: 404 } });
    else {
      const attempts = status === "empty" ? [] : [{ payment_status: status }];
      payments.mockResolvedValue(response(attempts));
    }
    await check();
    expect(await ledger()).toEqual([]);
    expect(log.warn).not.toHaveBeenCalled();
    await deliver();
    expect(await ledger()).toMatchObject([{ delta: 5 }]);
  },
);

test("pending evidence gets a warning at the last check", async () => {
  const { id, payments, check } = await setup();
  payments.mockResolvedValue(response([{ payment_status: "PENDING" }]));
  await reconcilePayment(id, new Date());
  expect(log.warn).not.toHaveBeenCalled();
  await check();
  expect(log.warn).toHaveBeenCalledOnce();
});

test("a missing provider order after payment needs review", async () => {
  const { check, payments, deliver, ledger } = await setup();
  await deliver();
  payments.mockRejectedValueOnce({ response: { status: 404 } });
  await check();
  expect(log.warn).toHaveBeenCalledOnce();
  expect(await ledger()).toMatchObject([{ delta: 5 }]);
});

test.each(["CASHFREE_STUB", "CASHFREE_APP_ID", "CASHFREE_SECRET_KEY"] as const)(
  "unavailable configuration %s prevents provider reads",
  async (key) => {
    const { payments, single, check, review } = await setup();
    if (key === "CASHFREE_STUB") env[key] = true;
    else env[key] = undefined;
    await check();
    expect(log.warn).toHaveBeenCalledOnce();
    await expect(review()).rejects.toThrow();
    expect(payments).not.toHaveBeenCalled();
    expect(single).not.toHaveBeenCalled();
  },
);

test("a missing local row requires review without a provider call", async () => {
  const { payments, single } = await setup();
  const id = randomUUID();
  await reconcilePayment(id, new Date());
  await expect(recordReviewedPurchase(id, "1")).rejects.toThrow();
  expect(payments).not.toHaveBeenCalled();
  expect(single).not.toHaveBeenCalled();
  expect(log.warn).toHaveBeenCalledOnce();
});

test("a stale claim during a provider read cannot write a purchase", async () => {
  const { check, refunds, ledger } = await setup();
  let active = true;
  refunds.mockImplementationOnce(async () => {
    active = false;
    return { data: [] } as Awaited<ReturnType<Cashfree["PGOrderFetchRefunds"]>>;
  });
  await expect(jobClaim.run(async () => active, check)).rejects.toBeInstanceOf(ClaimLostError);
  expect(await ledger()).toEqual([]);
});

test("a check uses the current owner when deletion unlinks an order", async () => {
  const { id, check, refunds, ledger } = await setup();
  refunds.mockImplementationOnce(async () => {
    await db.update(paymentOrders).set({ userId: null }).where(eq(paymentOrders.id, id));
    return { data: [] } as Awaited<ReturnType<Cashfree["PGOrderFetchRefunds"]>>;
  });
  await check();
  expect(await ledger()).toMatchObject([{ userId: null, delta: 5 }]);
  expect(await findOrderById(id)).toMatchObject({ userId: null });
  expect(log.warn).toHaveBeenCalled();
});

test("the owner can distinguish a grant from a purchase in credit history", async () => {
  const { userId, check } = await setup();
  await db.insert(creditsLedger).values({ userId, reason: "grant", delta: 5 });
  await check();
  expect((await getCreditSummary(userId, false)).credits).toBe(10);
});

test.each([null, {}, "bad response"])("an unreadable list is retryable (%j)", async (data) => {
  const { payments, refunds, check, ledger } = await setup();
  payments.mockResolvedValueOnce(response(data));
  await expect(check()).rejects.toThrow();
  refunds.mockResolvedValueOnce({ data } as Awaited<ReturnType<Cashfree["PGOrderFetchRefunds"]>>);
  await expect(check()).rejects.toThrow();
  expect(await ledger()).toEqual([]);
  expect(log.warn).not.toHaveBeenCalled();
});

test("review stops when the provider read fails", async () => {
  const { single, review, ledger } = await setup();
  single.mockRejectedValueOnce(new Error("offline"));
  await expect(review()).rejects.toThrow();
  expect(await ledger()).toEqual([]);
});

test.each(["9007199254740995", "42"])("review rejects a rounded ID for %s", async (idText) => {
  const { id, payment, detail, ledger } = await setup();
  detail({ ...payment, cf_payment_id: 2 ** 53 });
  await expect(recordReviewedPurchase(id, idText)).rejects.toThrow();
  expect(await ledger()).toEqual([]);
});

test("a reviewed purchase can proceed after a blocked refund read", async () => {
  const { check, refunds, review, ledger, deliver } = await setup();
  refunds.mockResolvedValue({ data: [{}] } as Awaited<ReturnType<Cashfree["PGOrderFetchRefunds"]>>);
  await check();
  expect(await ledger()).toEqual([]);
  await review();
  expect(refunds).toHaveBeenCalledOnce();
  await deliver();
  expect(await ledger()).toMatchObject([{ reason: "purchase", delta: 5 }]);
});

test("a later check still inspects a refunded order without changing its ledger", async () => {
  const { id, check, payments, ledger, deliver } = await setup();
  await deliver();
  await recordRefund((await findOrderById(id))!, randomUUID(), 19900, () => 5);
  const before = await ledger();
  await check();
  expect(payments).toHaveBeenCalledOnce();
  const after = await ledger();
  expect(after).toEqual(expect.arrayContaining(before));
  expect(after).toHaveLength(before.length);
  expect(await findOrderById(id)).toMatchObject({ status: "refunded" });
});

test("an expired attempt cannot prevent a later successful check", async () => {
  const { payments, payment, check, ledger } = await setup();
  payments.mockResolvedValueOnce(response([{ ...payment, payment_status: "EXPIRED" }]));
  await check();
  expect(await ledger()).toEqual([]);
  await check();
  expect(await ledger()).toMatchObject([{ reason: "purchase", delta: 5 }]);
});

test("an existing purchase takes priority over a smaller payment ID", async () => {
  const { payment, payments, deliver, check, ledger } = await setup();
  const original = "z" + payment.cf_payment_id;
  await deliver(original);
  payments.mockResolvedValue(response([payment, { ...payment, cf_payment_id: original }]));
  await check();
  expect(log.warn).toHaveBeenCalledOnce();
  expect(await ledger()).toMatchObject([{ paymentRef: original, delta: 5, note: null }]);
});

test("the worker checks the ledger when a webhook commits during the refund read", async () => {
  const { check, refunds, deliver, ledger } = await setup();
  refunds.mockImplementationOnce(async () => {
    await deliver();
    return { data: [] } as Awaited<ReturnType<Cashfree["PGOrderFetchRefunds"]>>;
  });
  await check();
  expect(log.warn).not.toHaveBeenCalled();
  expect(await ledger()).toMatchObject([{ reason: "purchase", delta: 5 }]);
});
