/** @vitest-environment jsdom */
import { QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, test } from "vitest";
import { ensureLoaderQuery, queryClient } from "@/config/query-client";
import { fakeNetwork, resetApp } from "@/test/render-app";
import { familyQuery, useFamily } from "./use-family";

afterEach(resetApp);

test("the hook shares the pending request for family members", async () => {
  const requests = fakeNetwork({ "GET /dashboard/family": () => [] });
  const pending = ensureLoaderQuery(familyQuery);
  const { result } = renderHook(() => useFamily(), {
    wrapper: ({ children }) =>
      createElement(QueryClientProvider, { client: queryClient }, children),
  });
  await pending;
  await waitFor(() => expect(result.current.data).toEqual([]));
  expect(requests).toHaveLength(1);
});
