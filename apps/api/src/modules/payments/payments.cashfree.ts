import type * as CashfreeSdk from "cashfree-pg";
import { z } from "zod";
import { env } from "../../config/env.js";
import { loadCashfreeSdk } from "../../lib/cashfree.js";
import type { PaymentProvider } from "./payments.provider.js";
import {
  cashfreePaymentSuccessSchema,
  cashfreeRefundSchema,
  cashfreeWebhookTypeSchema,
} from "./payments.schemas.js";

const placeholderPhone = "9999999999";

let client: CashfreeSdk.Cashfree | undefined;

/** Disable SDK analytics because the default starts Sentry and sends errors to Cashfree. */
function cashfree({ Cashfree, CFEnvironment }: typeof CashfreeSdk) {
  if (!env.CASHFREE_APP_ID || !env.CASHFREE_SECRET_KEY)
    throw new Error("Cashfree keys are not set");
  client ??= new Cashfree(
    env.CASHFREE_ENV === "production" ? CFEnvironment.PRODUCTION : CFEnvironment.SANDBOX,
    env.CASHFREE_APP_ID,
    env.CASHFREE_SECRET_KEY,
    undefined,
    undefined,
    undefined,
    false,
  );
  return client;
}

const toRupees = (paise: number) => paise / 100;
const toPaise = (rupees: number) => Math.round(rupees * 100);

const missingOrder = z.object({ response: z.object({ status: z.literal(404) }) });
const readOptions = () => ({ signal: AbortSignal.timeout(5_000) });

function readList(data: unknown): unknown[] {
  if (!Array.isArray(data)) throw new Error("Invalid Cashfree list");
  return data;
}

export const cashfreeProvider: PaymentProvider = {
  /**
   * Cashfree requires a phone and an alphanumeric customer ID, so use a placeholder and strip UUID dashes.
   *
   * @remarks
   * ponytail: Ask for a phone at checkout if Cashfree requires a real number for UPI or receipts.
   */
  async createOrder(order) {
    const sdk = await loadCashfreeSdk();
    const request = {
      order_id: order.orderId,
      order_amount: toRupees(order.amount),
      order_currency: "INR",
      customer_details: {
        customer_id: order.userId.replace(/[^a-zA-Z0-9]/g, ""),
        customer_email: order.email,
        customer_phone: placeholderPhone,
      },
      order_meta: {
        return_url: `${env.CORS_ORIGINS[0]}/credits?order={order_id}`,
        notify_url: env.PAYMENTS_WEBHOOK_URL,
      },
      order_note: order.label,
      order_tags: { userId: order.userId, packId: order.packId },
    };
    const { data } = await cashfree(sdk).PGCreateOrder(request, undefined, undefined, {
      signal: AbortSignal.timeout(30_000),
    });
    if (!data.payment_session_id) throw new Error("Cashfree returned no payment session");
    return { sessionId: data.payment_session_id };
  },

  async fetchPayments(orderId) {
    const client = cashfree(await loadCashfreeSdk());
    try {
      const { data } = await client.PGOrderFetchPayments(
        orderId,
        undefined,
        undefined,
        readOptions(),
      );
      return readList(data);
    } catch (error) {
      if (missingOrder.safeParse(error).success) return undefined;
      throw error;
    }
  },

  async fetchRefunds(orderId) {
    const client = cashfree(await loadCashfreeSdk());
    const { data } = await client.PGOrderFetchRefunds(orderId, undefined, undefined, readOptions());
    return readList(data);
  },

  async fetchPayment(orderId, paymentId) {
    const client = cashfree(await loadCashfreeSdk());
    const { data } = await client.PGOrderFetchPayment(
      orderId,
      paymentId,
      undefined,
      undefined,
      readOptions(),
    );
    return data;
  },

  async verifyWebhook(rawBody, header) {
    const signature = header("x-webhook-signature");
    const timestamp = header("x-webhook-timestamp");
    if (!signature || !timestamp) return false;
    const sdk = await loadCashfreeSdk();
    try {
      cashfree(sdk).PGVerifyWebhookSignature(signature, rawBody, timestamp);
      return true;
    } catch {
      return false;
    }
  },

  /** Read raw payment and refund IDs because some Cashfree versions emit JSON numbers above 2^53. */
  parseEvent(rawBody) {
    const body: unknown = JSON.parse(rawBody, (key, value, context?: { source?: string }) =>
      (key === "cf_payment_id" || key === "cf_refund_id") && typeof value === "number"
        ? context?.source
        : value,
    );
    const { type } = cashfreeWebhookTypeSchema.parse(body);
    if (type === "PAYMENT_SUCCESS_WEBHOOK") {
      const { order, payment } = cashfreePaymentSuccessSchema.parse(body).data;
      return {
        kind: "paid",
        orderId: order.order_id,
        paymentId: payment.cf_payment_id,
        amount: toPaise(payment.payment_amount),
      };
    }
    if (type === "REFUND_STATUS_WEBHOOK") {
      const { refund } = cashfreeRefundSchema.parse(body).data;
      if (refund.refund_status !== "SUCCESS") return { kind: "ignored", type };
      return {
        kind: "refunded",
        orderId: refund.order_id,
        refundId: refund.cf_refund_id,
        ...(refund.cf_payment_id == null ? {} : { paymentId: refund.cf_payment_id }),
        amount: toPaise(refund.refund_amount),
      };
    }
    return { kind: "ignored", type };
  },
};
