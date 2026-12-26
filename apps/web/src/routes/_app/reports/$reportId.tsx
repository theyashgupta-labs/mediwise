import { createFileRoute } from "@tanstack/react-router";
import { loadReport, ReportContainer, validateReportSearch } from "@/modules/reports";

export const Route = createFileRoute("/_app/reports/$reportId")({
  validateSearch: validateReportSearch,
  loader: loadReport,
  component: ReportContainer,
});
