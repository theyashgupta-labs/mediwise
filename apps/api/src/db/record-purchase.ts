import { z } from "zod";
import { log } from "../middleware/logger.js";
import { PaymentFailure, recordReviewedPurchase } from "../modules/payments/index.js";

const args = z.tuple([z.uuid(), z.string().min(1)]).safeParse(process.argv.slice(2));
if (!args.success) {
  log.error("payment review reason=mismatch usage=payments:record-purchase <orderId> <paymentId>");
  process.exit(1);
}

const [orderId, paymentId] = args.data;
try {
  await recordReviewedPurchase(orderId, paymentId);
} catch (error) {
  const { category } = PaymentFailure.from(error);
  log.error(`payment review order=${orderId} reason=${category}`);
  process.exit(1);
}
process.exit(0);
