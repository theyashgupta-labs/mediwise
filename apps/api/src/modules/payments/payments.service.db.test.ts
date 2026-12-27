import { Cashfree } from "cashfree-pg";
import { and, eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { handleError } from "../../common/problem.js";
import { env } from "../../config/env.js";
import { db } from "../../db/client.js";
import { creditsLedger, jobs } from "../../db/schema.js";
import type { AuthEnv } from "../../middleware/auth.js";
import { getCreditSummary } from "../credits/index.js";
import { meRoutes } from "../me/index.js";
import { findOrderById, insertOrder } from "./payments.repo.js";
import { createOrder, getOrder, handleWebhook } from "./payments.service.js";

vi.mock("../../lib/delete-sign-in.js", () => ({ deleteSignIn: async () => undefined }));
vi.mock("../../lib/storage.js", () => ({ remove: async () => undefined }));

const secretKey = "test-cashfree-secret";
const fixture = (name: string) =>
  readFileSync(new URL(`../../../fixtures/cashfree/${name}`, import.meta.url), "utf8");
const paymentBody = fixture("payment-success.json");
const refundBody = fixture("refund-success.json");

beforeEach(() => {
  env.CASHFREE_APP_ID = "test-app-id";
  env.CASHFREE_SECRET_KEY = secretKey;
});

function refund(payment: string | null | undefined, amount = 19900) {
  return { payment, amount, refundId: randomUUID() };
}

type Delivery = string | ReturnType<typeof refund>;

async function sendWebhook(body: string) {
  const timestamp = "1791830000000";
  const signature = createHmac("sha256", secretKey)
    .update(timestamp + body)
    .digest("base64");
  const headers: Record<string, string> = {
    "x-webhook-timestamp": timestamp,
    "x-webhook-signature": signature,
  };
  await handleWebhook(body, (name) => headers[name]);
}

function checkout() {
  const userId = randomUUID();
  const create = vi
    .spyOn(Cashfree.prototype, "PGCreateOrder")
    .mockRejectedValue(new Error("offline"));
  onTestFinished(async () => {
    const requests = create.mock.calls.slice();
    create.mockRestore();
    for (const [request] of requests) {
      await db.delete(jobs).where(sql`${jobs.payload}->>'orderId' = ${request.order_id}`);
    }
  });
  const buy = () => createOrder(userId, "buyer@example.com", "pack_5");
  async function removeAccount() {
    const app = new Hono<AuthEnv>()
      .use(async (c, next) => {
        c.set("userId", userId);
        await next();
      })
      .route("/me", meRoutes)
      .onError(handleError);
    const response = await app.request("/me", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ confirm: "DELETE" }),
    });
    expect(response.status).toBe(204);
  }
  function orderId() {
    expect(create).toHaveBeenCalledTimes(1);
    return create.mock.calls[0]![0].order_id!;
  }
  return { userId, create, buy, removeAccount, orderId };
}

function reply(sessionId?: string) {
  return { data: { payment_session_id: sessionId } } as Awaited<
    ReturnType<Cashfree["PGCreateOrder"]>
  >;
}

async function expectSchedule(orderId: string) {
  const checks = await db
    .select()
    .from(jobs)
    .where(sql`${jobs.payload}->>'orderId' = ${orderId}`)
    .orderBy(jobs.runAfter);
  const order = (await findOrderById(orderId))!;
  const start = order.createdAt.getTime();
  const minutes = checks.map((row) => (row.runAfter.getTime() - start) / 60_000);
  expect(minutes).toEqual([15, 60, 1440]);
  for (const check of checks) {
    expect(check).toMatchObject({ kind: "reconcile_payment", status: "queued", userId: null });
    expect(check.payload).toEqual({ orderId });
  }
}

