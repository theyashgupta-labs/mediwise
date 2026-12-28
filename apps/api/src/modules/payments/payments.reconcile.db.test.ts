import { Cashfree } from "cashfree-pg";
import { eq, or, sql } from "drizzle-orm";
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { ClaimLostError } from "../../common/errors.js";
import { env } from "../../config/env.js";
import { db } from "../../db/client.js";
import { creditsLedger, jobs, paymentOrders } from "../../db/schema.js";
import { jobClaim } from "../../lib/job-claim.js";
import { log } from "../../middleware/logger.js";
import { getCreditSummary } from "../credits/index.js";
import { reconcilePayment, recordReviewedPurchase } from "./payments.reconcile.js";
import * as repo from "./payments.repo.js";
import { getOrder, handleWebhook } from "./payments.service.js";

const { findOrderById, insertOrder, recordRefund } = repo;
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

function expectAlert(id: string, reason: string) {
  expect(log.warn).toHaveBeenCalledExactlyOnceWith(
    `alert kind=reconcile_payment order=${id} reason=${reason}`,
  );
}

async function sendWebhook(raw: string) {
  const timestamp = "1791830000000";
  const signature = createHmac("sha256", secret)
    .update(timestamp + raw)
    .digest("base64");
  env.PAYMENTS_ENABLED = true;
  await handleWebhook(raw, (name) => (name === "x-webhook-signature" ? signature : timestamp));
}

async function setup(delays: number[] = []) {
  const id = randomUUID();
  const userId = randomUUID();
  const paymentId = randomUUID();
  const byOrder = sql`${jobs.payload}->>'orderId' = ${id}`;
  onTestFinished(async () => {
    await db.delete(jobs).where(byOrder);
    await db
      .delete(creditsLedger)
      .where(or(eq(creditsLedger.userId, userId), eq(creditsLedger.paymentOrderId, id)));
    await db
      .delete(paymentOrders)
      .where(or(eq(paymentOrders.userId, userId), eq(paymentOrders.id, id)));
  });
  await insertOrder({ id, userId, packId: "pack_5", credits: 5, amount: 19900 }, delays);
  const schedule = () => db.select().from(jobs).where(byOrder).orderBy(jobs.runAfter);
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
  refunds.mockResolvedValue({ data: [] } as unknown as Awaited<
    ReturnType<Cashfree["PGOrderFetchRefunds"]>
  >);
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
    await sendWebhook(JSON.stringify(body));
  }
  return {
    id,
    schedule,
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

test("a committed purchase is logged even if the next ledger read fails", async () => {
  const { id, check, ledger } = await setup();
  const info = vi.spyOn(log, "info");
  const firstRead = repo.findPurchase;
  vi.spyOn(repo, "findPurchase")
    .mockImplementationOnce(firstRead)
    .mockRejectedValueOnce(new Error("read failed"));

  await expect(check()).rejects.toThrow("read failed");
  expect(await ledger()).toMatchObject([{ reason: "purchase", delta: 5 }]);
  expect(info).toHaveBeenCalledExactlyOnceWith(
    `payment credited order=${id} source=reconcile_payment credits=5`,
  );
});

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
  const { id, payments, payment, detail, check, review, ledger } = await setup();
  const invalid = { ...payment, ...change };
  const info = vi.spyOn(log, "info");
  payments.mockResolvedValue(response([invalid]));
  detail(invalid);
  await check();
  const pending = "payment_status" in change && change.payment_status === "PENDING";
  expect(info).toHaveBeenCalledExactlyOnceWith(
    `payment check order=${id} result=no_qualifying_payment`,
  );
  expectAlert(id, pending ? "pending" : "invalid_payment");
  await expect(review()).rejects.toMatchObject({ category: "mismatch" });
  expect(await ledger()).toEqual([]);
});

test.each([42, "00042", "9007199254740993"])("a payment preserves ID %s", async (ref) => {
  const { payments, payment, check, ledger } = await setup();
  payments.mockResolvedValue(response([{ ...payment, cf_payment_id: ref }]));
  await check();
  expect(await ledger()).toMatchObject([{ paymentRef: String(ref), delta: 5 }]);
});

