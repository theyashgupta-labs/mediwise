import { Cashfree } from "cashfree-pg";
import { and, eq, inArray, sql } from "drizzle-orm";
import { Hono } from "hono";
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { handleError } from "../../common/problem.js";
import { env } from "../../config/env.js";
import { db } from "../../db/client.js";
import { creditsLedger, jobs, paymentOrders } from "../../db/schema.js";
import type { AuthEnv } from "../../middleware/auth.js";
import { log } from "../../middleware/logger.js";
import { getCreditSummary } from "../credits/index.js";
import { meRoutes } from "../me/index.js";
import { findOrderById, findOrderLedger, insertOrder, recordPurchase } from "./payments.repo.js";
import { paymentsRoutes } from "./payments.routes.js";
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

async function expectSchedule(orderId: string, status: "queued" | "done" = "queued") {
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
    expect(check).toMatchObject({
      kind: "reconcile_payment",
      status,
      error: status === "done" ? "order_create_failed" : null,
      userId: null,
    });
    expect(check.payload).toEqual({ orderId });
  }
}

const unpaidMessage =
  "We have no payment confirmation for 5 of your orders from the last 24 hours. Try again later.";
const hourlyMessage = "You started 10 orders in one hour. Try again later.";

function availableCheckout() {
  const buyer = checkout();
  buyer.create.mockResolvedValue(reply("session_test"));
  return buyer;
}

async function seedOrders(
  userId: string,
  count: number,
  status: "created" | "paid" | "refunded",
  minutesAgo = 0,
) {
  await db.insert(paymentOrders).values(
    Array.from({ length: count }, () => ({
      id: randomUUID(),
      userId,
      packId: "pack_5",
      credits: 5,
      amount: 19900,
      status,
      createdAt: sql`now() - make_interval(mins => ${minutesAgo}::int)`,
    })),
  );
}

function paymentApp(userId: string) {
  const enabled = env.PAYMENTS_ENABLED;
  env.PAYMENTS_ENABLED = true;
  onTestFinished(() => {
    env.PAYMENTS_ENABLED = enabled;
  });
  return new Hono<AuthEnv>()
    .use(async (c, next) => {
      c.set("userId", userId);
      c.set("email", "buyer@example.com");
      await next();
    })
    .route("/payments", paymentsRoutes)
    .onError(handleError);
}

test("a sixth unpaid order in 24 hours creates no order, job or Cashfree request", async () => {
  const { userId, buy, create } = availableCheckout();
  await seedOrders(userId, 5, "created", 1439);
  const checks = () => db.$count(jobs, eq(jobs.kind, "reconcile_payment"));
  const before = await checks();

  await expect(buy()).rejects.toMatchObject({ status: 429, message: unpaidMessage });
  expect(await db.$count(paymentOrders, eq(paymentOrders.userId, userId))).toBe(5);
  expect(await checks()).toBe(before);
  expect(create).not.toHaveBeenCalled();
});

test("an unpaid order older than 24 hours leaves one slot for a fifth recent order", async () => {
  const { userId, buy } = availableCheckout();
  await seedOrders(userId, 4, "created");
  await seedOrders(userId, 1, "created", 1441);
  await buy();
  await expect(buy()).rejects.toMatchObject({ status: 429, message: unpaidMessage });
});

test("paid and refunded orders leave the fifth unpaid slot open", async () => {
  const { userId, buy } = availableCheckout();
  await seedOrders(userId, 4, "created");
  await seedOrders(userId, 1, "paid");
  await seedOrders(userId, 1, "refunded");
  await buy();
  await expect(buy()).rejects.toMatchObject({ status: 429, message: unpaidMessage });
});

test("ten paid orders in the last hour prevent an eleventh order", async () => {
  const { userId, buy, create } = availableCheckout();
  await seedOrders(userId, 10, "paid", 59);
  await expect(buy()).rejects.toMatchObject({ status: 429, message: hourlyMessage });
  expect(create).not.toHaveBeenCalled();
});