test("Cashfree receives the committed order ID and price once", async () => {
  const { userId, create, buy } = checkout();
  create.mockImplementationOnce(async (request) => {
    await expectSchedule(request.order_id!);
    expect(await findOrderById(request.order_id!)).toMatchObject({
      userId,
      packId: "pack_5",
      credits: 5,
      amount: 19900,
      status: "created",
    });
    return reply("session_test");
  });
  const order = await buy();
  expect(create.mock.calls.map(([request]) => request)).toMatchObject([
    { order_id: order.id, order_amount: 199, order_currency: "INR" },
  ]);
  expect(order.sessionId).toBe("session_test");
});

test.each(["offline", "missing session"])(
  "a create failure leaves the order created without credits (%s)",
  async (failure) => {
    const { create, buy, orderId } = checkout();
    if (failure === "missing session") create.mockResolvedValueOnce(reply());
    await expect(buy()).rejects.toThrow(
      failure === "offline" ? "offline" : "Cashfree returned no payment session",
    );
    const id = orderId();
    await expectSchedule(id);
    expect(await findOrderById(id)).toMatchObject({
      status: "created",
      paidAt: null,
      providerPaymentId: null,
    });
    expect(await db.$count(creditsLedger, eq(creditsLedger.paymentOrderId, id))).toBe(0);
  },
);

test("a deleted account fails the order insert before Cashfree receives a request", async () => {
  const { create, buy, removeAccount } = checkout();
  await removeAccount();
  await expect(buy()).rejects.toMatchObject({ status: 401 });
  expect(create).not.toHaveBeenCalled();
});

test.each(["success", "failure"])(
  "a payment during create stays paid with one purchase after create %s",
  async (result) => {
    const { create, buy, orderId } = checkout();
    const paymentId = randomUUID();
    create.mockImplementationOnce(async (request) => {
      const body = JSON.parse(paymentBody);
      body.data.order.order_id = request.order_id;
      body.data.payment.cf_payment_id = paymentId;
      await sendWebhook(JSON.stringify(body));
      if (result === "failure") throw new Error("offline");
      return reply("session_test");
    });
    if (result === "failure") await expect(buy()).rejects.toThrow("offline");
    else await expect(buy()).resolves.toMatchObject({ sessionId: "session_test" });
    const id = orderId();
    await expectSchedule(id);
    expect(await findOrderById(id)).toMatchObject({ status: "paid", providerPaymentId: paymentId });
    const rows = await db.select().from(creditsLedger).where(eq(creditsLedger.paymentOrderId, id));
    expect(rows).toMatchObject([{ reason: "purchase", delta: 5, paymentRef: paymentId }]);
  },
);

test("deletion during create removes ownership and prevents a checkout session", async () => {
  const { create, buy, removeAccount, orderId } = checkout();
  create.mockImplementationOnce(async () => {
    await removeAccount();
    return reply("session_test");
  });
  await expect(buy()).rejects.toMatchObject({ status: 404 });
  const id = orderId();
  await expectSchedule(id);
  expect(await findOrderById(id)).toMatchObject({ userId: null, status: "created" });
});

async function newOrder(...payments: string[]) {
  const id = randomUUID();
  const userId = randomUUID();
  await insertOrder({ id, userId, packId: "pack_5", credits: 5, amount: 19900 });

  async function deliver(event: Delivery, paymentAmount = 19900) {
    if (typeof event === "string") {
      const body = JSON.parse(paymentBody);
      body.data.order.order_id = id;
      body.data.payment.cf_payment_id = `${id}-${event}`;
      body.data.payment.payment_amount = paymentAmount / 100;
      await sendWebhook(JSON.stringify(body));
    } else {
      const body = JSON.parse(refundBody);
      body.data.refund.order_id = id;
      body.data.refund.cf_payment_id =
        event.payment == null ? event.payment : `${id}-${event.payment}`;
      body.data.refund.cf_refund_id = event.refundId;
      body.data.refund.refund_amount = event.amount / 100;
      await sendWebhook(JSON.stringify(body));
    }
  }

  async function deltas() {
    const rows = await db
      .select({ delta: creditsLedger.delta })
      .from(creditsLedger)
      .where(and(eq(creditsLedger.paymentOrderId, id), eq(creditsLedger.reason, "refund")))
      .orderBy(creditsLedger.delta);
    return rows.map((row) => row.delta);
  }

  async function expectState(balance: number, status: "paid" | "refunded", refunds: number[]) {
    expect({
      balance: (await getCreditSummary(userId, false)).credits,
      status: (await findOrderById(id))?.status,
      refunds: await deltas(),
    }).toEqual({ balance, status, refunds });
  }

  for (const payment of payments) await deliver(payment);
  return { id, userId, deliver, deltas, expectState };
}

