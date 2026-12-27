import { Cashfree, type CreateOrderRequest } from "cashfree-pg";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, expect, test, vi } from "vitest";
import { Hono } from "hono";
import { handleError } from "../../common/problem.js";
import { env } from "../../config/env.js";
import type { AuthEnv } from "../../middleware/auth.js";
import { log } from "../../middleware/logger.js";
import { paymentPacks } from "./payments.config.js";
import { findOrderById, insertOrder } from "./payments.repo.js";
import type { PaymentRule } from "./payments.repo.js";
import { paymentsRoutes, paymentsWebhookRoutes } from "./payments.routes.js";

type Order = {
  id: string;
  userId: string;
  packId: string;
  credits: number;
  amount: number;
  providerPaymentId: string | null;
  status: "created" | "paid" | "refunded";
};

const store = vi.hoisted(() => ({
  listJobsThisMonth: vi.fn(async () => [{ outputTokens: 1000 }]),
  orders: [] as Order[],
  ledger: [] as {
    userId: string;
    delta: number;
    reason: string;
    paymentRef: string;
    note: string | null;
    orderId: string;
    amount: number;
  }[],
}));

vi.mock("../spend/spend.repo.js", () => ({
  listJobsThisMonth: store.listJobsThisMonth,
  listQuestionsThisMonth: async () => [],
}));

vi.mock("./payments.repo.js", () => {
  /** Inserts a ledger row unless it breaks a unique index: one `paymentRef`, one purchase per order. */
  const insertLedger = (
    order: Order,
    delta: number,
    reason: string,
    paymentRef: string,
    amount = 0,
  ) => {
    const taken = store.ledger.some(
      (row) =>
        row.paymentRef === paymentRef ||
        (reason === "purchase" && row.reason === "purchase" && row.orderId === order.id),
    );
    if (taken) return false;
    store.ledger.push({
      userId: order.userId,
      delta,
      reason,
      paymentRef,
      note: null,
      orderId: order.id,
      amount,
    });
    return true;
  };
  const purchaseFor = (order: Order) =>
    store.ledger.find((row) => row.orderId === order.id && row.reason === "purchase");
  return {
    insertOrder: vi.fn(async (order: Order) => {
      store.orders.push({ ...order, providerPaymentId: null, status: "created" });
    }),
    findUserOrder: async (userId: string, id: string) =>
      store.orders.find((row) => row.id === id && row.userId === userId),
    findRefundTotals: async (userId: string, id: string) => {
      const rows = store.ledger.filter((row) => row.orderId === id && row.userId === userId);
      return {
        refunded: rows
          .filter((row) => row.reason === "refund")
          .reduce((total, row) => total + row.amount, 0),
        purchaseNote: rows.find((row) => row.reason === "purchase")?.note ?? null,
        missingAmounts: 0,
      };
    },
    findOrderById: vi.fn(async (id: string) => store.orders.find((order) => order.id === id)),
    recordPurchase: async (
      order: Order,
      paymentId: string,
      rule: PaymentRule,
      { initialNote }: { initialNote: (stored: string | null, paid: string) => string | null },
    ) => {
      if (!insertLedger(order, order.credits, "purchase", paymentId)) {
        const purchase = purchaseFor(order);
        if (purchase) purchase.note = rule(purchase, 0).note ?? purchase.note;
        return false;
      }
      purchaseFor(order)!.note = initialNote(order.providerPaymentId, paymentId);
      if (order.status === "created") order.status = "paid";
      order.providerPaymentId = paymentId;
      return true;
    },
    recordRefund: async (
      order: Order,
      refundId: string,
      amount: number,
      creditsOwed: (totalPaise: number) => number,
      rule: PaymentRule,
    ) => {
      const prior = store.ledger.filter(
        (row) => row.orderId === order.id && row.reason === "refund",
      );
      const total = prior.reduce((sum, row) => sum + row.amount, amount);
      const debited = prior.reduce((sum, row) => sum - row.delta, 0);
      const purchase = purchaseFor(order);
      const result = rule(purchase, total);
      const debit = Math.max(0, creditsOwed(result.uncoveredPaise) - debited);
      if (!insertLedger(order, -debit, "refund", refundId, amount)) return undefined;
      if (purchase && result.note) purchase.note = result.note;
      if (result.providerPaymentId) order.providerPaymentId = result.providerPaymentId;
      if (!result.keepStatus) order.status = "refunded";
      return debit;
    },
  };
});

const app = new Hono<AuthEnv>()
  .route("/payments", paymentsWebhookRoutes)
  .use(async (c, next) => {
    c.set("userId", "dev-user");
    c.set("email", "dev-user@example.com");
    await next();
  })
  .route("/payments", paymentsRoutes);
app.onError(handleError);