test("the hourly limit counts all statuses but excludes orders over an hour old", async () => {
  const { userId, buy } = availableCheckout();
  await seedOrders(userId, 1, "paid", 61);
  await seedOrders(userId, 8, "paid");
  await seedOrders(userId, 1, "refunded");
  await buy();
  await expect(buy()).rejects.toMatchObject({ status: 429, message: hourlyMessage });
});

test("the unpaid message takes priority when both limits apply", async () => {
  const { userId, buy } = availableCheckout();
  await seedOrders(userId, 5, "created");
  await seedOrders(userId, 5, "paid");
  await expect(buy()).rejects.toMatchObject({ status: 429, message: unpaidMessage });
});

test("exactly five of twenty parallel orders succeed for a new user", async () => {
  const { userId, buy, create } = availableCheckout();
  const results = await Promise.allSettled(Array.from({ length: 20 }, buy));
  const refused = results.filter((result) => result.status === "rejected");
  expect(refused).toHaveLength(15);
  for (const result of refused) {
    expect(result.reason).toMatchObject({ status: 429, message: unpaidMessage });
  }
  expect(await db.$count(paymentOrders, eq(paymentOrders.userId, userId))).toBe(5);
  expect(create).toHaveBeenCalledTimes(5);
});

test("another user can start checkout when the first user reaches both limits", async () => {
  const { userId, buy } = availableCheckout();
  await seedOrders(userId, 5, "created");
  await seedOrders(userId, 5, "paid");
  const other = await createOrder(randomUUID(), "other@example.com", "pack_5");
  expect(other.sessionId).toBe("session_test");
  await expect(buy()).rejects.toMatchObject({ status: 429 });
});

test("a signed payment at the unpaid limit credits the buyer and frees one slot", async () => {
  const { userId, buy } = availableCheckout();
  const app = paymentApp(userId);
  const { id } = await buy();
  await seedOrders(userId, 4, "created");
  const path = `/payments/orders/${id}`;
  expect(await (await app.request(path)).json()).toMatchObject({
    id,
    status: "created",
    refundUnclear: false,
  });

  const body = JSON.parse(paymentBody);
  body.data.order.order_id = id;
  body.data.payment.cf_payment_id = randomUUID();
  await sendWebhook(JSON.stringify(body));
  expect((await getCreditSummary(userId, false)).credits).toBe(5);
  const response = await app.request(path);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    id,
    status: "paid",
    credits: 5,
    partialRefund: false,
    refundUnclear: false,
  });
  await buy();
  await expect(buy()).rejects.toMatchObject({ status: 429, message: unpaidMessage });
});

test.each([
  { status: "created", count: 5, language: "en", title: unpaidMessage },
  {
    status: "created",
    count: 5,
    language: "hi",
    title: "पिछले 24 घंटे के आपके 5 ऑर्डर के पेमेंट की पुष्टि हमें नहीं मिली है। बाद में फिर से कोशिश करें।",
  },
  { status: "paid", count: 10, language: "en", title: hourlyMessage },
  {
    status: "paid",
    count: 10,
    language: "hi",
    title: "आपने एक घंटे में 10 ऑर्डर शुरू किए हैं। बाद में फिर से कोशिश करें।",
  },
] as const)("POST returns 429 in $language after $count $status orders", async (scenario) => {
  const { status, count, language, title } = scenario;
  const { userId } = availableCheckout();
  await seedOrders(userId, count, status);
  const response = await paymentApp(userId).request("/payments/orders", {
    method: "POST",
    headers: { "Content-Type": "application/json", "accept-language": language },
    body: JSON.stringify({ packId: "pack_5" }),
  });
  expect(response.status).toBe(429);
  expect(response.headers.get("Content-Type")).toContain("application/problem+json");
  expect(await response.json()).toMatchObject({ status: 429, title });
});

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

test("six failed creates leave room for a successful checkout", async () => {
  const { create, buy } = checkout();
  const error = new Error("timeout");
  create.mockRejectedValue(error);
  for (let i = 0; i < 6; i++) await expect(buy()).rejects.toBe(error);
  create.mockResolvedValueOnce(reply("session_test"));
  await expect(buy()).resolves.toMatchObject({ sessionId: "session_test" });
});

