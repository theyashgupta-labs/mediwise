import { formatReportDate } from "@/modules/reports";

export function reportDateLabel(date: string, uploaded?: boolean) {
  return formatReportDate(uploaded ? null : date, date);
}
