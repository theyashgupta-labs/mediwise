import { z } from "zod";
import { dayMs } from "../../config/constants.js";
import { env } from "../../config/env.js";
import { assertJobClaim } from "../../lib/job-claim.js";
import { log } from "../../middleware/logger.js";
import { cashfreeProvider } from "./payments.cashfree.js";
import { paymentCurrency } from "./payments.config.js";
import * as repo from "./payments.repo.js";

const paymentSchema = z.record(z.string(), z.unknown());
type Payment = z.infer<typeof paymentSchema>;
type Order = NonNullable<Awaited<ReturnType<typeof repo.findOrderById>>>;
const failedStatuses = new Set(["FAILED", "USER_DROPPED", "NOT_ATTEMPTED"]);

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

function inspect(attempts: unknown[], order: Order, final: boolean) {
  const ids = new Set<string>();
  let conflict = false;
  let pending = false;
  for (const attempt of attempts) {
    const payment = paymentSchema.parse(attempt);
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

export async function reconcilePayment(orderId: string, runAfter: Date) {
  if (!canRead()) return alert(orderId, "configuration");
  const order = await repo.findOrderById(orderId);
  if (!order) return alert(orderId, "missing_order");
  const final = runAfter.getTime() - order.createdAt.getTime() >= dayMs;
  const attempts = await cashfreeProvider.fetchPayments(orderId);
  const ids = inspect(attempts ?? [], order, final);
  const purchase = await repo.findPurchase(orderId);
  if (!ids.length) {
    if (final && (purchase || order.providerPaymentId)) alert(orderId, "missing_payment");
    return;
  }
  if (purchase) {
    if (ids.some((id) => id !== purchase.paymentRef)) alert(orderId, "multiple_payments");
    if (!purchase.userId) alert(orderId, "deleted_account");
    return;
  }
  const paymentId = ids[0]!;
  if (ids.length > 1) alert(orderId, "multiple_payments");
  await assertJobClaim("write");
  const refunds = await cashfreeProvider.fetchRefunds(orderId);
  if (refunds.length) return alert(orderId, "refund");
  await assertJobClaim("write");
  const inserted = await repo.recordPurchase(order, paymentId, undefined, {
    allowPriorRefund: false,
  });
  if (!inserted) {
    const current = await repo.findPurchase(orderId);
    if (!current) return alert(orderId, "purchase_conflict");
    if (current.paymentRef !== paymentId) alert(orderId, "multiple_payments");
    return;
  }
  log.info(`payment credited order=${orderId} source=reconcile_payment`);
  if (!(await repo.findOrderById(orderId))?.userId) alert(orderId, "deleted_account");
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
  if (!canRead()) throw new Error("Cashfree is unavailable");
  const order = await repo.findOrderById(orderId);
  if (!order) throw new Error("Missing order");
  const payment = paymentSchema.parse(await cashfreeProvider.fetchPayment(orderId, paymentId));
  if (!matches(payment, order) || !matchesDashboardId(payment.cf_payment_id, paymentId)) {
    throw new Error("Payment does not match the order");
  }
  if (!(await repo.recordPurchase(order, paymentId))) throw new Error("Check the purchase ledger");
  log.info(`payment credited order=${orderId} source=operator`);
}
