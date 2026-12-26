/** @vitest-environment jsdom */
import { QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, test } from "vitest";
import { ensureLoaderQuery, queryClient } from "@/config/query-client";
import { fakeNetwork, resetApp, selfProfile } from "@/test/render-app";
import { episodesQuery, useEpisodes } from "./use-episodes";

afterEach(resetApp);

test("the hook shares the pending request for episodes", async () => {
  const requests = fakeNetwork({ [`GET /profiles/${selfProfile.id}/episodes`]: () => [] });
  const pending = ensureLoaderQuery(episodesQuery(selfProfile.id));
  const { result } = renderHook(() => useEpisodes(selfProfile.id), {
    wrapper: ({ children }) =>
      createElement(QueryClientProvider, { client: queryClient }, children),
  });
  await pending;
  await waitFor(() => expect(result.current.data).toEqual([]));
  expect(requests).toHaveLength(1);
});
