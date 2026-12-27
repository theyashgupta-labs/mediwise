import { and, eq, isNull, ne, notExists, sql } from "drizzle-orm";
import { db } from "../../db/client.js";
import { lockActiveAccount, type Tx } from "../../db/deleted-accounts.js";
import { creditsLedger, jobs, paymentOrders } from "../../db/schema.js";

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

export async function findRefundTotals(userId: string, orderId: string) {
  const [row] = await db
    .select({
      refunded: sql`
        coalesce(sum(${creditsLedger.note}::bigint) filter (where ${creditsLedger.reason} = 'refund'), 0)
      `.mapWith(Number),
      missingAmounts: sql`
        count(*) filter (where ${creditsLedger.reason} = 'refund' and ${creditsLedger.note} is null)
      `.mapWith(Number),
      purchaseNote: sql<string | null>`
        max(${creditsLedger.note}) filter (where ${creditsLedger.reason} = 'purchase')
      `,
    })
    .from(creditsLedger)
    .where(and(eq(creditsLedger.userId, userId), eq(creditsLedger.paymentOrderId, orderId)));
  return row!;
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
    .select({
      userId: paymentOrders.userId,
      providerPaymentId: paymentOrders.providerPaymentId,
    })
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

export type PaymentRule = (
  purchase: { paymentRef: string | null; note: string | null } | undefined,
  totalPaise: number,
) => {
  note: string | null;
  uncoveredPaise: number;
  keepStatus: boolean;
  providerPaymentId?: string;
};

async function applyPaymentRule(
  tx: Tx,
  orderId: string,
  rule: PaymentRule | undefined,
  totalPaise: number,
) {
  if (!rule) {
    return {
      uncoveredPaise: totalPaise,
      keepStatus: false,
      saveNote: undefined,
      providerPaymentId: undefined,
    };
  }
  const [purchase] = await tx
    .select({
      id: creditsLedger.id,
      paymentRef: creditsLedger.paymentRef,
      note: creditsLedger.note,
    })
    .from(creditsLedger)
    .where(and(eq(creditsLedger.paymentOrderId, orderId), eq(creditsLedger.reason, "purchase")));
  const { note, ...result } = rule(purchase, totalPaise);
  if (!purchase) return { ...result, saveNote: undefined };
  if (!note) return { ...result, saveNote: undefined };
  const saveNote = () =>
    tx.update(creditsLedger).set({ note }).where(eq(creditsLedger.id, purchase.id));
  return { ...result, saveNote };
}

/** Serialize webhooks on the order so the unique purchase index suppresses duplicate credits. */
export async function recordPurchase(
  order: PaymentOrder,
  providerPaymentId: string,
  rule?: PaymentRule,
  {
    allowPriorRefund = true,
    initialNote,
  }: {
    allowPriorRefund?: boolean;
    initialNote?: (storedId: string | null, paymentId: string) => string | null;
  } = {},
) {
  return db.transaction(async (tx) => {
    const locked = await lockOrder(tx, order.id);
    if (!locked) return false;
    if (!allowPriorRefund) {
      const refunds = await tx
        .select({ id: creditsLedger.id })
        .from(creditsLedger)
        .where(and(eq(creditsLedger.paymentOrderId, order.id), eq(creditsLedger.reason, "refund")))
        .limit(1);
      if (refunds.length) return undefined;
    }
    const inserted = await tx
      .insert(creditsLedger)
      .values({
        userId: locked.userId,
        delta: order.credits,
        reason: "purchase",
        note: initialNote?.(locked.providerPaymentId, providerPaymentId),
        paymentOrderId: order.id,
        paymentRef: providerPaymentId,
      })
      .onConflictDoNothing()
      .returning({ id: creditsLedger.id });
    if (inserted.length === 0) {
      const { saveNote } = await applyPaymentRule(tx, order.id, rule, 0);
      await saveNote?.();
      return false;
    }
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
    await tx
      .update(paymentOrders)
      .set({ status: "paid" })
      .where(and(eq(paymentOrders.id, order.id), eq(paymentOrders.status, "created")));
    return true;
  });
}

/** Keep the paise even for a zero debit so later refunds include the full amount. */
export async function recordRefund(
  order: PaymentOrder,
  providerRefundId: string,
  amountPaise: number,
  creditsOwed: (totalPaise: number) => number,
  rule?: PaymentRule,
) {
  return db.transaction(async (tx) => {
    const locked = await lockOrder(tx, order.id);
    if (!locked) return undefined;
    const [prior] = await tx
      .select({
        paise: sql`coalesce(sum(${creditsLedger.note}::bigint), 0)`.mapWith(Number),
        debited: sql`-coalesce(sum(${creditsLedger.delta}), 0)`.mapWith(Number),
      })
      .from(creditsLedger)
      .where(and(eq(creditsLedger.paymentOrderId, order.id), eq(creditsLedger.reason, "refund")));
    const { uncoveredPaise, keepStatus, saveNote, providerPaymentId } = await applyPaymentRule(
      tx,
      order.id,
      rule,
      prior!.paise + amountPaise,
    );
    const debit = Math.max(0, creditsOwed(uncoveredPaise) - prior!.debited);
    const inserted = await tx
      .insert(creditsLedger)
      .values({
        userId: locked.userId,
        delta: -debit,
        reason: "refund",
        note: String(amountPaise),
        paymentOrderId: order.id,
        paymentRef: providerRefundId,
      })
      .onConflictDoNothing({ target: creditsLedger.paymentRef })
      .returning({ id: creditsLedger.id });
    if (inserted.length === 0) return undefined;
    await saveNote?.();
    if (!keepStatus) {
      await tx
        .update(paymentOrders)
        .set({ status: "refunded" })
        .where(eq(paymentOrders.id, order.id));
    }
    if (!providerPaymentId) return debit;
    const holder = tx
      .select({ id: paymentOrders.id })
      .from(paymentOrders)
      .where(eq(paymentOrders.providerPaymentId, providerPaymentId));
    await tx
      .update(paymentOrders)
      .set({ providerPaymentId })
      .where(and(eq(paymentOrders.id, order.id), notExists(holder)));
    return debit;
  });
}
