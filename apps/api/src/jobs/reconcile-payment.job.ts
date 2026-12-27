import { z } from "zod";
import { ClaimLostError } from "../common/errors.js";
import { assertJobClaim } from "../lib/job-claim.js";
import { log } from "../middleware/logger.js";
import { reconcilePayment } from "../modules/payments/index.js";

const payloadSchema = z.object({ orderId: z.uuid() });

export async function handleReconcilePayment(payload: unknown, runAfter: Date) {
  const { orderId } = payloadSchema.parse(payload);
  try {
    await assertJobClaim("write");
    await reconcilePayment(orderId, runAfter);
  } catch (error) {
    if (error instanceof ClaimLostError) throw error;
    throw new Error("Payment check failed");
  }
}

export async function failReconcilePayment(payload: unknown) {
  const parsed = payloadSchema.safeParse(payload);
  const order = parsed.success ? parsed.data.orderId : "invalid";
  log.warn(`alert kind=reconcile_payment order=${order} reason=attempts_exhausted`);
}