const cashfreeOrders: CreateOrderRequest[] = [];
vi.spyOn(Cashfree.prototype, "PGCreateOrder").mockImplementation(async (request) => {
  cashfreeOrders.push(request);
  return { data: { payment_session_id: "session_test" } } as Awaited<
    ReturnType<Cashfree["PGCreateOrder"]>
  >;
});

const secretKey = "test-cashfree-secret";
const fixture = (name: string) =>
  readFileSync(new URL(`../../../fixtures/cashfree/${name}`, import.meta.url), "utf8");
const fixtureOrderId = "6f1c2d3e-4b5a-4c6d-8e7f-901234567890";
const paymentSuccess = fixture("payment-success.json");
const refundSuccess = fixture("refund-success.json");

function sign(timestamp: string, body: string) {
  return createHmac("sha256", secretKey)
    .update(timestamp + body)
    .digest("base64");
}

function sendWebhook(body: string, signature?: string) {
  const timestamp = "1791830000000";
  return app.request("/payments/webhook", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-webhook-timestamp": timestamp,
      "x-webhook-signature": signature ?? sign(timestamp, body),
    },
    body,
  });
}

async function buyPack(packId: string, extra: Record<string, unknown> = {}) {
  const res = await app.request("/payments/orders", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ packId, ...extra }),
  });
  const body = (await res.json()) as { id: string };
  const forOrder = (webhook: string) => webhook.replaceAll(fixtureOrderId, body.id);
  return { res, body, forOrder };
}

const balance = () => store.ledger.reduce((sum, row) => sum + row.delta, 0);

beforeEach(() => {
  vi.mocked(findOrderById).mockClear();
  store.orders.length = 0;
  store.ledger.length = 0;
  cashfreeOrders.length = 0;
  env.PAYMENTS_ENABLED = true;
  env.CASHFREE_APP_ID = "test-app-id";
  env.CASHFREE_SECRET_KEY = secretKey;
});

test("with the flag off every payments route answers 404 and no Cashfree order is created", async () => {
  env.PAYMENTS_ENABLED = false;
  expect((await app.request("/payments/packs")).status).toBe(404);
  expect((await buyPack("pack_5")).res.status).toBe(404);
  expect((await sendWebhook(paymentSuccess)).status).toBe(404);
  expect((await app.request(`/payments/orders/${fixtureOrderId}`)).status).toBe(404);
  expect(cashfreeOrders).toEqual([]);
});

test("a failed budget check logs the error and keeps packs available", async () => {
  env.CLAUDE_HARD_STOP = false;
  const error = new Error("budget unavailable");
  store.listJobsThisMonth.mockRejectedValueOnce(error);
  const errors = vi.spyOn(log, "error").mockImplementation(() => undefined);
  try {
    const res = await app.request("/payments/packs");
    expect(res.status).toBe(200);
    const expected = paymentPacks.map((pack) => ({ ...pack, readsPaused: false }));
    expect(await res.json()).toEqual(expected);
    expect(errors).toHaveBeenCalledWith(expect.any(String), error);
    expect((await buyPack("pack_5")).res.status).toBe(201);
  } finally {
    errors.mockRestore();
  }
});

test.each(["active", "hard stop", "monthly cap"])(
  "each pack reports the read state and checkout stays available (%s)",
  async (state) => {
    env.CLAUDE_HARD_STOP = state === "hard stop";
    env.CLAUDE_MONTHLY_CAP_CENTS = state === "monthly cap" ? 1 : 2000;
    const res = await app.request("/payments/packs");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(
      paymentPacks.map((pack) => ({ ...pack, readsPaused: state !== "active" })),
    );
    expect((await buyPack("pack_5")).res.status).toBe(201);
  },
);

test("an order takes its amount and credits from the pack config, never from the client", async () => {
  const { res, body } = await buyPack("pack_5", { amount: 100, credits: 500 });

  expect(res.status).toBe(201);
  expect(body).toMatchObject({ amount: 19900, currency: "INR", sessionId: "session_test" });
  expect(cashfreeOrders).toMatchObject([
    {
      order_id: body.id,
      order_amount: 199,
      order_currency: "INR",
      customer_details: { customer_id: "devuser", customer_email: "dev-user@example.com" },
      order_tags: { userId: "dev-user", packId: "pack_5" },
    },
  ]);
  expect(store.orders[0]).toMatchObject({
    id: body.id,
    userId: "dev-user",
    credits: 5,
    amount: 19900,
  });
});

test("an unknown pack id answers 400 and creates no order", async () => {
  expect((await buyPack("pack_free")).res.status).toBe(400);
  expect(cashfreeOrders).toEqual([]);
});

test("a failed order insert returns an error without starting checkout", async () => {
  vi.mocked(insertOrder).mockRejectedValueOnce(new Error("insert failed"));
  const { res, body } = await buyPack("pack_5");
  expect(res.status).toBe(500);
  expect(body).not.toHaveProperty("sessionId");
  expect(cashfreeOrders).toEqual([]);
});