test("ten failed creates in one hour block the eleventh order", async () => {
  const { buy } = checkout();
  for (let i = 0; i < 10; i++) await expect(buy()).rejects.toThrow("offline");
  await expect(buy()).rejects.toMatchObject({ status: 429, message: hourlyMessage });
});

test("a failed create preserves unpaid slots in use by both buyers", async () => {
  const { userId, create, buy } = availableCheckout();
  const otherId = randomUUID();
  const otherBuy = () => createOrder(otherId, "other@example.com", "pack_5");
  const first = await buy();
  const other = await otherBuy();
  create.mockRejectedValueOnce(new Error("offline"));
  await expect(buy()).rejects.toThrow("offline");
  await expectSchedule(first.id);
  await expectSchedule(other.id);
  await seedOrders(userId, 4, "created");
  await seedOrders(otherId, 4, "created");
  await expect(buy()).rejects.toMatchObject({ status: 429, message: unpaidMessage });
  await expect(otherBuy()).rejects.toMatchObject({ status: 429, message: unpaidMessage });
});

test("a signed payment after a failed create credits the buyer once", async () => {
  const { userId, buy, orderId } = checkout();
  await expect(buy()).rejects.toThrow("offline");
  const id = orderId();
  const body = JSON.parse(paymentBody);
  body.data.order.order_id = id;
  body.data.payment.cf_payment_id = randomUUID();
  await sendWebhook(JSON.stringify(body));
  await sendWebhook(JSON.stringify(body));
  expect(await getOrder(userId, id)).toMatchObject({ status: "paid" });
  expect((await getCreditSummary(userId, false)).credits).toBe(5);
  expect(await db.$count(creditsLedger, eq(creditsLedger.paymentOrderId, id))).toBe(1);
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
    await expectSchedule(id, "done");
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
    await expectSchedule(id, result === "failure" ? "done" : "queued");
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

test.each([
  { amount: 0, credits: 5 },
  { amount: 9950, credits: 2 },
  { amount: 19900, credits: 0 },
])("the webhook logs $credits credits after $amount paise in refunds", async (scenario) => {
  const { id, deliver } = await newOrder();
  if (scenario.amount) await deliver(refund("P1", scenario.amount));
  const info = vi.spyOn(log, "info");
  onTestFinished(() => {
    info.mockRestore();
  });
  await deliver("P1");
  await deliver("P1");
  expect(info).toHaveBeenCalledExactlyOnceWith(
    `payment credited order=${id} credits=${scenario.credits}`,
  );
});

test("a later payment webhook logs only the three restored credits", async () => {
  const { id, deliver } = await newOrder("P1");
  await deliver(refund("P1", 9950));
  const info = vi.spyOn(log, "info");
  onTestFinished(() => {
    info.mockRestore();
  });
  await deliver("P2");
  expect(info).toHaveBeenCalledExactlyOnceWith(`payment credited order=${id} credits=3`);
});

test("a stored refund status with a paid ledger reports an unclear refund", async () => {
  const { id, userId } = await newOrder("P1");
  await db.update(paymentOrders).set({ status: "refunded" }).where(eq(paymentOrders.id, id));
  expect(await getOrder(userId, id)).toEqual({
    id,
    status: "refunded",
    credits: 5,
    partialRefund: false,
    refundUnclear: true,
  });
});

test("an order with a cleared refund amount and three debited credits reports doubt", async () => {
  const { id, userId, deliver } = await newOrder("P1");
  const half = refund("P1", 9950);
  await deliver(half);
  await db
    .update(creditsLedger)
    .set({ note: null })
    .where(eq(creditsLedger.paymentRef, half.refundId));
  expect(await getOrder(userId, id)).toEqual({
    id,
    status: "refunded",
    credits: 5,
    partialRefund: false,
    refundUnclear: true,
  });
});

async function refundWithId(orderId: string, paymentId: string, amount = 19900) {
  const body = JSON.parse(refundBody);
  body.data.refund.order_id = orderId;
  body.data.refund.cf_payment_id = paymentId;
  body.data.refund.refund_amount = amount / 100;
  body.data.refund.cf_refund_id = randomUUID();
  await sendWebhook(JSON.stringify(body));
}

test.each([
  { amount: 19900, debit: 5, net: 0 },
  { amount: 9950, debit: 3, net: 2 },
])("a $amount paise refund before deletion leaves $net credits after payment", async (scenario) => {
  const { buy, removeAccount } = availableCheckout();
  const { id } = await buy();
  const paymentId = randomUUID();
  await refundWithId(id, paymentId, scenario.amount);
  await removeAccount();
  expect(await findOrderById(id)).toMatchObject({ userId: null });
  const ledger = () =>
    db
      .select({
        userId: creditsLedger.userId,
        reason: creditsLedger.reason,
        note: creditsLedger.note,
        delta: creditsLedger.delta,
      })
      .from(creditsLedger)
      .where(eq(creditsLedger.paymentOrderId, id))
      .orderBy(creditsLedger.delta);
  const stored = { userId: null, reason: "refund", note: String(scenario.amount), delta: 0 };
  expect(await ledger()).toEqual([stored]);

  const body = JSON.parse(paymentBody);
  body.data.order.order_id = id;
  body.data.payment.cf_payment_id = paymentId;
  await sendWebhook(JSON.stringify(body));
  const rows = await ledger();
  expect(rows).toEqual([
    { userId: null, reason: "refund", note: "0", delta: -scenario.debit },
    stored,
    { userId: null, reason: "purchase", note: null, delta: 5 },
  ]);
  expect(rows.reduce((sum, row) => sum + row.delta, 0)).toBe(scenario.net);
});

test("deletion clears grant and report refund notes", async () => {
  const { userId, removeAccount } = checkout();
  const ids = [randomUUID(), randomUUID()] as const;
  await db.insert(creditsLedger).values([
    { id: ids[0], userId, reason: "grant", delta: 5, note: "test grant" },
    { id: ids[1], userId, reason: "refund", delta: 1, reportId: randomUUID(), note: "test refund" },
  ]);
  await removeAccount();
  const rows = await db
    .select({ userId: creditsLedger.userId, note: creditsLedger.note })
    .from(creditsLedger)
    .where(inArray(creditsLedger.id, [...ids]));
  expect(rows).toEqual([
    { userId: null, note: null },
    { userId: null, note: null },
  ]);
});

test.each(["paid", "refunded"])(
  "a %s order ends refunded when the second refund follows account deletion",
  async (status) => {
    const { buy, removeAccount } = availableCheckout();
    const { id } = await buy();
    const first = randomUUID();
    const second = randomUUID();
    const body = JSON.parse(paymentBody);
    body.data.order.order_id = id;
    body.data.payment.cf_payment_id = first;
    await sendWebhook(JSON.stringify(body));
    body.data.payment.cf_payment_id = second;
    if (status === "paid") await sendWebhook(JSON.stringify(body));
    await refundWithId(id, first);
    await removeAccount();
    if (status === "refunded") await sendWebhook(JSON.stringify(body));
    expect(await findOrderById(id)).toMatchObject({ userId: null, status });

    await refundWithId(id, second);
    expect(await findOrderById(id)).toMatchObject({ userId: null, status: "refunded" });
    const refunds = await db
      .select({ note: creditsLedger.note })
      .from(creditsLedger)
      .where(and(eq(creditsLedger.paymentOrderId, id), eq(creditsLedger.reason, "refund")));
    expect(refunds).toHaveLength(2);
    expect(refunds).toContainEqual({ note: null });
    expect(refunds).toContainEqual({ note: `19900:${second}` });
  },
);

test.each(["shared", "blank"])(
  "two early refunds with %s payment IDs preserve both ledgers",
  async (scenario) => {
    const first = await newOrder();
    const second = await newOrder();
    const paymentId = scenario === "blank" ? "" : `${second.id}-P2`;
    await refundWithId(first.id, paymentId);
    await refundWithId(second.id, paymentId);
    for (const order of [first, second]) {
      await order.expectState(0, "refunded", [0]);
      if (!paymentId) expect((await findOrderById(order.id))?.providerPaymentId).toBeNull();
    }
    await second.deliver("P2");
    await first.deliver("P1");
    for (const order of [first, second]) {
      const kept = scenario === "shared" && order === first;
      if (kept) await order.expectState(5, "paid", [0]);
      else await order.expectState(0, "refunded", [-5, 0]);
      const rows = await db
        .select({ delta: creditsLedger.delta })
        .from(creditsLedger)
        .where(eq(creditsLedger.paymentOrderId, order.id))
        .orderBy(creditsLedger.delta);
      expect(rows).toEqual(
        kept ? [{ delta: 0 }, { delta: 5 }] : [{ delta: -5 }, { delta: 0 }, { delta: 5 }],
      );
    }
  },
);

test.each([
  {
    notices: [refund("Pw", 10000)],
    balance: 5,
    status: "refunded",
    partialRefund: true,
    refundUnclear: true,
  },
  {
    notices: [refund("Pw", 100)],
    balance: 5,
    status: "refunded",
    partialRefund: true,
    refundUnclear: true,
  },
  {
    notices: [refund("P1")],
    balance: 5,
    status: "refunded",
    partialRefund: false,
    refundUnclear: false,
  },
  {
    notices: [refund("P1", 9950)],
    balance: 5,
    status: "refunded",
    partialRefund: true,
    refundUnclear: true,
  },
  {
    notices: [refund("P1", 9950), "P1"],
    balance: 7,
    status: "refunded",
    partialRefund: true,
    refundUnclear: false,
  },
  {
    notices: [refund("P1"), "P1"],
    balance: 5,
    status: "refunded",
    partialRefund: false,
    refundUnclear: false,
  },
  {
    notices: ["P1", refund("P2", 9950), refund("P1")],
    balance: 5,
    status: "refunded",
    partialRefund: false,
    refundUnclear: true,
  },
  {
    notices: [refund("Pw", 100), "P1", refund("P1")],
    balance: 5,
    status: "refunded",
    partialRefund: false,
    refundUnclear: true,
  },
  {
    notices: [refund("P1", 9950), refund("P2", 9950)],
    balance: 5,
    status: "refunded",
    partialRefund: false,
    refundUnclear: true,
  },
  {
    notices: [refund("Pw", 10000), "P1"],
    balance: 10,
    status: "paid",
    partialRefund: false,
    refundUnclear: false,
  },
  {
    notices: ["P1", refund("P1", 9950)],
    balance: 7,
    status: "refunded",
    partialRefund: true,
    refundUnclear: false,
  },
])("refund sequence %# leaves $balance credits and a $status order", async (scenario) => {
  const { id, userId, deliver } = await newOrder();
  const otherId = randomUUID();
  await insertOrder({ id: otherId, userId, packId: "pack_5", credits: 5, amount: 19900 });
  await recordPurchase((await findOrderById(otherId))!, randomUUID());
  expect((await getCreditSummary(userId, false)).credits).toBe(5);

  for (const notice of scenario.notices) await deliver(notice);
  expect((await getCreditSummary(userId, false)).credits).toBe(scenario.balance);
  const response = await paymentApp(userId).request(`/payments/orders/${id}`);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    id,
    credits: 5,
    status: scenario.status,
    partialRefund: scenario.partialRefund,
    refundUnclear: scenario.refundUnclear,
  });
});