test.each(["provider", "ledger", "both"])(
  "a ₹199 refund in %s leaves 5 credits for the other payment",
  async (source) => {
    const { id, userId, payment, paymentId, payments, refunds, ledger, check } = await setup();
    const otherId = `0-${randomUUID()}`;
    payments.mockResolvedValue(response([{ ...payment, cf_payment_id: otherId }, payment]));
    const fixture = new URL("../../../fixtures/cashfree/refund-success.json", import.meta.url);
    const body = JSON.parse(readFileSync(fixture, "utf8"));
    body.data.refund.order_id = id;
    body.data.refund.cf_payment_id = otherId;
    body.data.refund.cf_refund_id = randomUUID();
    if (source !== "ledger") {
      refunds.mockResolvedValue({ data: [body.data.refund] } as Awaited<
        ReturnType<Cashfree["PGOrderFetchRefunds"]>
      >);
    }
    if (source !== "provider") await sendWebhook(JSON.stringify(body));
    await check();
    const expected = {
      id,
      status: "paid",
      credits: 5,
      partialRefund: false,
      refundUnclear: false,
    };
    expect(await getOrder(userId, id)).toEqual(expected);
    expect((await getCreditSummary(userId, false)).credits).toBe(5);
    const purchase = {
      paymentRef: paymentId,
      delta: 5,
      note: source === "provider" ? null : JSON.stringify({ [otherId]: 19900 }),
    };
    expect((await ledger()).filter((row) => row.reason === "purchase")).toMatchObject([purchase]);

    await sendWebhook(JSON.stringify(body));
    expect(await getOrder(userId, id)).toEqual(expected);
    expect((await getCreditSummary(userId, false)).credits).toBe(5);
    expect((await ledger()).filter((row) => row.reason === "purchase")).toMatchObject([purchase]);
  },
);

test("a purchase from a check leaves zero credits after both payments are returned", async () => {
  const { id, userId, payment, paymentId, payments, refunds, check } = await setup();
  const otherId = randomUUID();
  payments.mockResolvedValue(response([payment, { ...payment, cf_payment_id: otherId }]));
  const fixture = new URL("../../../fixtures/cashfree/refund-success.json", import.meta.url);
  const body = JSON.parse(readFileSync(fixture, "utf8"));
  body.data.refund.order_id = id;
  body.data.refund.cf_payment_id = otherId;
  body.data.refund.cf_refund_id = randomUUID();
  refunds.mockResolvedValue({ data: [body.data.refund] } as Awaited<
    ReturnType<Cashfree["PGOrderFetchRefunds"]>
  >);
  await check();
  expect((await getCreditSummary(userId, false)).credits).toBe(5);
  await sendWebhook(
    JSON.stringify({
      ...body,
      data: {
        refund: { ...body.data.refund, cf_payment_id: paymentId, cf_refund_id: randomUUID() },
      },
    }),
  );
  expect((await getCreditSummary(userId, false)).credits).toBe(0);
  await sendWebhook(JSON.stringify(body));
  expect((await getCreditSummary(userId, false)).credits).toBe(0);
});

test.each(["named", "unnamed", "blank", "second half"])(
  "a %s refund on another payment keeps a fully refunded order at zero",
  async (kind) => {
    const { id, userId, payment, paymentId, payments, refunds, deliver, ledger, check } =
      await setup();
    const otherId = randomUUID();
    await deliver();
    const order = (await findOrderById(id))!;
    await recordRefund(order, randomUUID(), 19900, () => 5, paymentId);
    payments.mockResolvedValue(response([payment, { ...payment, cf_payment_id: otherId }]));
    const fixture = new URL("../../../fixtures/cashfree/refund-success.json", import.meta.url);
    const body = JSON.parse(readFileSync(fixture, "utf8"));
    const last = body.data.refund;
    last.order_id = id;
    last.cf_payment_id = otherId;
    last.cf_refund_id = randomUUID();
    const providerId = kind === "unnamed" ? undefined : kind === "blank" ? " " : otherId;
    const data = [{ ...last, cf_payment_id: providerId }];
    if (kind === "second half") {
      last.refund_amount = 99.5;
      data[0].refund_amount = 99.5;
      const first = { ...last, cf_refund_id: randomUUID() };
      data.unshift(first);
      await sendWebhook(JSON.stringify({ ...body, data: { refund: first } }));
    }
    refunds.mockResolvedValue({ data } as Awaited<ReturnType<Cashfree["PGOrderFetchRefunds"]>>);
    const before = await ledger();
    await check();
    expect(await ledger()).toEqual(before);
    expect(log.warn).toHaveBeenCalledWith(`alert kind=reconcile_payment order=${id} reason=refund`);
    expect((await getCreditSummary(userId, false)).credits).toBe(0);
    await sendWebhook(JSON.stringify(body));
    expect((await getCreditSummary(userId, false)).credits).toBe(0);
    expect(await getOrder(userId, id)).toMatchObject({ status: "refunded", partialRefund: false });
  },
);

