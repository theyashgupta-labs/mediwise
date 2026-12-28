import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { db } from "../../db/client.js";
import { lockActiveAccount, type Tx } from "../../db/deleted-accounts.js";
import { creditsLedger, jobs, paymentOrders } from "../../db/schema.js";
import { paymentRule } from "./payments.refunds.js";

type PaymentOrder = typeof paymentOrders.$inferSelect;
type NewOrder = typeof paymentOrders.$inferInsert & { userId: string };

const orderCreateFailed = "order_create_failed";

async function readOrderCounts(tx: Tx, userId: string) {
  const { status, createdAt } = paymentOrders;
  const [counts] = await tx
    .select({
      unpaid: sql`count(*) filter (
        where ${status} = 'created' and not exists (
          select 1 from ${jobs}
          where ${jobs.kind} = 'reconcile_payment'
            and ${jobs.payload}->>'orderId' = ${paymentOrders}.id::text
            and ${jobs.error} = ${orderCreateFailed}
        )
      )`.mapWith(Number),
      hourly: sql`count(*) filter (where ${createdAt} >= now() - interval '1 hour')`.mapWith(
        Number,
      ),
    })
    .from(paymentOrders)
    .where(and(eq(paymentOrders.userId, userId), sql`${createdAt} >= now() - interval '24 hours'`));
  return counts!;
}

export async function insertOrder(
  order: NewOrder,
  delays: readonly number[] = [],
  checkLimits?: (counts: { unpaid: number; hourly: number }) => void,
) {
  await db.transaction(async (tx) => {
    await lockActiveAccount(tx, order.userId);
    checkLimits?.(await readOrderCounts(tx, order.userId));
    await tx.insert(paymentOrders).values(order);
    if (delays.length) {
      await tx.insert(jobs).values(
        delays.map((minutes) => ({
          kind: "reconcile_payment",
          payload: { orderId: order.id },
          runAfter: sql`now() + make_interval(mins => ${minutes}::int)`,
        })),
      );
    }
  });
}

export async function closeUnstartedOrder(orderId: string) {
  await db
    .update(jobs)
    .set({ status: "done", error: orderCreateFailed, updatedAt: sql`now()` })
    .where(
      and(
        eq(jobs.kind, "reconcile_payment"),
        sql`${jobs.payload}->>'orderId' = ${orderId}`,
        eq(jobs.status, "queued"),
      ),
    );
}

export async function findUserOrder(userId: string, id: string) {
  const [row] = await db
    .select({
      id: paymentOrders.id,
      status: paymentOrders.status,
      credits: paymentOrders.credits,
      amount: paymentOrders.amount,
    })
    .from(paymentOrders)
    .where(and(eq(paymentOrders.id, id), eq(paymentOrders.userId, userId)));
  return row;
}

const ledgerFields = {
  reason: creditsLedger.reason,
  paymentRef: creditsLedger.paymentRef,
  note: creditsLedger.note,
  delta: creditsLedger.delta,
};

export function findOrderLedger(userId: string, orderId: string) {
  return db
    .select(ledgerFields)
    .from(creditsLedger)
    .where(and(eq(creditsLedger.userId, userId), eq(creditsLedger.paymentOrderId, orderId)));
}

export async function findOrderById(id: string) {
  const [row] = await db.select().from(paymentOrders).where(eq(paymentOrders.id, id));
  return row;
}

/**
 * Lock the order before ledger inserts to prevent duplicate webhook deadlocks.
 *
 * @remarks
 * Each insert otherwise holds a key-share lock that conflicts with updating the unique provider payment ID.
 */
async function lockOrder(tx: Tx, id: string) {
  const [order] = await tx
    .select({ userId: paymentOrders.userId })
    .from(paymentOrders)
    .where(eq(paymentOrders.id, id))
    .for("update");
  return order;
}

