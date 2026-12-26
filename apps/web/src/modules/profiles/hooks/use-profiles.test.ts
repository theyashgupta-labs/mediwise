/** @vitest-environment jsdom */
import { QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, test } from "vitest";
import { queryClient } from "@/config/query-client";
import { fakeNetwork, resetApp, selfProfile } from "@/test/render-app";
import { ensureProfiles, useProfiles } from "./use-profiles";

afterEach(resetApp);

test("the hook shares the pending request for profiles", async () => {
  const requests = fakeNetwork({ "GET /profiles": () => [selfProfile] });
  const pending = ensureProfiles();
  const { result } = renderHook(() => useProfiles(), {
    wrapper: ({ children }) =>
      createElement(QueryClientProvider, { client: queryClient }, children),
  });
  await pending;
  await waitFor(() => expect(result.current.data).toEqual([selfProfile]));
  expect(requests).toHaveLength(1);
});
