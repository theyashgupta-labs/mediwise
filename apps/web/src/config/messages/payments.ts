import type { Catalog } from ".";
import { payments } from "./en/payments";

export function paymentsMessages(catalog: Catalog) {
  return "payments" in catalog ? catalog.payments : payments;
}
