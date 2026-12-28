import { and, eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { db } from "../../db/client.js";
import { creditsLedger, paymentOrders } from "../../db/schema.js";
import { getCreditSummary } from "../credits/index.js";
import { findOrderById, insertOrder, recordPurchase, recordRefund } from "./payments.repo.js";

async function newOrder(amount = 9900, userId: string = randomUUID()) {
  const id = randomUUID();
  await insertOrder({ id, userId, packId: "test-pack", credits: 5, amount });
  const order = await findOrderById(id);
  if (!order?.userId) throw new Error("The new order has no owner.");
  return { ...order, userId: order.userId };
}

async function purchaseRows(orderId: string) {
  return db
    .select({ id: creditsLedger.id })
    .from(creditsLedger)
    .where(and(eq(creditsLedger.paymentOrderId, orderId), eq(creditsLedger.reason, "purchase")));
}

test("two webhooks for one order with different payment ids insert one purchase", async () => {
  const order = await newOrder();

  expect(await recordPurchase(order, `pay_${randomUUID()}`)).toEqual({ credits: 5 });
  expect(await recordPurchase(order, `pay_${randomUUID()}`)).toBe(false);

  expect(await purchaseRows(order.id)).toHaveLength(1);
  expect((await getCreditSummary(order.userId, false)).credits).toBe(5);
  expect(await findOrderById(order.id)).toMatchObject({ status: "paid" });
});

test("two concurrent deliveries of one webhook credit once without a deadlock", async () => {
  const orders = await Promise.all([newOrder(), newOrder(), newOrder()]);

  const results = await Promise.all(
    orders.map(async (order) => {
      const paymentId = `pay_${randomUUID()}`;
      return Promise.all([recordPurchase(order, paymentId), recordPurchase(order, paymentId)]);
    }),
  );

  for (const [index, order] of orders.entries()) {
    expect(results[index]).toHaveLength(2);
    expect(results[index]).toContain(false);
    expect(results[index]).toContainEqual({ credits: 5 });
    expect(await purchaseRows(order.id)).toHaveLength(1);
    expect((await getCreditSummary(order.userId, false)).credits).toBe(5);
  }
});

function creditsOwed(totalPaise: number) {
  return Math.min(5, Math.round((5 * totalPaise) / 19900));
}

test.each([
  { amount: 19900, credits: 0 },
  { amount: 9950, credits: 2 },
])("a purchase nets $credits credits after a refund of $amount", async ({ amount, credits }) => {
  const order = await newOrder(19900);
  const paymentId = randomUUID();
  await recordRefund(order, randomUUID(), amount, creditsOwed, paymentId);
  expect(await recordPurchase(order, paymentId)).toEqual({ credits });
  expect(await recordPurchase(order, paymentId)).toBe(false);
});

test("a second payment returns only the correction for a half refund", async () => {
  const order = await newOrder(19900);
  const first = randomUUID();
  await recordPurchase(order, first);
  await recordRefund(order, randomUUID(), 9950, creditsOwed, first);
  const second = randomUUID();
  expect(await recordPurchase(order, second, () => undefined)).toBeUndefined();
  expect(await recordPurchase(order, second)).toEqual({ credits: 3 });
  expect(await refundRows(order.id)).toEqual([
    { delta: -3, note: `9950:${first}` },
    { delta: 3, note: "0" },
  ]);
});

async function refundRows(orderId: string) {
  return db
    .select({ delta: creditsLedger.delta, note: creditsLedger.note })
    .from(creditsLedger)
    .where(and(eq(creditsLedger.paymentOrderId, orderId), eq(creditsLedger.reason, "refund")))
    .orderBy(creditsLedger.delta);
}

test("concurrent half refunds debit three and two credits under the order lock", async () => {
  const order = await newOrder(19900);
  await recordPurchase(order, randomUUID());
  const half = () => recordRefund(order, randomUUID(), 9950, creditsOwed);
  expect((await Promise.all([half(), half()])).toSorted()).toEqual([2, 3]);
  expect(await refundRows(order.id)).toEqual([
    { delta: -3, note: "9950" },
    { delta: -2, note: "9950" },
  ]);
  expect((await getCreditSummary(order.userId, false)).credits).toBe(0);
  expect(await findOrderById(order.id)).toMatchObject({ status: "refunded" });
});

test("small refunds keep zero debits and count each refund id once toward the full price", async () => {
  const order = await newOrder(19900);
  await recordPurchase(order, randomUUID());
  const first = randomUUID();
  expect(await recordRefund(order, first, 1800, creditsOwed)).toBe(0);
  expect(await recordRefund(order, first, 1800, creditsOwed)).toBeUndefined();
  expect(await refundRows(order.id)).toEqual([{ delta: 0, note: "1800" }]);
  for (let i = 1; i < 10; i++) {
    await recordRefund(order, randomUUID(), 1800, creditsOwed);
  }
  await recordRefund(order, randomUUID(), 1900, creditsOwed);
  const rows = await refundRows(order.id);
  expect(rows).toHaveLength(11);
  expect(rows.filter((row) => row.note === "1800")).toHaveLength(10);
  expect(rows).toContainEqual({ delta: 0, note: "1900" });
  expect(rows.reduce((sum, row) => sum + row.delta, 0)).toBe(-5);
  expect((await getCreditSummary(order.userId, false)).credits).toBe(0);
});

test("a cleared refund note counts as zero paise without reversing an earlier debit", async () => {
  const order = await newOrder(19900);
  await recordPurchase(order, randomUUID());
  await recordRefund(order, randomUUID(), 9950, creditsOwed);
  await db
    .update(creditsLedger)
    .set({ note: null })
    .where(eq(creditsLedger.paymentOrderId, order.id));
  expect(await recordRefund(order, randomUUID(), 3980, creditsOwed)).toBe(0);
  expect(await recordRefund(order, randomUUID(), 9950, creditsOwed)).toBe(1);
  expect(await refundRows(order.id)).toEqual([
    { delta: -3, note: null },
    { delta: -1, note: "9950" },
    { delta: 0, note: "3980" },
  ]);
});

test("a refund for a missing order returns undefined and writes no row", async () => {
  const order = { ...(await newOrder(19900)), id: randomUUID() };
  expect(await recordRefund(order, randomUUID(), 19900, creditsOwed)).toBeUndefined();
  expect(await refundRows(order.id)).toEqual([]);
});

test("a second order for the same account starts with no refunded amount or debits", async () => {
  const first = await newOrder(19900);
  const second = await newOrder(19900, first.userId);
  await recordPurchase(first, randomUUID());
  await recordPurchase(second, randomUUID());
  expect(await recordRefund(first, randomUUID(), 9950, creditsOwed)).toBe(3);
  expect(await recordRefund(second, randomUUID(), 9950, creditsOwed)).toBe(3);
});

test("a rejected schedule rolls back the order", async () => {
  const id = randomUUID();
  const order = { id, userId: randomUUID(), packId: "pack_5", credits: 5, amount: 19900 };
  await expect(insertOrder(order, [15, Number.NaN, 1440])).rejects.toThrow();
  expect(await db.$count(paymentOrders, eq(paymentOrders.id, id))).toBe(0);
});

test("the runbook counts net debits on orders without a purchase by account status", async () => {
  const file = new URL("../../../../../docs/runbooks/count-unbacked-debits.sql", import.meta.url);
  const query = sql.raw(readFileSync(file, "utf8"));
  async function counts() {
    const rows = await db.execute(query);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(Object.values(row)).not.toContain(null);
    expect(Object.keys(row).sort()).toEqual([
      "credits_taken",
      "orders",
      "orders_with_account",
      "orders_without_account",
    ]);
    return {
      orders: Number(row.orders),
      credits: Number(row.credits_taken),
      withAccount: Number(row.orders_with_account),
      withoutAccount: Number(row.orders_without_account),
    };
  }

  const before = await counts();
  if (before.orders === 0) {
    expect(before).toEqual({ orders: 0, credits: 0, withAccount: 0, withoutAccount: 0 });
  }
  const owned = await newOrder();
  const deleted = await newOrder();
  const paid = await newOrder();
  const waiting = await newOrder();
  await db.update(paymentOrders).set({ userId: null }).where(eq(paymentOrders.id, deleted.id));
  await recordPurchase(paid, randomUUID());
  await db.insert(creditsLedger).values([
    { paymentOrderId: owned.id, userId: owned.userId, reason: "refund", delta: -4 },
    { paymentOrderId: owned.id, userId: owned.userId, reason: "refund", delta: 1 },
    { paymentOrderId: deleted.id, userId: null, reason: "refund", delta: -2 },
    { paymentOrderId: paid.id, userId: paid.userId, reason: "refund", delta: -6 },
    { paymentOrderId: waiting.id, userId: waiting.userId, reason: "refund", delta: 0 },
  ]);
  expect(await counts()).toEqual({
    orders: before.orders + 2,
    credits: before.credits + 5,
    withAccount: before.withAccount + 1,
    withoutAccount: before.withoutAccount + 1,
  });
});