test("a cancelled refund allows a second payment to restore the pack", async () => {
  const { id, payment, paymentId, payments, refunds, check, deliver, userId } = await setup();
  const otherId = randomUUID();
  await deliver();
  await recordRefund((await findOrderById(id))!, randomUUID(), 19900, () => 5, paymentId);
  payments.mockResolvedValue(response([payment, { ...payment, cf_payment_id: otherId }]));
  const data = [{ refund_status: "CANCELLED", cf_payment_id: otherId }];
  refunds.mockResolvedValue({ data } as unknown as Awaited<
    ReturnType<Cashfree["PGOrderFetchRefunds"]>
  >);
  const info = vi.spyOn(log, "info");
  await check();
  expect(info).toHaveBeenCalledWith(
    `payment credited order=${id} source=reconcile_payment credits=5`,
  );
  expect((await getCreditSummary(userId, false)).credits).toBe(5);
});

test.each(["operator", "reconcile_payment"])(
  "%s logs only the credits restored by a second payment",
  async (source) => {
    const { id, deliver, review, check } = await setup();
    const original = randomUUID();
    await deliver(original);
    await recordRefund((await findOrderById(id))!, randomUUID(), 9950, () => 3, original);
    const info = vi.spyOn(log, "info");
    if (source === "operator") await review();
    else await check();
    expect(info).toHaveBeenCalledExactlyOnceWith(
      `payment credited order=${id} source=${source} credits=3`,
    );
  },
);

test("operator review restores five credits once for a second payment", async () => {
  const { id, userId, deliver, review, ledger } = await setup();
  const original = randomUUID();
  await deliver(original);
  await recordRefund((await findOrderById(id))!, randomUUID(), 19900, () => 5, original);
  const info = vi.spyOn(log, "info");
  await review();
  expect(info).toHaveBeenCalledWith(`payment credited order=${id} source=operator credits=5`);
  expect((await getCreditSummary(userId, false)).credits).toBe(5);
  expect(await ledger()).toContainEqual(
    expect.objectContaining({ reason: "refund", delta: 5, note: "0" }),
  );
  await expect(review()).rejects.toMatchObject({ category: "ledger" });
  expect((await getCreditSummary(userId, false)).credits).toBe(5);
});

test.each(["paid", "refunded"])(
  "a %s order keeps its status after notes are cleared",
  async (status) => {
    const { id, paymentId, payment, payments, check, deliver } = await setup();
    const otherId = randomUUID();
    await deliver();
    const ref = status === "paid" ? otherId : paymentId;
    const order = (await findOrderById(id))!;
    await recordRefund(order, randomUUID(), 19900, (paise) => (paise ? 5 : 0), ref);
    expect((await findOrderById(id))?.status).toBe(status);
    await db.update(creditsLedger).set({ note: null }).where(eq(creditsLedger.paymentOrderId, id));
    if (status === "paid") await deliver();
    else {
      payments.mockResolvedValue(response([payment, { ...payment, cf_payment_id: otherId }]));
      await check();
    }
    expect((await findOrderById(id))?.status).toBe(status);
  },
);

test("the check alerts and leaves two part-refunded payments for review", async () => {
  const { id, userId, payment, payments, refunds, ledger, check } = await setup();
  const attempts = [payment, { ...payment, cf_payment_id: randomUUID() }];
  payments.mockResolvedValue(response(attempts));
  const fixture = new URL("../../../fixtures/cashfree/refund-success.json", import.meta.url);
  const body = JSON.parse(readFileSync(fixture, "utf8"));
  const data = attempts.map(({ cf_payment_id }) => ({
    ...body.data.refund,
    order_id: id,
    cf_payment_id,
    cf_refund_id: randomUUID(),
    refund_amount: 99.5,
  }));
  refunds.mockResolvedValue({ data } as Awaited<ReturnType<Cashfree["PGOrderFetchRefunds"]>>);
  for (const refund of data) await sendWebhook(JSON.stringify({ ...body, data: { refund } }));

  const before = await ledger();
  expect(before).toHaveLength(2);
  await check();
  expect(await ledger()).toEqual(before);
  expect(log.warn).toHaveBeenCalledWith(`alert kind=reconcile_payment order=${id} reason=refund`);
  expect(log.warn).toHaveBeenCalledWith(
    `alert kind=reconcile_payment order=${id} reason=multiple_payments`,
  );
  expect((await getCreditSummary(userId, false)).credits).toBe(0);
  expect(await getOrder(userId, id)).toEqual({
    id,
    credits: 5,
    status: "refunded",
    partialRefund: false,
    refundUnclear: true,
  });
});

