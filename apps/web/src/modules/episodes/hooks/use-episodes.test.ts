/** @vitest-environment jsdom */
import { QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, test } from "vitest";
import { ensureLoaderQuery, queryClient } from "@/config/query-client";
import { fakeNetwork, refuseAfterTokenChange, resetApp, selfProfile } from "@/test/render-app";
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

test("a 401 clears cached episodes data", async () => {
  const key = ["episodes", "profile", selfProfile.id];
  queryClient.setQueryData(key, { episodes: [{ id: "sample" }], proposal: null });
  fakeNetwork({ [`GET /profiles/${selfProfile.id}/episodes`]: refuseAfterTokenChange });
  const refresh = queryClient.fetchQuery({ ...episodesQuery(selfProfile.id), staleTime: 0 });
  await expect(refresh).rejects.toMatchObject({ status: 401 });
  expect(queryClient.getQueryState(key)?.status).toBe("error");
  expect(queryClient.getQueryData(key)).toBeUndefined();
});