test("a purchase applies a stored half refund exactly once", async () => {
  const { id, userId, deliver } = await newOrder();
  const half = refund("P1", 9950);
  await deliver(half);
  const stored = { reason: "refund", paymentRef: half.refundId, note: `9950:${id}-P1`, delta: 0 };
  expect(await findOrderLedger(userId, id)).toEqual([stored]);
  for (let attempt = 0; attempt < 2; attempt++) {
    await deliver("P1");
    const rows = await findOrderLedger(userId, id);
    expect(rows).toHaveLength(3);
    expect(rows).toContainEqual(stored);
    expect(rows).toContainEqual({ reason: "refund", paymentRef: null, note: "0", delta: -3 });
    expect((await getCreditSummary(userId, false)).credits).toBe(2);
  }
});

test.each([
  { payment: "P1", balance: 2, status: "refunded", deltas: [-3] },
  { payment: "P2", balance: 5, status: "paid", deltas: [-3, 3] },
] as const)("a purchase reconciles an earlier debit for $payment", async (scenario) => {
  const { id, userId, deliver, expectState } = await newOrder();
  await db.insert(creditsLedger).values({
    userId,
    paymentOrderId: id,
    paymentRef: randomUUID(),
    reason: "refund",
    note: `9950:${id}-${scenario.payment}`,
    delta: -3,
  });
  await db.update(paymentOrders).set({ status: "refunded" }).where(eq(paymentOrders.id, id));
  await deliver("P1");
  await expectState(scenario.balance, scenario.status, [...scenario.deltas]);
  expect(await getOrder(userId, id)).toMatchObject({
    partialRefund: scenario.payment === "P1",
    refundUnclear: false,
  });
});

