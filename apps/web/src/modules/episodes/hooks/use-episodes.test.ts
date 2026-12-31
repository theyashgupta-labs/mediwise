/** @vitest-environment jsdom */
import { QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement } from "react";
import { afterEach, expect, test } from "vitest";
import { ensureLoaderQuery, queryClient } from "@/config/query-client";
import { messages } from "@/test/messages";
import {
  fakeNetwork,
  familyNetwork,
  memberProfile,
  problem,
  refuseAfterTokenChange,
  renderApp,
  resetApp,
  selfProfile,
} from "@/test/render-app";
import {
  discardReportDerivedQueries,
  episodesQuery,
  useEpisode,
  useEpisodes,
} from "./use-episodes";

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

test.each([false, true])(
  "an observed detail reloads when its profile list omits it or is absent (cached=%s)",
  async (cached) => {
    const id = "sample";
    const key = ["episodes", id];
    const original = { profileId: selfProfile.id, summary: ["The report is present."] };
    const current = { ...original, summary: ["The report is gone."] };
    queryClient.setQueryData(key, original);
    if (cached) {
      const { queryKey } = episodesQuery(selfProfile.id);
      queryClient.setQueryData(queryKey, { episodes: [], proposal: null });
    }
    const requests = fakeNetwork({ [`GET /episodes/${id}`]: () => current });
    const { result } = renderHook(() => useEpisode(id), {
      wrapper: ({ children }) =>
        createElement(QueryClientProvider, { client: queryClient }, children),
    });
    expect(result.current.data).toEqual(original);

    act(() => discardReportDerivedQueries(queryClient, selfProfile.id));

    await waitFor(() => expect(result.current.data).toEqual(current));
    expect(requests).toHaveLength(1);
  },
);

test.each([
  { deleted: false, outcome: "is shared on remount" },
  { deleted: true, outcome: "is discarded after deletion" },
])("a pending episode read $outcome without an extra request", async ({ deleted }) => {
  const id = "sample";
  const episode = { profileId: selfProfile.id, summary: ["Sample summary."] };
  let finish!: (value: typeof episode) => void;
  const held = new Promise<typeof episode>((resolve) => {
    finish = resolve;
  });
  const requests = fakeNetwork({ [`GET /episodes/${id}`]: () => held });
  const mount = () =>
    renderHook(() => useEpisode(id), {
      wrapper: ({ children }) =>
        createElement(QueryClientProvider, { client: queryClient }, children),
    });
  const view = mount();
  await waitFor(() => expect(requests).toHaveLength(1));
  view.unmount();

  if (deleted) {
    act(() => discardReportDerivedQueries(queryClient, selfProfile.id));
    await act(async () => finish(episode));
    await waitFor(() => expect(queryClient.getQueryState(["episodes", id])).toBeUndefined());
  } else {
    const { result } = mount();
    await act(async () => finish(episode));
    await waitFor(() => expect(result.current.data).toEqual(episode));
  }
  expect(requests).toHaveLength(1);
});

test("pending episodes reload only for the removed profile", async () => {
  const affectedId = "00000000-0000-4000-8000-000000000011";
  const otherId = "00000000-0000-4000-8000-000000000012";
  const affected = { profileId: memberProfile.id, summary: ["Text from the removed profile."] };
  const other = { profileId: selfProfile.id, summary: ["Text from the remaining profile."] };
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let removed = false;
  const requests = familyNetwork({
    "GET /profiles": () => (removed ? [selfProfile] : [selfProfile, memberProfile]),
    [`GET /profiles/${selfProfile.id}/episodes`]: () => ({ episodes: [], proposal: null }),
    [`GET /episodes/${affectedId}`]: () => (removed ? problem(404) : held.then(() => affected)),
    [`GET /episodes/${otherId}`]: () => held.then(() => other),
    [`DELETE /profiles/${memberProfile.id}`]: () => {
      removed = true;
      return new Response(null, { status: 204 });
    },
  });
  await renderApp("/profiles");
  const { result } = renderHook(
    () => ({ affected: useEpisode(affectedId), other: useEpisode(otherId) }),
    {
      wrapper: ({ children }) =>
        createElement(QueryClientProvider, { client: queryClient }, children),
    },
  );
  const reads = () => requests.filter(({ path }) => path.startsWith("/episodes/"));
  const text = messages.en.profiles;
  const name = text.card.remove(memberProfile.name);

  try {
    await waitFor(() => expect(reads()).toHaveLength(2));
    await userEvent.click(await screen.findByRole("button", { name }));
    await userEvent.click(await screen.findByRole("button", { name: text.remove.confirm }));
    await screen.findByText(text.page.removed(memberProfile.name));
    expect(reads()).toHaveLength(2);
    expect(result.current.affected.data).toBeUndefined();
    expect(result.current.other.data).toBeUndefined();
  } finally {
    await act(async () => release());
  }

  await waitFor(() => {
    expect(result.current.affected.data).toBeNull();
    expect(result.current.other.data).toEqual(other);
  });
  expect(reads().filter(({ path }) => path === `/episodes/${affectedId}`)).toHaveLength(2);
  expect(reads().filter(({ path }) => path === `/episodes/${otherId}`)).toHaveLength(1);
}, 15_000);
