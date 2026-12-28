/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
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

test("the first 401 clears cached values before retries finish", async () => {
  const client = new QueryClient();
  const queryKey = ["markers", "r1", "tsh"];
  const error = new ProblemError("Unauthorized", 401);
  let refused = false;
  const { result, unmount } = renderHook(
    () => {
      const query = useQuery({
        queryKey,
        queryFn: async () => {
          if (refused) throw error;
          return [3];
        },
        retry: 2,
        retryDelay: 30_000,
      });
      useRefusedQuery(query);
      return query;
    },
    {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  );

  try {
    await waitFor(() => expect(result.current.data).toEqual([3]));
    refused = true;
    act(() => {
      void client.refetchQueries({ queryKey, exact: true });
    });
    await waitFor(() =>
      expect(client.getQueryState(queryKey)).toMatchObject({
        fetchFailureReason: error,
        fetchStatus: "fetching",
        error: null,
        data: undefined,
      }),
    );
  } finally {
    unmount();
    client.clear();
  }
});