test("a paid order reports no partial refund and exposes no amounts", async () => {
  const { userId, id } = await newOrder("P1");
  expect(await getOrder(userId, id)).toEqual({
    id,
    status: "paid",
    credits: 5,
    partialRefund: false,
    refundUnclear: false,
  });
});

test.each([
  { amounts: [19900], partialRefund: false },
  { amounts: [19899], partialRefund: true },
  { amounts: [9950, 9950], partialRefund: false },
])("refunds of $amounts paise are partial=$partialRefund", async ({ amounts, partialRefund }) => {
  const { userId, id, deliver } = await newOrder("P1");
  for (const amount of amounts) await deliver(refund("P1", amount));
  expect(await getOrder(userId, id)).toEqual({
    id,
    status: "refunded",
    credits: 5,
    partialRefund,
    refundUnclear: false,
  });
});

describe.each([
  { rupees: 199, credits: 5 },
  { rupees: 99.5, credits: 5 },
])("a ₹$rupees refund leaves $credits credits", ({ rupees, credits }) => {
  test.each([
    ["P1", "P2", "refund"],
    ["P1", "refund", "P2"],
    ["P2", "P1", "refund"],
    ["P2", "refund", "P1"],
    ["refund", "P1", "P2"],
    ["refund", "P2", "P1"],
  ])("after %s, %s and %s", async (...notices) => {
    const { id, userId, deliver } = await newOrder();
    for (const notice of notices) {
      await deliver(notice === "refund" ? refund("P2", rupees * 100) : notice);
    }
    expect((await getCreditSummary(userId, false)).credits).toBe(credits);
    expect(await getOrder(userId, id)).toEqual({
      id,
      status: "paid",
      credits,
      partialRefund: false,
      refundUnclear: false,
    });
  });
});