test("a refund of the only successful payment leaves 0 credits", async () => {
  const { id, userId, paymentId, check, refunds, ledger } = await setup();
  const data = [{ refund_status: "SUCCESS", cf_payment_id: paymentId }];
  refunds.mockResolvedValue({ data } as unknown as Awaited<
    ReturnType<Cashfree["PGOrderFetchRefunds"]>
  >);
  await check();
  expect(await ledger()).toEqual([]);
  expect((await getCreditSummary(userId, false)).credits).toBe(0);
  expectAlert(id, "refund");
});

test.each(["provider", "ledger"])(
  "a %s refund without a payment ID requires review of both payments",
  async (source) => {
    const { id, payments, payment, check, refunds, ledger } = await setup();
    payments.mockResolvedValue(response([payment, { ...payment, cf_payment_id: randomUUID() }]));
    if (source === "provider") {
      refunds.mockResolvedValue({
        data: [{ refund_status: "SUCCESS" }],
      } as Awaited<ReturnType<Cashfree["PGOrderFetchRefunds"]>>);
    } else {
      await recordRefund((await findOrderById(id))!, randomUUID(), 19900, () => 5);
    }
    const before = await ledger();
    await check();
    expect(await ledger()).toEqual(before);
    expect(log.warn).toHaveBeenCalledWith(`alert kind=reconcile_payment order=${id} reason=refund`);
  },
);

test.each(["PENDING", "CANCELLED", "SUCCESS"])("a %s refund blocks credit", async (status) => {
  const { id, check, refunds, ledger } = await setup();
  refunds.mockResolvedValue({
    data: [{ refund_status: status }],
  } as Awaited<ReturnType<Cashfree["PGOrderFetchRefunds"]>>);
  await check();
  expect(await ledger()).toEqual([]);
  expectAlert(id, "refund");
});

test("a refund arriving during the provider read also blocks automatic credit", async () => {
  const { id, check, refunds, ledger } = await setup();
  const order = (await findOrderById(id))!;
  refunds.mockImplementationOnce(async () => {
    await recordRefund(order, randomUUID(), 19900, () => 5);
    return { data: [] } as unknown as Awaited<ReturnType<Cashfree["PGOrderFetchRefunds"]>>;
  });
  await check();
  expect(await ledger()).toMatchObject([{ reason: "refund", delta: 0, note: "19900" }]);
  expectAlert(id, "refund");
});

test("review fetches the exact dashboard ID and records one purchase across replays", async () => {
  const { id, payments, payment, detail, single, refunds, check, ledger, deliver } = await setup();
  const ref = "9007199254740993";
  const rounded = { ...payment, cf_payment_id: Number(ref) };
  payments.mockResolvedValue(response([rounded]));
  await check();
  expect(await ledger()).toEqual([]);
  expectAlert(id, "invalid_payment");
  detail(rounded);
  const info = vi.spyOn(log, "info");
  await recordReviewedPurchase(id, ref);
  expect(single).toHaveBeenCalledWith(id, ref, undefined, undefined, expect.anything());
  expect(info).toHaveBeenCalledExactlyOnceWith(
    `payment credited order=${id} source=operator credits=5`,
  );
  await expect(recordReviewedPurchase(id, ref)).rejects.toMatchObject({ category: "ledger" });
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
    await expect(review()).rejects.toMatchObject({ category: "mismatch" });
    expect(await ledger()).toEqual([]);
  },
);

test("different successes prefer the smallest ID and never replace a purchase", async () => {
  const { id, payment, payments, check, ledger } = await setup();
  const refs = ["2", "10", "10", "3"].map((prefix) => prefix + id);
  const attempts = refs.map((cf_payment_id) => ({ ...payment, cf_payment_id }));
  payments.mockResolvedValue(response(attempts));
  await check();
  expectAlert(id, "multiple_payments");
  const first = await ledger();
  expect(first).toMatchObject([{ paymentRef: refs[1], delta: 5 }]);
  expect(JSON.parse(first[0]!.note!)).toEqual({ [refs[0]!]: 19900, [refs[3]!]: 19900 });
  await check();
  expect(payments).toHaveBeenCalledTimes(2);
  expect(await ledger()).toEqual(first);
});