export async function findPurchase(orderId: string) {
  const [purchase] = await db
    .select({ paymentRef: creditsLedger.paymentRef, userId: creditsLedger.userId })
    .from(creditsLedger)
    .where(and(eq(creditsLedger.paymentOrderId, orderId), eq(creditsLedger.reason, "purchase")));
  return purchase;
}

function readLedger(tx: Tx, orderId: string) {
  return tx
    .select(ledgerFields)
    .from(creditsLedger)
    .where(eq(creditsLedger.paymentOrderId, orderId));
}

/** Serialize webhooks on the order so the unique purchase index suppresses duplicate credits. */
export async function recordPurchase(
  order: PaymentOrder,
  paymentId: string,
  choose: (rows: Awaited<ReturnType<typeof readLedger>>) => string | undefined = () => paymentId,
) {
  return db.transaction(async (tx) => {
    const locked = await lockOrder(tx, order.id);
    if (!locked) return false;
    const rows = await readLedger(tx, order.id);
    const providerPaymentId = choose(rows);
    if (!providerPaymentId) return undefined;
    const inserted = await tx
      .insert(creditsLedger)
      .values({
        userId: locked.userId,
        delta: order.credits,
        reason: "purchase",
        paymentOrderId: order.id,
        paymentRef: providerPaymentId,
      })
      .onConflictDoNothing()
      .returning(ledgerFields);
    const { purchase, purchaseNotes, adjustments, statusWrites } = paymentRule(
      order,
      [...rows, ...inserted],
      providerPaymentId,
    );
    if (!purchase) return false;
    for (const note of purchaseNotes) {
      await tx
        .update(creditsLedger)
        .set({ note })
        .where(
          and(eq(creditsLedger.paymentOrderId, order.id), eq(creditsLedger.reason, "purchase")),
        );
    }
    for (const adjustment of adjustments) {
      await tx.insert(creditsLedger).values({
        userId: locked.userId,
        paymentOrderId: order.id,
        ...adjustment,
      });
    }
    for (const status of statusWrites) {
      await tx.update(paymentOrders).set({ status }).where(eq(paymentOrders.id, order.id));
    }
    const credits = [...inserted, ...adjustments].reduce((sum, row) => sum + row.delta, 0);
    if (!inserted.length) return adjustments.length > 0 ? { credits } : false;
    await tx
      .update(paymentOrders)
      .set({ providerPaymentId: null })
      .where(
        and(
          eq(paymentOrders.providerPaymentId, providerPaymentId),
          ne(paymentOrders.id, order.id),
          eq(paymentOrders.status, "refunded"),
          isNull(paymentOrders.paidAt),
        ),
      );
    await tx
      .update(paymentOrders)
      .set({ providerPaymentId, paidAt: sql`now()` })
      .where(eq(paymentOrders.id, order.id));
    return { credits };
  });
}

/** Keep the paise even for a zero debit so later refunds include the full amount. */
export async function recordRefund(
  order: PaymentOrder,
  providerRefundId: string,
  amountPaise: number,
  creditsOwed: (totalPaise: number) => number,
  paymentId?: string,
) {
  return db.transaction(async (tx) => {
    const locked = await lockOrder(tx, order.id);
    if (!locked) return undefined;
    const rows = await readLedger(tx, order.id);
    const note = !paymentId ? String(amountPaise) : `${amountPaise}:${paymentId}`;
    const refund = { reason: "refund", note, paymentRef: providerRefundId, delta: 0 };
    const { debit, status } = paymentRule(order, [...rows, refund], undefined, creditsOwed);
    const inserted = await tx
      .insert(creditsLedger)
      .values({
        userId: locked.userId,
        delta: -debit,
        reason: "refund",
        note,
        paymentOrderId: order.id,
        paymentRef: providerRefundId,
      })
      .onConflictDoNothing({ target: creditsLedger.paymentRef })
      .returning({ id: creditsLedger.id });
    if (!inserted.length) return undefined;
    await tx.update(paymentOrders).set({ status }).where(eq(paymentOrders.id, order.id));
    return debit;
  });
}
