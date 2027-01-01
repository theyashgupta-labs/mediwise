import { getT } from "@/common/hooks/use-locale";
import { trendsMessages } from "@/config/messages/trends";
import { uniqueLabels } from "@/modules/reports";
import type { CompareRow, Comparison, ReportHeader } from "../types";

export function reportLabels(reports: ReportHeader[]) {
  return uniqueLabels(reports, "compare");
}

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

export const verdictStyles: Record<CompareRow["verdictChange"], string> = {
  improved: "text-optimal",
  worsened: "text-risk",
  same: "text-muted-foreground",
  new: "text-foreground",
  gone: "text-muted-foreground",
};