test("a webhook with a wrong or missing signature answers 400 and credits nothing", async () => {
  const { forOrder } = await buyPack("pack_5");
  const body = forOrder(paymentSuccess);

  expect((await sendWebhook(body, sign("1", body))).status).toBe(400);
  expect((await app.request("/payments/webhook", { method: "POST", body })).status).toBe(400);
  expect(balance()).toBe(0);
});

test("a signed webhook with invalid JSON returns a 400 problem", async () => {
  const res = await sendWebhook("{");
  expect(res.status).toBe(400);
  expect(res.headers.get("Content-Type")).toContain("application/problem+json");
  expect(await res.json()).toMatchObject({ status: 400 });
  expect(findOrderById).not.toHaveBeenCalled();
  expect(store.ledger).toEqual([]);
});

test.each([
  ["missing event type", "{}"],
  ["missing payment data", '{"type":"PAYMENT_SUCCESS_WEBHOOK"}'],
  ["missing refund ID", refundSuccess.replace("cf_refund_id", "missing")],
  [
    "a string payment amount",
    paymentSuccess.replace('"payment_amount": 199.0', '"payment_amount": "199"'),
  ],
  ["a numeric refund order ID", refundSuccess.replace(`"${fixtureOrderId}"`, "123")],
])("a signed webhook with %s returns a 500 problem", async (_, body) => {
  const res = await sendWebhook(body);
  expect(res.status).toBe(500);
  expect(res.headers.get("Content-Type")).toContain("application/problem+json");
  expect(await res.json()).toMatchObject({ status: 500 });
  expect(findOrderById).not.toHaveBeenCalled();
  expect(store.ledger).toEqual([]);
});

async function expectInvalidWebhook(body: string, path: string, code: string) {
  const errors = vi.spyOn(log, "error").mockImplementation(() => undefined);
  try {
    const res = await sendWebhook(body);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });
    expect(findOrderById).not.toHaveBeenCalled();
    expect(store.ledger).toEqual([]);
    expect(errors.mock.calls).toStrictEqual([["Could not parse signed webhook", [{ path, code }]]]);
  } finally {
    errors.mockRestore();
  }
}

for (const [kind, fixtureBody] of [
  ["payment", paymentSuccess],
  ["refund", refundSuccess],
] as const) {
  test(`a signed ${kind} with a non-UUID order ID is acknowledged and logged`, async () => {
    const body = fixtureBody.replace(fixtureOrderId, "private-order");
    await expectInvalidWebhook(body, "orderId", "invalid_format");
  });

  test.each([
    ["0", "too_small"],
    ["-199", "too_small"],
    ["90071992547409.92", "too_big"],
    ["1e400", "invalid_type"],
  ])(
    `a signed ${kind} for %s rupees is acknowledged without an order lookup`,
    async (amount, code) => {
      const { forOrder } = await buyPack("pack_5");
      const field = `"${kind}_amount": `;
      const body = forOrder(fixtureBody).replace(field + "199.0", field + amount);
      await expectInvalidWebhook(body, "amount", code);
    },
  );
}

test("a pending refund ignores the order ID and amount", async () => {
  const body = refundSuccess
    .replace("SUCCESS", "PENDING")
    .replace(fixtureOrderId, "pending")
    .replace('"refund_amount": 199.0', '"refund_amount": -1');
  const res = await sendWebhook(body);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ received: true });
  expect(store.ledger).toEqual([]);
});

test("a payment success credits the pack once, even when Cashfree delivers it twice", async () => {
  const { body, forOrder } = await buyPack("pack_5");

  expect((await sendWebhook(forOrder(paymentSuccess))).status).toBe(200);
  expect((await sendWebhook(forOrder(paymentSuccess))).status).toBe(200);

  expect(store.ledger).toMatchObject([
    { userId: "dev-user", delta: 5, reason: "purchase", paymentRef: "5114910439041" },
  ]);
  const order = await app.request(`/payments/orders/${body.id}`);
  expect(await order.json()).toEqual({
    id: body.id,
    status: "paid",
    credits: 5,
    partialRefund: false,
  });
});

test("one payment sent in two webhook versions, with a string id and a large numeric id, credits once with the exact id", async () => {
  const { forOrder } = await buyPack("pack_5");
  const stringId = forOrder(paymentSuccess).replace('"5114910439041"', '"1463222168694445568"');
  const numericId = forOrder(paymentSuccess).replace('"5114910439041"', "1463222168694445568");

  await Promise.all([sendWebhook(numericId), sendWebhook(stringId)]);

  expect(store.ledger).toMatchObject([{ delta: 5, paymentRef: "1463222168694445568" }]);
});

