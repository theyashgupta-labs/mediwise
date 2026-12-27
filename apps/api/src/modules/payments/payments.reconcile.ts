import { z } from "zod";
import { dayMs } from "../../config/constants.js";
import { env } from "../../config/env.js";
import { assertJobClaim } from "../../lib/job-claim.js";
import { log } from "../../middleware/logger.js";
import { cashfreeProvider } from "./payments.cashfree.js";
import { paymentCurrency } from "./payments.config.js";
import * as repo from "./payments.repo.js";
import { initialNote, paymentRule } from "./payments.service.js";

const paymentSchema = z.record(z.string(), z.unknown());
type Payment = z.infer<typeof paymentSchema>;
type Order = NonNullable<Awaited<ReturnType<typeof repo.findOrderById>>>;
const failedStatuses = new Set(["FAILED", "USER_DROPPED", "NOT_ATTEMPTED"]);

const categorySchema = z.enum(["configuration", "provider", "mismatch", "ledger"]);

export class PaymentFailure extends Error {
  constructor(readonly category: z.infer<typeof categorySchema>) {
    super(category);
  }

  static from(error: unknown) {
    if (error instanceof PaymentFailure) return error;
    const stored = categorySchema.safeParse(error);
    return new PaymentFailure(stored.success ? stored.data : "ledger");
  }
}

async function readProvider<T>(read: () => Promise<T>) {
  await assertJobClaim("write");
  try {
    return await read();
  } catch {
    throw new PaymentFailure("provider");
  }
}

function canRead() {
  return !env.CASHFREE_STUB && Boolean(env.CASHFREE_APP_ID && env.CASHFREE_SECRET_KEY);
}

function alert(orderId: string, reason: string) {
  log.warn(`alert kind=reconcile_payment order=${orderId} reason=${reason}`);
}

function matches(payment: Payment, order: Order) {
  return (
    payment.order_id === order.id &&
    payment.payment_status === "SUCCESS" &&
    payment.payment_currency === paymentCurrency &&
    Number.isFinite(payment.payment_amount) &&
    payment.payment_amount === order.amount / 100
  );
}

function exactId(value: unknown) {
  if (typeof value === "string" && value.length) return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  return undefined;
}

function inspect(attempts: Payment[], order: Order, final: boolean) {
  const ids = new Set<string>();
  let conflict = false;
  let pending = false;
  for (const payment of attempts) {
    const status = payment.payment_status;
    if (typeof status === "string" && failedStatuses.has(status)) continue;
    if (status === "PENDING") {
      pending = true;
      continue;
    }
    const id = exactId(payment.cf_payment_id);
    if (!id || !matches(payment, order)) conflict = true;
    else ids.add(id);
  }
  if (conflict) alert(order.id, "invalid_payment");
  if (pending && final) alert(order.id, "pending");
  return [...ids].sort();
}

async function purchaseForCheck(order: Order, paymentId: string) {
  const existing = await repo.findPurchase(order.id);
  if (existing) return { purchase: existing, inserted: false };

  const refunds = await readProvider(() => cashfreeProvider.fetchRefunds(order.id));
  if (refunds.length) {
    alert(order.id, "refund");
    return { purchase: await repo.findPurchase(order.id), inserted: false };
  }
  await assertJobClaim("write");
  const inserted = await repo.recordPurchase(order, paymentId, undefined, {
    allowPriorRefund: false,
  });
  if (inserted) {
    log.info(`payment credited order=${order.id} source=reconcile_payment`);
  }
  const purchase = await repo.findPurchase(order.id);
  if (!inserted && !purchase) {
    alert(order.id, inserted === undefined ? "refund" : "purchase_conflict");
  }
  return { purchase, inserted };
}

export async function reconcilePayment(orderId: string, runAfter: Date) {
  if (!canRead()) return alert(orderId, "configuration");
  const order = await repo.findOrderById(orderId);
  if (!order) return alert(orderId, "missing_order");
  const final = runAfter.getTime() - order.createdAt.getTime() >= dayMs;
  const attempts = await readProvider(async () =>
    paymentSchema.array().parse((await cashfreeProvider.fetchPayments(orderId)) ?? []),
  );
  const ids = inspect(attempts, order, final);
  if (!ids.length) {
    log.info(`payment check order=${orderId} result=no_qualifying_payment`);
    if (final && (order.paidAt || (await repo.findPurchase(orderId)))) {
      alert(orderId, "missing_payment");
    }
    return;
  }

  const { purchase, inserted } = await purchaseForCheck(order, ids[0]!);
  if (ids.length > 1 || (purchase && purchase.paymentRef !== ids[0])) {
    alert(orderId, "multiple_payments");
  }
  if (!purchase) return;
  if (!purchase.userId && (inserted || final)) alert(orderId, "deleted_account");
  for (const paymentId of ids) {
    if (paymentId === purchase.paymentRef) continue;
    await assertJobClaim("write");
    const rule = paymentRule(order.amount, {
      kind: "paid",
      orderId,
      paymentId,
      amount: order.amount,
    });
    await repo.recordPurchase(order, paymentId, rule);
  }
}

/** Check SDK rounding with exact integers so the dashboard text stays the ledger key. */
function matchesDashboardId(value: unknown, id: string) {
  if (typeof value !== "number" || Number.isSafeInteger(value)) return exactId(value) === id;
  if (!Number.isInteger(value) || value < 0 || !/^[1-9][0-9]+$/.test(id)) return false;
  const exact = BigInt(id);
  const discardedBits = exact.toString(2).length - 53;
  if (discardedBits < 1) return false;
  const step = 1n << BigInt(discardedBits);
  const lower = exact - (exact % step);
  const halfway = lower + step / 2n;
  const roundDown = exact < halfway || (exact === halfway && (lower / step) % 2n === 0n);
  return BigInt(value) === (roundDown ? lower : lower + step);
}

export async function recordReviewedPurchase(orderId: string, paymentId: string) {
  if (!canRead()) throw new PaymentFailure("configuration");
  const order = await repo.findOrderById(orderId);
  if (!order) throw new PaymentFailure("ledger");
  const payment = await readProvider(async () =>
    paymentSchema.parse(await cashfreeProvider.fetchPayment(orderId, paymentId)),
  );
  if (!matches(payment, order) || !matchesDashboardId(payment.cf_payment_id, paymentId)) {
    throw new PaymentFailure("mismatch");
  }
  if (!(await repo.recordPurchase(order, paymentId, undefined, { initialNote }))) {
    throw new PaymentFailure("ledger");
  }
  log.info(`payment credited order=${orderId} source=operator`);
}