test("a paid order reports no partial refund and exposes no amounts", async () => {
  const { userId, id } = await newOrder("P1");
  expect(await getOrder(userId, id)).toEqual({
    id,
    status: "paid",
    credits: 5,
    partialRefund: false,
  });
});

test.each([
  { amounts: [19900], partialRefund: false },
  { amounts: [19899], partialRefund: true },
  { amounts: [9950, 9950], partialRefund: false },
])("refunds of $amounts paise are partial=$partialRefund", async ({ amounts, partialRefund }) => {
  const { userId, id, deliver } = await newOrder("P1");
  for (const amount of amounts) await deliver(refund("P1", amount));
  expect(await getOrder(userId, id)).toEqual({ id, status: "refunded", credits: 5, partialRefund });
});

test.each([
  { amount: 19900, balance: 0, delta: -5 },
  { amount: 9950, balance: 2, delta: -3 },
])("an early refund of $amount preserves the ledger", async ({ amount, balance, delta }) => {
  for (const payments of [["P1"], ["P1", "P2"], ["P2", "P1"]]) {
    const { userId, id, deliver, expectState } = await newOrder();
    await deliver(refund("P2", amount));
    for (const payment of payments) await deliver(payment);
    await expectState(balance, "refunded", [delta]);
    expect((await getOrder(userId, id)).partialRefund).toBe(true);
  }

  for (const payment of ["P1", undefined]) {
    const { userId, id, deliver, expectState } = await newOrder();
    await deliver(refund(payment, amount));
    await deliver("P1");
    await expectState(balance, "refunded", [delta]);
    expect((await getOrder(userId, id)).partialRefund).toBe(amount < 19900);
  }

  const { userId, id, deliver, expectState } = await newOrder();
  await deliver(refund("P2", amount));
  await deliver("P1");
  await deliver(refund("P1"));
  await expectState(0, "refunded", [delta, -5 - delta]);
  expect((await getOrder(userId, id)).partialRefund).toBe(amount < 19900);
});

test("two half refunds on different payments leave half the money outstanding", async () => {
  const { userId, id, deliver, expectState } = await newOrder();
  await deliver(refund("P2", 9950));
  await deliver("P1");
  await deliver(refund("P1", 9950));
  await expectState(0, "refunded", [-3, -2]);
  expect((await getOrder(userId, id)).partialRefund).toBe(true);
  await deliver("P2");
  await deliver(refund("P1", 9950));
  await deliver(refund("P2", 9950));
  await expectState(0, "refunded", [-3, -2, 0, 0]);
  expect((await getOrder(userId, id)).partialRefund).toBe(false);
});

test("one refund with no recorded amount suppresses the partial refund message", async () => {
  const { userId, id, deliver, expectState } = await newOrder("P1");
  const first = refund("P1", 9950);
  await deliver(first);
  await deliver(refund("P1", 9950));
  await db
    .update(creditsLedger)
    .set({ note: null })
    .where(eq(creditsLedger.paymentRef, first.refundId));
  await expectState(0, "refunded", [-3, -2]);
  expect((await getOrder(userId, id)).partialRefund).toBe(false);
});

