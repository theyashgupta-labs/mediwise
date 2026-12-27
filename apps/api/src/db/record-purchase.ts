import { z } from "zod";
import { log } from "../middleware/logger.js";
import { recordReviewedPurchase } from "../modules/payments/index.js";

const args = z.tuple([z.uuid(), z.string().min(1)]).safeParse(process.argv.slice(2));
if (!args.success) {
  log.error("Usage: payments:record-purchase <orderId> <paymentId>");
  process.exit(1);
}

const [orderId, paymentId] = args.data;
try {
  await recordReviewedPurchase(orderId, paymentId);
} catch {
  log.error(`payment review order=${orderId} reason=verify_ledger`);
  process.exit(1);
}
process.exit(0);
