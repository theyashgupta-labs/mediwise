import { and, eq } from "drizzle-orm";
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, expect, test } from "vitest";
import { env } from "../../config/env.js";
import { db } from "../../db/client.js";
import { creditsLedger } from "../../db/schema.js";
import { getCreditSummary } from "../credits/index.js";
import { findOrderById, insertOrder } from "./payments.repo.js";
import { handleWebhook } from "./payments.service.js";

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
  return { deliver, deltas, expectState };
}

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