test("a payment whose amount differs from the order credits nothing", async () => {
  const { forOrder } = await buyPack("pack_1");
  expect((await sendWebhook(forOrder(paymentSuccess))).status).toBe(200);
  expect(balance()).toBe(0);
});

test("a refund debits the pack once, even when Cashfree delivers it twice", async () => {
  const { forOrder } = await buyPack("pack_5");
  await sendWebhook(forOrder(paymentSuccess));

  expect((await sendWebhook(forOrder(refundSuccess))).status).toBe(200);
  expect((await sendWebhook(forOrder(refundSuccess))).status).toBe(200);

  expect(balance()).toBe(0);
  expect(store.ledger.filter((row) => row.reason === "refund")).toHaveLength(1);
  expect(store.orders[0]?.status).toBe("refunded");
});

test("a refund without a payment ID still debits a single purchase", async () => {
  const { forOrder } = await buyPack("pack_5");
  await sendWebhook(forOrder(paymentSuccess));
  const body = JSON.parse(forOrder(refundSuccess));
  delete body.data.refund.cf_payment_id;

  expect((await sendWebhook(JSON.stringify(body))).status).toBe(200);
  expect(balance()).toBe(0);
  expect(store.orders[0]?.status).toBe("refunded");
});

test("a partial refund debits only the refunded share of the pack", async () => {
  const { body, forOrder } = await buyPack("pack_5");
  await sendWebhook(forOrder(paymentSuccess));
  const partial = forOrder(refundSuccess).replace(
    '"refund_amount": 199.0',
    '"refund_amount": 119.4',
  );

  await sendWebhook(partial);

  expect(balance()).toBe(2);
  const order = await app.request(`/payments/orders/${body.id}`);
  expect(await order.json()).toEqual({
    id: body.id,
    status: "refunded",
    credits: 5,
    partialRefund: true,
  });
});

test("a signed partial refund accepts floating-point noise in the rupee amount", async () => {
  const { forOrder } = await buyPack("pack_5");
  await sendWebhook(forOrder(paymentSuccess));
  const partial = forOrder(refundSuccess).replace(
    '"refund_amount": 199.0',
    '"refund_amount": 119.40000000000001',
  );

  expect((await sendWebhook(partial)).status).toBe(200);
  expect(balance()).toBe(2);
});

test("an event MediWise does not handle is acknowledged and changes nothing", async () => {
  await buyPack("pack_5");
  const failed = JSON.stringify({ type: "PAYMENT_FAILED_WEBHOOK", data: {} });
  expect((await sendWebhook(failed)).status).toBe(200);
  expect(store.ledger).toEqual([]);
});

test("a user cannot read another user's order", async () => {
  const { body } = await buyPack("pack_5");
  Object.assign(store.orders[0] ?? {}, { userId: "someone-else" });
  expect((await app.request(`/payments/orders/${body.id}`)).status).toBe(404);
});

test("both webhook types stay disabled during a payment pause", async () => {
  const { forOrder } = await buyPack("pack_5");
  env.PAYMENTS_ENABLED = false;
  expect((await sendWebhook(forOrder(paymentSuccess))).status).toBe(404);
  expect((await sendWebhook(forOrder(refundSuccess))).status).toBe(404);
  expect(store.ledger).toEqual([]);
});

test("a signed payment success credits the matching order", async () => {
  const { forOrder } = await buyPack("pack_5");
  const body = JSON.parse(forOrder(paymentSuccess));
  delete body.data.payment.payment_status;
  delete body.data.payment.payment_currency;
  expect((await sendWebhook(JSON.stringify(body))).status).toBe(200);
  expect(balance()).toBe(5);
});

test.each(["RUNBOOK", "DEPLOY"])("%s requires order review instead of a grant", (guide) => {
  const text = readFileSync(new URL(`../../../../../docs/${guide}.md`, import.meta.url), "utf8");
  const title = guide === "RUNBOOK" ? "## A payment webhook fails" : "## Payments (Cashfree)";
  const section = text.split(title)[1]!;
  const instructions = section.split("\n## ")[0]!;
  expect(instructions).toContain("Do not grant credits manually");
  expect(instructions).toContain("payments:record-purchase");
  expect(instructions).not.toContain("credits:grant");
});

test("a lost commit reply prevents checkout even when the order was saved", async () => {
  vi.mocked(insertOrder).mockImplementationOnce(async (order, delays) => {
    expect(delays).toEqual([15, 60, 1440]);
    store.orders.push({
      id: order.id,
      userId: order.userId,
      amount: order.amount,
      credits: order.credits,
      packId: order.packId,
      providerPaymentId: null,
      status: "created",
    });
    throw new Error("commit reply lost");
  });
  expect((await buyPack("pack_5")).res.status).toBe(500);
  expect(store.orders).toHaveLength(1);
  expect(cashfreeOrders).toEqual([]);
});
