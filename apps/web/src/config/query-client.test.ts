import { queryOptions } from "@tanstack/react-query";
import { afterEach, expect, test } from "vitest";
import { ensureLoaderQuery, queryClient } from "./query-client";

const defaults = queryClient.getDefaultOptions();

afterEach(() => {
  queryClient.clear();
  queryClient.setDefaultOptions(defaults);
});

test.each([
  { retry: undefined, attempts: 4 },
  { retry: false, attempts: 1 },
])("a loader makes $attempts attempts with retry set to $retry", async ({ retry, attempts }) => {
  if (retry !== undefined) {
    queryClient.setDefaultOptions({ ...defaults, queries: { ...defaults.queries, retry } });
  }
  let calls = 0;
  const options = queryOptions({
    queryKey: ["loader"],
    queryFn: async () => {
      calls++;
      throw new Error("Request failed");
    },
    retryDelay: 0,
  });

  await expect(ensureLoaderQuery(options)).rejects.toThrow("Request failed");
  expect(calls).toBe(attempts);
});
