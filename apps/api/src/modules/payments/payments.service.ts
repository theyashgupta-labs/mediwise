import { randomUUID } from "node:crypto";
import { AppError } from "../../common/errors.js";
import { env } from "../../config/env.js";
import { log } from "../../middleware/logger.js";
import { isOverBudget } from "../spend/index.js";
import { cashfreeProvider } from "./payments.cashfree.js";
import {
  maxOrdersPerHour,
  maxUnpaidOrders,
  paymentCurrency,
  paymentPacks,
} from "./payments.config.js";
import type { PaymentEvent, PaymentProvider } from "./payments.provider.js";
import * as repo from "./payments.repo.js";
import { webhookEventSchema } from "./payments.schemas.js";

const stubProvider: PaymentProvider = {
  ...cashfreeProvider,
  /** Stub order creation only so even e2e credits require a signed webhook. */
  createOrder: ({ orderId }) => Promise.resolve({ sessionId: `session_stub_${orderId}` }),
};

const checkMinutes = [15, 60, 24 * 60];

export async function listPacks() {
  let readsPaused = false;
  try {
    readsPaused = await isOverBudget();
  } catch (error) {
    log.error("Could not check the report budget for credit packs", error);
  }
  return paymentPacks.map((pack) => ({ ...pack, readsPaused }));
}

export async function createOrder(userId: string, email: string, packId: string) {
  const pack = paymentPacks.find((candidate) => candidate.id === packId);
  if (!pack) throw new AppError(400, "This credit pack does not exist.");
  const id = randomUUID();
  const provider = env.CASHFREE_STUB ? stubProvider : cashfreeProvider;
  await repo.insertOrder(
    { id, userId, packId: pack.id, credits: pack.credits, amount: pack.amount },
    env.CASHFREE_STUB ? [] : checkMinutes,
    ({ unpaid, hourly }) => {
      if (unpaid >= maxUnpaidOrders) {
        throw new AppError(
          429,
          `We have no payment confirmation for ${maxUnpaidOrders} of your orders from the last 24 hours. Try again later.`,
        );
      }
      if (hourly >= maxOrdersPerHour) {
        throw new AppError(
          429,
          `You started ${maxOrdersPerHour} orders in one hour. Try again later.`,
        );
      }
    },
  );
  let session;
  try {
    session = await provider.createOrder({
      orderId: id,
      amount: pack.amount,
      userId,
      email,
      packId: pack.id,
      label: pack.label,
    });
  } catch (error) {
    log.warn(`payment order create failed order=${id}`);
    await repo.closeUnstartedOrder(id).catch(() => {
      log.warn(`payment order close failed order=${id}`);
    });
    throw error;
  }
  await getOrder(userId, id);
  return { id, sessionId: session.sessionId, amount: pack.amount, currency: paymentCurrency };
}

export async function getOrder(userId: string, id: string) {
  const order = await repo.findUserOrder(userId, id);
  if (!order) throw new AppError(404, "We could not find this order");
  const { status, credits, amount } = order;
  let partialRefund = false;
  if (status === "refunded") {
    const { refunded, purchaseNote, missingAmounts } = await repo.findRefundTotals(userId, id);
    const extras = extraPayments(purchaseNote);
    const earlyRefunds = Object.values(extras).filter((paise) => paise === 0).length;
    const paid = amount * (1 + earlyRefunds) + extraPaise(extras);
    partialRefund = missingAmounts === 0 && refunded < paid;
  }
  return { id: order.id, status, credits, partialRefund };
}

export function initialNote(storedId: string | null, paymentId: string) {
  return storedId && storedId !== paymentId ? JSON.stringify({ [storedId]: 0 }) : null;
}

function extraPayments(note: string | null): Record<string, number> {
  return note ? JSON.parse(note) : {};
}

function extraPaise(extras: Record<string, number>) {
  return Object.values(extras).reduce((sum, amount) => sum + amount, 0);
}

export function paymentRule(
  price: number,
  event: Exclude<PaymentEvent, { kind: "ignored" }>,
): repo.PaymentRule {
  return (purchase, totalPaise) => {
    const { paymentId } = event;
    if (!purchase) {
      return {
        note: null,
        uncoveredPaise: totalPaise,
        keepStatus: false,
        providerPaymentId: event.kind === "refunded" ? paymentId || undefined : undefined,
      };
    }
    let extras = extraPayments(purchase.note);
    let note = null;
    if (paymentId && paymentId !== purchase.paymentRef) {
      const previous = Object.hasOwn(extras, paymentId) ? extras[paymentId]! : 0;
      const amount = event.kind === "paid" ? price : Math.min(price, previous + event.amount);
      if (amount !== previous) {
        extras = { ...extras, [paymentId]: amount };
        note = JSON.stringify(extras);
      }
    }
    const coveredPaise = extraPaise(extras);
    return {
      note,
      uncoveredPaise: Math.max(0, totalPaise - coveredPaise),
      keepStatus: coveredPaise > 0 && totalPaise <= coveredPaise,
    };
  };
}

/** Acknowledge unrelated events to stop provider retries. */
export async function handleWebhook(rawBody: string, header: (name: string) => string | undefined) {
  if (!(await cashfreeProvider.verifyWebhook(rawBody, header))) {
    throw new AppError(400, "The webhook signature is not valid.");
  }
  const event = cashfreeProvider.parseEvent(rawBody);
  if (event.kind === "ignored") return;
  const parsed = webhookEventSchema.safeParse(event);
  if (!parsed.success) {
    return log.error(
      "Could not parse signed webhook",
      parsed.error.issues.map(({ path, code }) => ({ path: path.join("."), code })),
    );
  }
  const order = await repo.findOrderById(event.orderId);
  if (!order || (event.kind === "paid" && event.amount !== order.amount)) {
    return log.error(
      `webhook event=${event.kind} order=${event.orderId} webhookPaise=${event.amount} orderPaise=${order?.amount ?? "none"}`,
    );
  }
  const rule = paymentRule(order.amount, event);
  if (event.kind === "paid") {
    if (await repo.recordPurchase(order, event.paymentId, rule, { initialNote })) {
      log.info(`payment credited order=${order.id} credits=${order.credits}`);
    }
    return;
  }
  const credits = await repo.recordRefund(
    order,
    event.refundId,
    event.amount,
    (totalPaise) =>
      Math.min(order.credits, Math.round((order.credits * totalPaise) / order.amount)),
    rule,
  );
  if (credits !== undefined) {
    log.info(`refund debited order=${order.id} credits=${credits}`);
  }
}
