import type { Catalog } from ".";
import { trends } from "./en/trends";

export function trendsMessages(catalog: Catalog) {
  return "trends" in catalog ? catalog.trends : trends;
}