test("concurrent webhook and check leave one purchase and flag another success", async () => {
  const { id, payment, payments, check, deliver, ledger, paymentId } = await setup();
  await Promise.all([deliver(), check()]);
  expect(log.warn).not.toHaveBeenCalled();
  payments.mockResolvedValue(response([{ ...payment, cf_payment_id: randomUUID() }]));
  await check();
  expectAlert(id, "multiple_payments");
  expect(await ledger()).toMatchObject([{ paymentRef: paymentId, delta: 5 }]);
});

test.each(["purchase", "refund"] as const)("a %s reference needs review", async (reason) => {
  const { id, paymentId, userId, check, ledger } = await setup();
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
  expectAlert(id, "purchase_conflict");
});

test.each(["FAILED", "USER_DROPPED", "NOT_ATTEMPTED", "empty", "missing"])(
  "a final %s result leaves the order available to a late webhook",
  async (status) => {
    const { id, check, payments, ledger, deliver } = await setup();
    const info = vi.spyOn(log, "info");
    if (status === "missing") payments.mockRejectedValueOnce({ response: { status: 404 } });
    else {
      const attempts = status === "empty" ? [] : [{ payment_status: status }];
      payments.mockResolvedValue(response(attempts));
    }
    await check();
    expect(await ledger()).toEqual([]);
    expect(log.warn).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledExactlyOnceWith(
      `payment check order=${id} result=no_qualifying_payment`,
    );
    await deliver();
    expect(await ledger()).toMatchObject([{ delta: 5 }]);
  },
);

test.each(["pending", "missing_payment", "deleted_account"])(
  "the %s alert starts at the scheduled 24 hour check",
  async (reason) => {
    const { id, payments, deliver, ledger, schedule } = await setup([15, 60, 1440]);
    if (reason === "pending") {
      payments.mockResolvedValue(response([{ payment_status: "PENDING" }]));
    } else {
      await deliver();
      if (reason === "missing_payment") {
        payments.mockRejectedValue({ response: { status: 404 } });
      } else {
        await db.update(paymentOrders).set({ userId: null }).where(eq(paymentOrders.id, id));
        await db
          .update(creditsLedger)
          .set({ userId: null })
          .where(eq(creditsLedger.paymentOrderId, id));
      }
    }
    const checks = await schedule();
    expect(checks).toHaveLength(3);
    for (const job of checks.slice(0, 2)) {
      await reconcilePayment(id, job.runAfter);
      expect(log.warn).not.toHaveBeenCalled();
    }
    const final = checks[2]!.runAfter;
    await reconcilePayment(id, new Date(final.getTime() - 1));
    expect(log.warn).not.toHaveBeenCalled();
    await reconcilePayment(id, final);
    expectAlert(id, reason);
    if (reason !== "pending") expect(await ledger()).toMatchObject([{ delta: 5 }]);
  },
);

test.each(["CASHFREE_STUB", "CASHFREE_APP_ID", "CASHFREE_SECRET_KEY"] as const)(
  "unavailable configuration %s prevents provider reads",
  async (key) => {
    const { id, payments, single, check, review } = await setup();
    if (key === "CASHFREE_STUB") env[key] = true;
    else env[key] = undefined;
    await check();
    expectAlert(id, "configuration");
    await expect(review()).rejects.toMatchObject({ category: "configuration" });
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
  expectAlert(id, "missing_order");
});

test("a stale claim during a provider read cannot write a purchase", async () => {
  const { check, refunds, ledger } = await setup();
  let active = true;
  refunds.mockImplementationOnce(async () => {
    active = false;
    return { data: [] } as unknown as Awaited<ReturnType<Cashfree["PGOrderFetchRefunds"]>>;
  });
  await expect(jobClaim.run(async () => active, check)).rejects.toBeInstanceOf(ClaimLostError);
  expect(await ledger()).toEqual([]);
});

