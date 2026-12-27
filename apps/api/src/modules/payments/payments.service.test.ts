import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { handleError } from "../../common/problem.js";
import { env } from "../../config/env.js";
import { log } from "../../middleware/logger.js";
import { paymentsWebhookRoutes } from "./payments.routes.js";

const secretKey = "test-cashfree-secret";
const repo = vi.hoisted(() => ({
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
const refund = fixture("refund-success.json");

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
  vi.spyOn(log, "error").mockImplementation(() => {});
  vi.spyOn(log, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

test.each([
  { kind: "paid", body: payment, order: undefined, reason: "an unknown order" },
  { kind: "refunded", body: refund, order: undefined, reason: "an unknown order" },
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

test("a partial refund records one refund without errors or warnings", async () => {
  repo.findOrderById.mockResolvedValueOnce({ id: orderId, amount: 39800, credits: 10 });
  await sendWebhook(refund);

  expect(repo.recordRefund).toHaveBeenCalledOnce();
  expect(log.error).not.toHaveBeenCalled();
  expect(log.warn).not.toHaveBeenCalled();
});
