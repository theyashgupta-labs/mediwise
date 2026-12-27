import type { Catalog } from ".";
import { report } from "./en/report";

export function reportMessages(catalog: Catalog) {
  return "report" in catalog ? catalog.report : report;
}
