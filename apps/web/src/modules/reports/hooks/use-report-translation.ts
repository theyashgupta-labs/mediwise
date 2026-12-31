import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { ProblemError } from "@/common/utils/problem-error-class";
import { translateReport } from "../api";
import type { ReportDetail } from "../types";

/**
 * Asks once for a missing translation and once more after a 409, then reloads the report.
 *
 * @remarks
 * The API stores the result, so a reload or a second tab never pays for a second translation. Returns true while
 * the translation runs, so the export can wait before it prints.
 */
export function useReportTranslation(
  reportId: string,
  translation: ReportDetail["translation"] | undefined,
) {
  const queryClient = useQueryClient();
  const asked = useRef<string | null>(null);
  const { mutate, isError } = useMutation({
    mutationFn: translateReport,
    retry: (count, error) => count === 0 && error instanceof ProblemError && error.status === 409,
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["reports", reportId] }),
  });
  const missing = translation === "missing";
  useEffect(() => {
    if (!missing || asked.current === reportId) return;
    asked.current = reportId;
    mutate(reportId);
  }, [missing, mutate, reportId]);
  return { translating: missing && !isError, failed: translation === "failed" || isError };
}
