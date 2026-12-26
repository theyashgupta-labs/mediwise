/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, test } from "vitest";
import { fakeNetwork, resetApp } from "@/test/render-app";
import { useReportTranslation } from "./use-report-translation";
import { useReport } from "./use-reports";

afterEach(resetApp);

test.each([
  { statuses: [409, 200], failed: false },
  { statuses: [409, 409], failed: true },
  { statuses: [503], failed: true },
])("translation ends with failed = $failed after $statuses", async ({ statuses, failed }) => {
  const id = "00000000-0000-4000-8000-000000000123";
  const client = new QueryClient({ defaultOptions: { mutations: { retryDelay: 0 } } });
  let calls = 0;
  let translation = "missing";
  fakeNetwork({
    [`GET /reports/${id}`]: () => ({ id, status: "done", translation }),
    [`POST /reports/${id}/translation`]: () => {
      const status = statuses[calls++] ?? 200;
      if (status !== 200) return new Response(null, { status });
      translation = "done";
      return { status: translation };
    },
  });
  const { result } = renderHook(() => useReportTranslation(id, useReport(id).data?.translation), {
    wrapper: ({ children }) => createElement(QueryClientProvider, { client }, children),
  });

  await waitFor(() => {
    expect(calls).toBe(statuses.length);
    expect(result.current).toEqual({ translating: false, failed });
  });
});