test("a check uses the current owner when deletion unlinks an order", async () => {
  const { id, refunds, ledger } = await setup();
  refunds.mockImplementationOnce(async () => {
    await db.update(paymentOrders).set({ userId: null }).where(eq(paymentOrders.id, id));
    return { data: [] } as unknown as Awaited<ReturnType<Cashfree["PGOrderFetchRefunds"]>>;
  });
  await reconcilePayment(id, new Date());
  expect(await ledger()).toMatchObject([{ userId: null, delta: 5 }]);
  expect(await findOrderById(id)).toMatchObject({ userId: null });
  expectAlert(id, "deleted_account");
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
  await expect(review()).rejects.toMatchObject({ category: "provider" });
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
  const { id, check, payments, refunds, ledger, deliver } = await setup();
  await deliver();
  await recordRefund((await findOrderById(id))!, randomUUID(), 19900, () => 5);
  const before = await ledger();
  await check();
  expect(payments).toHaveBeenCalledOnce();
  expect(refunds).not.toHaveBeenCalled();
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
  const { id, payment, payments, deliver, check, ledger } = await setup();
  const original = "z" + payment.cf_payment_id;
  await deliver(original);
  payments.mockResolvedValue(response([payment, { ...payment, cf_payment_id: original }]));
  await check();
  expectAlert(id, "multiple_payments");
  const note = JSON.stringify({ [payment.cf_payment_id]: 19900 });
  expect(await ledger()).toMatchObject([{ paymentRef: original, delta: 5, note }]);
});

test("the worker checks the ledger when a webhook commits during the refund read", async () => {
  const { check, refunds, deliver, ledger } = await setup();
  refunds.mockImplementationOnce(async () => {
    await deliver();
    return { data: [] } as unknown as Awaited<ReturnType<Cashfree["PGOrderFetchRefunds"]>>;
  });
  await check();
  expect(log.warn).not.toHaveBeenCalled();
  expect(await ledger()).toMatchObject([{ reason: "purchase", delta: 5 }]);
});

test("an early refund raises no missing payment alert before operator review", async () => {
  const { id, userId, payments, check, review, ledger } = await setup();
  const fixture = new URL("../../../fixtures/cashfree/refund-success.json", import.meta.url);
  const body = JSON.parse(readFileSync(fixture, "utf8"));
  body.data.refund.order_id = id;
  body.data.refund.cf_payment_id = randomUUID();
  body.data.refund.cf_refund_id = randomUUID();
  await sendWebhook(JSON.stringify(body));
  payments.mockResolvedValue(response([]));
  await check();
  expect(log.warn).not.toHaveBeenCalled();
  await review();
  expect(await getOrder(userId, id)).toMatchObject({ status: "paid", partialRefund: false });
  expect((await ledger()).map((row) => row.delta).sort()).toEqual([0, 5]);
  expect((await getCreditSummary(userId, false)).credits).toBe(5);
});

test.each(["webhook", "operator"])("a %s purchase can follow a ledger refund", async (path) => {
  const { id, userId, paymentId, ledger, deliver, review } = await setup();
  await recordRefund((await findOrderById(id))!, randomUUID(), 19900, () => 5);
  if (path === "webhook") await deliver();
  else await review();
  expect(await findOrderById(id)).toMatchObject({
    status: "refunded",
    providerPaymentId: paymentId,
    paidAt: expect.any(Date),
  });
  expect((await getCreditSummary(userId, false)).credits).toBe(0);
  const rows = await ledger();
  expect(rows).toHaveLength(3);
  expect(rows).toContainEqual(
    expect.objectContaining({ reason: "refund", delta: 0, note: "19900" }),
  );
  expect(rows).toContainEqual(expect.objectContaining({ reason: "refund", delta: -5, note: "0" }));
  expect(rows).toContainEqual(
    expect.objectContaining({ reason: "purchase", paymentRef: paymentId, delta: 5 }),
  );
});

test.each(["payments", "refunds"])("a lost claim stops the %s read", async (read) => {
  const { check, payments, payment, refunds, ledger } = await setup();
  let active = read === "refunds";
  payments.mockImplementationOnce(async () => {
    active = false;
    return response([payment]);
  });
  await expect(jobClaim.run(async () => active, check)).rejects.toBeInstanceOf(ClaimLostError);
  expect(payments).toHaveBeenCalledTimes(read === "refunds" ? 1 : 0);
  expect(refunds).not.toHaveBeenCalled();
  expect(await ledger()).toEqual([]);
});

test("a concurrent purchase keeps the other successful payment in its note", async () => {
  const { id, check, paymentId, refunds, deliver, ledger } = await setup();
  const original = randomUUID();
  refunds.mockImplementationOnce(async () => {
    await deliver(original);
    return { data: [] } as unknown as Awaited<ReturnType<Cashfree["PGOrderFetchRefunds"]>>;
  });
  await check();
  expectAlert(id, "multiple_payments");
  const note = JSON.stringify({ [paymentId]: 19900 });
  expect(await ledger()).toMatchObject([{ paymentRef: original, delta: 5, note }]);
});
