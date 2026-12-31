import { getT } from "@/common/hooks/use-locale";
import { trendsMessages } from "@/config/messages/trends";
import type { Comparison } from "../types";

export function summaryLine(summary: Comparison["summary"]) {
  const t = trendsMessages(getT()).summary;
  const parts = [
    t.improved(summary.improved),
    t.worsened(summary.worsened),
    t.same(summary.same),
    t.new(summary.new),
  ];
  if (summary.gone > 0) parts.push(t.gone(summary.gone));
  return parts.join(", ");
}
