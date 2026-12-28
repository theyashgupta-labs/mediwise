import { Cashfree } from "cashfree-pg";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { handleError } from "../../common/problem.js";
import { env } from "../../config/env.js";
import { log } from "../../middleware/logger.js";
import { paymentsWebhookRoutes } from "./payments.routes.js";
import { createOrder } from "./payments.service.js";

const secretKey = "test-cashfree-secret";
const repo = vi.hoisted(() => ({
  insertOrder: vi.fn(),
  closeUnstartedOrder: vi.fn(),
  findOrderById: vi.fn(),
  recordPurchase: vi.fn(),
  recordRefund: vi.fn(),
}));

vi.mock("./payments.repo.js", () => repo);

const app = new Hono().route("/payments", paymentsWebhookRoutes).onError(handleError);
const orderId = "6f1c2d3e-4b5a-4c6d-8e7f-901234567890";
const fixture = (name: string) =>
  readFileSync(new URL(`../../../fixtures/cashfree/${name}`, import.meta.url), "utf8");
const payment = fixture("payment-success.json");
const refundBody = fixture("refund-success.json");

const refunds = new Map<string, { amount: number; debit: number }>();

async function recordRefund(
  _order: unknown,
  refundId: string,
  amount: number,
  creditsOwed: (totalPaise: number) => number,
) {
  if (refunds.has(refundId)) return undefined;
  let total = amount;
  let debited = 0;
  for (const row of refunds.values()) {
    total += row.amount;
    debited += row.debit;
  }
  const debit = Math.max(0, creditsOwed(total) - debited);
  refunds.set(refundId, { amount, debit });
  return debit;
}

async function sendWebhook(body: string) {
  const timestamp = "1791830000000";
  const signature = createHmac("sha256", secretKey)
    .update(timestamp + body)
    .digest("base64");
  const response = await app.request("/payments/webhook", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-webhook-timestamp": timestamp,
      "x-webhook-signature": signature,
    },
    body,
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ received: true });
}

beforeEach(() => {
  env.PAYMENTS_ENABLED = true;
  env.CASHFREE_APP_ID = "test-app-id";
  env.CASHFREE_SECRET_KEY = secretKey;
  vi.clearAllMocks();
  refunds.clear();
  repo.recordRefund.mockImplementation(recordRefund);
  vi.spyOn(log, "error").mockImplementation(() => {});
  vi.spyOn(log, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

test("a failed write to close payment checks preserves the original Cashfree error", async () => {
  const error = new Error("timeout");
  vi.spyOn(Cashfree.prototype, "PGCreateOrder").mockRejectedValueOnce(error);
  repo.closeUnstartedOrder.mockRejectedValueOnce(new Error("write failed"));
  await expect(createOrder("buyer", "buyer@example.com", "pack_5")).rejects.toBe(error);
  expect(repo.closeUnstartedOrder).toHaveBeenCalledTimes(1);
  const [id] = repo.closeUnstartedOrder.mock.calls[0]!;
  expect(vi.mocked(log.warn).mock.calls).toEqual([
    [`payment order create failed order=${id}`],
    [`payment order close failed order=${id}`],
  ]);
});

test.each([
  { kind: "paid", body: payment, order: undefined, reason: "an unknown order" },
  { kind: "refunded", body: refundBody, order: undefined, reason: "an unknown order" },
  { kind: "paid", body: payment, order: { id: orderId, amount: 9900 }, reason: "a wrong amount" },
])("a $kind webhook with $reason logs one error", async ({ kind, body, order }) => {
  repo.findOrderById.mockResolvedValueOnce(order);
  await sendWebhook(body);

  expect(repo.recordPurchase).not.toHaveBeenCalled();
  expect(repo.recordRefund).not.toHaveBeenCalled();
  expect(log.error).toHaveBeenCalledExactlyOnceWith(
    `webhook event=${kind} order=${orderId} webhookPaise=19900 orderPaise=${order?.amount ?? "none"}`,
  );
  expect(log.warn).not.toHaveBeenCalled();
});

test("a matching payment records the purchase without an error", async () => {
  repo.findOrderById.mockResolvedValueOnce({ id: orderId, amount: 19900 });
  await sendWebhook(payment);

  expect(repo.recordPurchase).toHaveBeenCalledOnce();
  expect(log.error).not.toHaveBeenCalled();
});

test.each([
  { debit: -3, action: "restored", credits: 3 },
  { debit: 0, action: "debited", credits: 0 },
  { debit: 5, action: "debited", credits: 5 },
])("a debit of $debit logs $credits credits as $action", async ({ debit, action, credits }) => {
  repo.findOrderById.mockResolvedValueOnce({ id: orderId, amount: 19900, credits: 5 });
  repo.recordRefund.mockResolvedValueOnce(debit);
  const info = vi.spyOn(log, "info");
  await sendWebhook(refundBody);
  expect(info).toHaveBeenCalledExactlyOnceWith(
    `refund ${action} order=${orderId} credits=${credits}`,
  );
});

test("a partial refund records one refund without errors or warnings", async () => {
  repo.findOrderById.mockResolvedValueOnce({ id: orderId, amount: 39800, credits: 10 });
  await sendWebhook(refundBody);

  expect(repo.recordRefund).toHaveBeenCalledOnce();
  expect(log.error).not.toHaveBeenCalled();
  expect(log.warn).not.toHaveBeenCalled();
});

async function refund(amount: number, refundId = String(refunds.size)) {
  repo.findOrderById.mockResolvedValueOnce({ id: orderId, credits: 5, amount: 19900 });
  const body = JSON.parse(refundBody);
  body.data.refund.cf_refund_id = refundId;
  body.data.refund.refund_amount = amount / 100;
  await sendWebhook(JSON.stringify(body));
}

function totalDebited() {
  return [...refunds.values()].reduce((sum, row) => sum + row.debit, 0);
}

test("two half refunds debit three credits and then two", async () => {
  await refund(9950);
  await refund(9950);
  expect([...refunds.values()].map((row) => row.debit)).toEqual([3, 2]);
  expect([...refunds.values()].map((row) => row.amount)).toEqual([9950, 9950]);
});

test("eleven small refunds that cover the full price debit all five credits", async () => {
  for (let i = 0; i < 10; i++) await refund(1800);
  await refund(1900);
  expect(refunds.size).toBe(11);
  expect(totalDebited()).toBe(5);
});

test("a repeated notification does not count its amount toward the next refund", async () => {
  await refund(1800, "first");
  await refund(1800, "first");
  await refund(100, "second");
  expect(refunds.size).toBe(2);
  expect(totalDebited()).toBe(0);
});

test.each([
  [1800, 1900],
  [1900, 1800],
])("refunds of %i and %i paise debit one credit in either order", async (first, second) => {
  await refund(first);
  await refund(second);
  expect(totalDebited()).toBe(1);
});

test("one full refund debits five credits", async () => {
  await refund(19900);
  expect(totalDebited()).toBe(5);
});

test("a refund beyond the full price cannot debit more than the pack contains", async () => {
  await refund(9950);
  await refund(19900);
  expect(totalDebited()).toBe(5);
});