test("a partial refund before payment stays partial after the purchase posts", async () => {
  const { userId, id, deliver, expectState } = await newOrder();
  await deliver(refund("P1", 9950));
  const expected = { id, status: "refunded", credits: 5, partialRefund: true };
  expect(await getOrder(userId, id)).toEqual(expected);
  await deliver("P1");
  expect(await getOrder(userId, id)).toEqual(expected);
  await expectState(2, "refunded", [-3]);
});

test("returning an extra payment does not count toward the price refund", async () => {
  const { userId, id, deliver } = await newOrder("P1", "P2");
  await deliver(refund("P2"));
  expect(await getOrder(userId, id)).toMatchObject({ status: "paid", partialRefund: false });
  await deliver(refund("P1", 9950));
  expect(await getOrder(userId, id)).toEqual({
    id,
    status: "refunded",
    credits: 5,
    partialRefund: true,
  });
});

test("another user cannot read a partially refunded order", async () => {
  const { id, deliver } = await newOrder("P1");
  await deliver(refund("P1", 9950));
  await expect(getOrder(randomUUID(), id)).rejects.toMatchObject({ status: 404 });
});

test.each(["P2", "P1"])("refunding %s keeps the pack until the next refund", async (first) => {
  const order = await newOrder("P1", "P2");
  await order.deliver(refund(first));
  await order.expectState(5, "paid", [0]);

  await order.deliver(refund(first === "P1" ? "P2" : "P1"));
  await order.expectState(0, "refunded", [-5, 0]);
});

test("a refund identifies a second payment without its success webhook", async () => {
  const order = await newOrder("P1");
  await order.deliver(refund("P2"));
  await order.expectState(5, "paid", [0]);
});

test("a late success for a refunded payment counts that payment only once", async () => {
  const order = await newOrder("P1");
  await order.deliver(refund("P2"));
  await order.deliver("P2");
  await order.expectState(5, "paid", [0]);
  await order.deliver(refund("P1"));
  await order.expectState(0, "refunded", [-5, 0]);
});

test("a repeated success webhook leaves one payment to refund", async () => {
  const order = await newOrder("P1", "P1");
  await order.deliver(refund("P1"));
  await order.expectState(0, "refunded", [-5]);
});

test("three payments keep the pack until the third refund", async () => {
  const order = await newOrder("P1", "P2", "P3");
  await order.deliver(refund("P1"));
  await order.expectState(5, "paid", [0]);
  await order.deliver(refund("P2"));
  await order.expectState(5, "paid", [0, 0]);
  await order.deliver(refund("P3"));
  await order.expectState(0, "refunded", [-5, 0, 0]);
});

test("half refunds debit only the running total above the extra payment", async () => {
  const order = await newOrder("P1", "P2");
  await order.deliver(refund("P1", 9950));
  await order.expectState(5, "paid", [0]);
  await order.deliver(refund("P2", 9950));
  await order.expectState(5, "paid", [0, 0]);
  await order.deliver(refund("P1", 9950));
  await order.expectState(2, "refunded", [-3, 0, 0]);
});

test("replaying a refund leaves the ledger, balance and order unchanged", async () => {
  const order = await newOrder("P1", "P2");
  const event = refund("P2");
  await order.deliver(event);
  await order.expectState(5, "paid", [0]);
  await order.deliver(event);
  await order.expectState(5, "paid", [0]);
});

test.each([100, 9900])("a rejected payment covers only its refund of %i paise", async (amount) => {
  const order = await newOrder("P1");
  await order.deliver("P2", amount);
  await order.deliver(refund("P2", amount));
  await order.expectState(5, "paid", [0]);
  await order.deliver(refund("P1"));
  await order.expectState(0, "refunded", [-5, 0]);
});

test("two half refunds account for a payment whose success never arrived", async () => {
  const order = await newOrder("P1");
  await order.deliver(refund("P2", 9950));
  await order.expectState(5, "paid", [0]);
  await order.deliver(refund("P2", 9950));
  await order.expectState(5, "paid", [0, 0]);
  await order.deliver(refund("P1"));
  await order.expectState(0, "refunded", [-5, 0, 0]);
});

