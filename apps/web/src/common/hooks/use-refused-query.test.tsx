/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { ProblemError } from "@/common/utils/problem-error";
import { useRefusedQuery } from "./use-refused-query";

afterEach(cleanup);

test.each([
  ["network", false],
  [500, false],
  [503, false],
  [408, false],
  [401, true],
  [403, true],
  [404, true],
  [429, true],
] as const)("a %s error sets refused to %s", (status, refused) => {
  const client = new QueryClient();
  const error =
    status === "network" ? new Error("Network error") : new ProblemError("Request failed", status);
  const { result } = renderHook(() => useRefusedQuery({ data: [1], error }), {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });

  expect(result.current).toBe(refused);
});
