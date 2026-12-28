/** @vitest-environment jsdom */
import { afterEach, expect, test } from "vitest";
import { queryClient } from "@/config/query-client";
import { fakeNetwork, problem, resetApp } from "@/test/render-app";
import { requireAdmin } from "./use-admin";

afterEach(resetApp);

test("requireAdmin resolves after one request when the API returns 500", async () => {
  const requests = fakeNetwork({ "GET /admin/failed-reports": () => problem(500) });
  const defaults = queryClient.getDefaultOptions();
  queryClient.setDefaultOptions({
    ...defaults,
    queries: { ...defaults.queries, retry: 3, retryDelay: 0 },
  });
  try {
    await expect(requireAdmin()).resolves.toBeUndefined();
    expect(requests.map(({ path }) => path)).toEqual(["/admin/failed-reports"]);
  } finally {
    queryClient.setDefaultOptions(defaults);
  }
});