test.each([
  {
    notices: [refund("P2"), "P1"],
    rupees: 199,
    credits: 5,
    status: "paid",
    partialRefund: false,
  },
  {
    notices: [refund("Pw", 100), "P1", refund("P1")],
    rupees: 0,
    credits: 0,
    status: "refunded",
    partialRefund: false,
  },
  {
    notices: [refund("P2"), refund("P3"), "P1"],
    rupees: 199,
    credits: 5,
    status: "paid",
    partialRefund: false,
  },
  {
    notices: [refund("P2", 9950), "P1", refund("P2", 9950), refund("P1", 9950)],
    rupees: 99.5,
    credits: 2,
    status: "refunded",
    partialRefund: true,
  },
  {
    notices: [refund("P2", 9950), "P1", refund("P1", 9950), refund("P2", 9950)],
    rupees: 99.5,
    credits: 2,
    status: "refunded",
    partialRefund: true,
  },
])("order %# keeps ₹$rupees and $credits credits", async (scenario) => {
  const { id, userId, deliver } = await newOrder();
  for (const notice of scenario.notices) await deliver(notice);
  const { status, partialRefund } = await getOrder(userId, id);
  const { credits } = await getCreditSummary(userId, false);
  expect({ credits, status, partialRefund }).toEqual({
    credits: scenario.credits,
    status: scenario.status,
    partialRefund: scenario.partialRefund,
  });
});

