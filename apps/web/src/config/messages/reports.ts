import type { Catalog } from ".";
import { reports } from "./en/reports";

export function reportsMessages(catalog: Catalog) {
  return "reports" in catalog ? catalog.reports : reports;
}
