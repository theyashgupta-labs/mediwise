import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { expect, test, vi } from "vitest";
import { cashfreeProvider } from "./payments.cashfree.js";

vi.mock("../../config/env.js", () => ({
  env: {
    CASHFREE_APP_ID: "test-app",
    CASHFREE_SECRET_KEY: "test-secret",
    CASHFREE_ENV: "sandbox",
    CORS_ORIGINS: ["https://app.example.com"],
    PAYMENTS_WEBHOOK_URL: "https://api.example.com/payments/webhook",
  },
}));

const refundBody = readFileSync(
  new URL("../../../fixtures/cashfree/refund-success.json", import.meta.url),
  "utf8",
);

test.each([
  { value: '"5114910439041"', expected: "5114910439041" },
  { value: "1463222168694445569", expected: "1463222168694445569" },
])("a refund preserves payment ID $value exactly", ({ value, expected }) => {
  const body = refundBody.replace("5114910439041", value);
  expect(cashfreeProvider.parseEvent(body)).toMatchObject({
    kind: "refunded",
    refundId: "112233445",
    paymentId: expected,
  });
});

test("a refund with a null payment ID omits paymentId", () => {
  const event = cashfreeProvider.parseEvent(refundBody.replace("5114910439041", "null"));
  expect(event).toMatchObject({ kind: "refunded", refundId: "112233445", amount: 19900 });
  expect(event).not.toHaveProperty("paymentId");
});

test("a refund without a payment ID still carries the refund details", () => {
  const body = JSON.parse(refundBody);
  delete body.data.refund.cf_payment_id;
  expect(cashfreeProvider.parseEvent(JSON.stringify(body))).toEqual({
    kind: "refunded",
    orderId: "6f1c2d3e-4b5a-4c6d-8e7f-901234567890",
    refundId: "112233445",
    amount: 19900,
  });
});

test("a stalled Cashfree order rejects after 30 seconds without a retry", async () => {
  const sdkRequire = createRequire(createRequire(import.meta.url).resolve("cashfree-pg"));
  const { defaults } = sdkRequire("axios") as { defaults: { adapter: unknown } };
  const original = defaults.adapter;
  const deadline = new AbortController();
  const limit = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  const stalled = vi.fn(({ signal }: { signal: AbortSignal }) => {
    expect(signal).toBe(deadline.signal);
    return new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason));
      queueMicrotask(() => deadline.abort());
    });
  });
  defaults.adapter = stalled;
  try {
    const order = cashfreeProvider.createOrder({
      orderId: "test-order",
      amount: 9900,
      userId: "test-user",
      email: "test@example.com",
      packId: "test-pack",
      label: "Test pack",
    });
    await expect(order).rejects.toThrow();
    expect(deadline.signal.aborted).toBe(true);
    expect(limit).toHaveBeenCalledWith(30_000);
    expect(stalled).toHaveBeenCalledOnce();
  } finally {
    defaults.adapter = original;
    limit.mockRestore();
  }
});

test("each Cashfree read has a separate five second deadline", async () => {
  const sdkRequire = createRequire(createRequire(import.meta.url).resolve("cashfree-pg"));
  const { defaults } = sdkRequire("axios") as { defaults: { adapter: unknown } };
  const original = defaults.adapter;
  const timeout = vi.spyOn(AbortSignal, "timeout");
  const requests = vi.fn(async () => {
    throw new Error("offline");
  });
  defaults.adapter = requests;
  try {
    await expect(cashfreeProvider.fetchPayments("test")).rejects.toThrow();
    await expect(cashfreeProvider.fetchRefunds("test")).rejects.toThrow();
    await expect(cashfreeProvider.fetchPayment("test", "123")).rejects.toThrow();
    expect(timeout.mock.calls).toEqual([[5000], [5000], [5000]]);
    expect(requests.mock.calls).toMatchObject(
      timeout.mock.results.map(({ value }) => [{ method: "get", signal: value }]),
    );
  } finally {
    defaults.adapter = original;
    timeout.mockRestore();
  }
});