test("a late success raises the amount covered from a partial refund to the full price", async () => {
  const order = await newOrder("P1");
  await order.deliver(refund("P2", 9950));
  await order.deliver("P2");
  await order.deliver(refund("P1", 9950));
  await order.expectState(5, "paid", [0, 0]);
  await order.deliver(refund("P1", 9950));
  await order.expectState(2, "refunded", [-3, 0, 0]);
});

test("two replays of a partial refund do not increase the amount covered", async () => {
  const order = await newOrder("P1");
  const partial = refund("P2", 5000);
  for (let i = 0; i < 3; i++) {
    await order.deliver(partial);
    await order.expectState(5, "paid", [0]);
  }
  await order.deliver(refund("P1"));
  await order.expectState(0, "refunded", [-5, 0]);
});

test.each([
  { name: "null", payment: null },
  { name: "missing", payment: undefined },
])("a $name payment ID uses only known extra payments", async ({ payment }) => {
  const single = await newOrder("P1");
  await single.deliver(refund(payment));
  await single.expectState(0, "refunded", [-5]);

  const duplicate = await newOrder("P1", "P2");
  await duplicate.deliver(refund(payment));
  await duplicate.expectState(5, "paid", [0]);
  await duplicate.deliver(refund(payment));
  await duplicate.expectState(0, "refunded", [-5, 0]);
});

test("two concurrent payments keep the pack after one refund", async () => {
  const order = await newOrder();
  await Promise.all([order.deliver("P1"), order.deliver("P2")]);
  await order.expectState(5, "paid", []);
  await order.deliver(refund("P1"));
  await order.expectState(5, "paid", [0]);
});

const smallRefund = refund("P1", 1800);
test.each([
  { name: "a replay", events: ["P1", smallRefund, smallRefund, refund("P1", 100)], expected: 0 },
  {
    name: "a refund before purchase",
    events: [refund("P2", 9950), "P1", refund("P1")],
    expected: 5,
  },
  { name: "a late payment", events: ["P1", refund("P1", 9950), "P2", refund("P2")], expected: 3 },
  { name: "two full refunds", events: ["P1", "P2", refund("P2"), refund("P1")], expected: 5 },
])("the debit stays within the single-payment limit after $name", async ({ events, expected }) => {
  const order = await newOrder();
  const seen = new Set<string>();
  let totalRefunded = 0;
  let debit = 0;
  for (const event of events) {
    await order.deliver(event);
    if (typeof event !== "string" && !seen.has(event.refundId)) {
      seen.add(event.refundId);
      totalRefunded += event.amount;
    }
    debit = (await order.deltas()).reduce((sum, delta) => sum - delta, 0);
    expect(debit).toBeLessThanOrEqual(Math.min(5, Math.round((5 * totalRefunded) / 19900)));
  }
  expect(debit).toBe(expected);
});

test("a stub checkout never schedules provider reads", async () => {
  const { buy, create } = checkout();
  env.CASHFREE_STUB = true;
  try {
    const { id, sessionId } = await buy();
    expect(sessionId).toBe(`session_stub_${id}`);
    expect(create).not.toHaveBeenCalled();
    expect(await db.$count(jobs, sql`${jobs.payload}->>'orderId' = ${id}`)).toBe(0);
  } finally {
    env.CASHFREE_STUB = false;
  }
});

test("another checkout has its own ID and requires its own payment", async () => {
  const { buy, create, userId } = checkout();
  create.mockResolvedValue(reply("session_test"));
  const first = await buy();
  const second = await buy();
  expect(first.id).not.toBe(second.id);
  for (const [index, order] of [first, second].entries()) {
    await expectSchedule(order.id);
    const body = JSON.parse(paymentBody);
    body.data.order.order_id = order.id;
    body.data.payment.cf_payment_id = randomUUID();
    await sendWebhook(JSON.stringify(body));
    expect((await getCreditSummary(userId, false)).credits).toBe((index + 1) * 5);
  }
});
