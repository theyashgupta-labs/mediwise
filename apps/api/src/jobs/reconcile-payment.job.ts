import { z } from "zod";
import { ClaimLostError } from "../common/errors.js";
import { log } from "../middleware/logger.js";
import { PaymentFailure, reconcilePayment } from "../modules/payments/index.js";

const payloadSchema = z.object({ orderId: z.uuid() });

export async function handleReconcilePayment(payload: unknown, runAfter: Date) {
  const parsed = payloadSchema.safeParse(payload);
  if (!parsed.success) throw new PaymentFailure("mismatch");
  try {
    await reconcilePayment(parsed.data.orderId, runAfter);
  } catch (error) {
    if (error instanceof ClaimLostError) throw error;
    throw PaymentFailure.from(error);
  }
}

export async function failReconcilePayment(payload: unknown, error: unknown) {
  const parsed = payloadSchema.safeParse(payload);
  const order = parsed.success ? parsed.data.orderId : "invalid";
  const { category } = PaymentFailure.from(error);
  log.warn(
    `alert kind=reconcile_payment order=${order} reason=attempts_exhausted category=${category}`,
  );
}
