import { z } from "zod";
import { paymentPacks } from "./payments.config.js";

const packIds = paymentPacks.map((pack) => pack.id) as [string, ...string[]];

export const createOrderSchema = z.object({ packId: z.enum(packIds) });

const cashfreeId = z.union([z.string(), z.number()]).transform(String);

/** JSON.parse can turn 1e400 into Infinity. Let the paise check handle numeric overflow. */
const cashfreeAmount = z.custom<number>((value) => typeof value === "number");

export const webhookEventSchema = z.object({
  orderId: z.uuid(),
  amount: z.int().positive(),
});

export const cashfreeWebhookTypeSchema = z.object({ type: z.string() });

/** Cashfree versions alternate between numeric and string IDs. */
export const cashfreePaymentSuccessSchema = z.object({
  data: z.object({
    order: z.object({ order_id: z.string() }),
    payment: z.object({ cf_payment_id: cashfreeId, payment_amount: cashfreeAmount }),
  }),
});

export const cashfreeRefundSchema = z.object({
  data: z.object({
    refund: z.object({
      cf_refund_id: cashfreeId,
      order_id: z.string(),
      refund_amount: cashfreeAmount,
      refund_status: z.string(),
    }),
  }),
});
