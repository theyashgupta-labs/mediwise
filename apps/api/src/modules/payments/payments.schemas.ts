import { z } from "zod";
import { uuidSchema } from "../../common/validate.js";
import { paymentPacks } from "./payments.config.js";

const packIds = paymentPacks.map((pack) => pack.id) as [string, ...string[]];

export const createOrderSchema = z.object({ packId: z.enum(packIds) });

const cashfreeId = z.union([z.string(), z.number()]).transform(String);
const paiseSchema = z
  .number()
  .transform((rupees) => Math.round(rupees * 100))
  .pipe(z.int().positive());

export const cashfreeWebhookTypeSchema = z.object({ type: z.string() });

/** Cashfree versions alternate between numeric and string IDs. */
export const cashfreePaymentSuccessSchema = z.object({
  data: z.object({
    order: z.object({ order_id: uuidSchema }),
    payment: z.object({ cf_payment_id: cashfreeId, payment_amount: paiseSchema }),
  }),
});

export const cashfreeRefundStatusSchema = z.object({
  data: z.object({ refund: z.object({ refund_status: z.string() }) }),
});

export const cashfreeRefundSchema = z.object({
  data: z.object({
    refund: z.object({
      cf_refund_id: cashfreeId,
      order_id: uuidSchema,
      refund_amount: paiseSchema,
    }),
  }),
});