test.each([
  { amount: 19900, balance: 0, delta: -5 },
  { amount: 9950, balance: 2, delta: -3 },
])("an early refund of $amount preserves the ledger", async ({ amount, balance, delta }) => {
  for (const payments of [["P1"], ["P1", "P2"], ["P2", "P1"]]) {
    const { userId, id, deliver, expectState } = await newOrder();
    await deliver(refund("P2", amount));
    for (const payment of payments) await deliver(payment);
    await expectState(5, "paid", payments[0] === "P2" ? [delta, 0, -delta] : [0]);
    expect((await getOrder(userId, id)).partialRefund).toBe(false);
  }

  for (const payment of ["P1", undefined]) {
    const { userId, id, deliver, expectState } = await newOrder();
    await deliver(refund(payment, amount));
    await deliver("P1");
    await expectState(balance, "refunded", [delta, 0]);
    expect((await getOrder(userId, id)).partialRefund).toBe(amount < 19900);
  }

  const { userId, id, deliver, expectState } = await newOrder();
  await deliver(refund("P2", amount));
  await deliver("P1");
  await deliver(refund("P1"));
  await expectState(0, "refunded", [-5, 0]);
  expect((await getOrder(userId, id)).partialRefund).toBe(false);
});

test("two half refunds on different payments leave half the money outstanding", async () => {
  const { userId, id, deliver, expectState } = await newOrder();
  await deliver(refund("P2", 9950));
  await deliver("P1");
  await deliver(refund("P1", 9950));
  await expectState(2, "refunded", [-3, 0]);
  expect((await getOrder(userId, id)).partialRefund).toBe(true);
  await deliver("P2");
  await deliver(refund("P1", 9950));
  await deliver(refund("P2", 9950));
  await expectState(0, "refunded", [-3, -3, -2, 0, 3]);
  expect((await getOrder(userId, id)).partialRefund).toBe(false);
});

test("a ₹199 pack combines an older amount-only refund and a named refund", async () => {
  const { id, userId, deliver, expectState } = await newOrder("P1");
  const first = refund("P1", 9950);
  await deliver(first);
  await db
    .update(creditsLedger)
    .set({ note: "9950" })
    .where(eq(creditsLedger.paymentRef, first.refundId));
  const second = refund("P2");
  await deliver(second);
  await expectState(2, "refunded", [-3, 0]);
  expect((await getOrder(userId, id)).partialRefund).toBe(true);
  const [row] = await db
    .select({ note: creditsLedger.note })
    .from(creditsLedger)
    .where(eq(creditsLedger.paymentRef, second.refundId));
  expect(row?.note).toBe(`19900:${id}-P2`);
  await deliver(refund("P1", 9950));
  await expectState(0, "refunded", [-3, -2, 0]);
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
  const order = await getOrder(userId, id);
  expect(order.partialRefund).toBe(false);
  expect(order.refundUnclear).toBe(true);
});

test("a partial refund before payment stays partial after the purchase posts", async () => {
  const { userId, id, deliver, expectState } = await newOrder();
  await deliver(refund("P1", 9950));
  const expected = { id, status: "refunded", credits: 5, partialRefund: true };
  expect(await getOrder(userId, id)).toEqual({ ...expected, refundUnclear: true });
  await deliver("P1");
  expect(await getOrder(userId, id)).toEqual({ ...expected, refundUnclear: false });
  await expectState(2, "refunded", [-3, 0]);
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
    refundUnclear: false,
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
