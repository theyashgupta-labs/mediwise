import type { Catalog } from ".";
import { dashboard } from "./en/dashboard";

export function dashboardMessages(catalog: Catalog) {
  return "dashboard" in catalog ? catalog.dashboard : dashboard;
}
