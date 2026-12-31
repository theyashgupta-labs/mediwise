/** @vitest-environment jsdom */
import { QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement } from "react";
import { afterEach, expect, test } from "vitest";
import { ensureLoaderQuery, queryClient } from "@/config/query-client";
import { episodesQuery } from "@/modules/episodes";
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
import type { YearReview } from "../types";
import { useWriteYearReviewIntro, useYearReview, yearReviewQuery } from "./use-year-review";

afterEach(resetApp);

const review: YearReview = {
  from: "2025-11-01",
  to: "2026-08-01",
  reportCount: 3,
  labCount: 1,
  score: { from: null, to: null },
  moved: [],
  stillAtRisk: [],
  measuredOnce: [],
  intro: null,
};

test("writing an intro updates only the requested profile without reloading either review", async () => {
  const intro = ["This review covers three reports."];
  const requests = fakeNetwork({
    [`GET /profiles/${selfProfile.id}/year-review`]: () => problem(404),
    [`GET /profiles/${memberProfile.id}/year-review`]: () => review,
    [`POST /profiles/${memberProfile.id}/year-review/intro`]: () => ({ ...review, intro }),
  });
  const pending = ensureLoaderQuery(yearReviewQuery(selfProfile.id));
  const { result } = renderHook(
    () => ({
      self: useYearReview(selfProfile.id),
      member: useYearReview(memberProfile.id),
      missing: useYearReview(undefined),
      write: useWriteYearReviewIntro(),
    }),
    {
      wrapper: ({ children }) =>
        createElement(QueryClientProvider, { client: queryClient }, children),
    },
  );
  await pending;
  await waitFor(() => {
    expect(result.current.self.data).toBeNull();
    expect(result.current.member.data?.intro).toBeNull();
  });
  await act(async () => {
    await result.current.write.mutateAsync(memberProfile.id);
  });
  await waitFor(() => expect(result.current.member.data?.intro).toEqual(intro));
  expect(result.current.self.data).toBeNull();
  expect(result.current.missing.fetchStatus).toBe("idle");
  expect(requests).toHaveLength(3);
});

test("remounting a fresh year review after writing its intro sends no additional GET", async () => {
  const profileId = selfProfile.id;
  const withIntro = { ...review, intro: ["This review covers three reports."] };
  const path = `/profiles/${profileId}/year-review`;
  const requests = fakeNetwork({
    [`GET ${path}`]: () => review,
    [`POST ${path}/intro`]: () => withIntro,
  });
  const mount = () =>
    renderHook(() => ({ review: useYearReview(profileId), write: useWriteYearReviewIntro() }), {
      wrapper: ({ children }) =>
        createElement(QueryClientProvider, { client: queryClient }, children),
    });
  const view = mount();
  await waitFor(() => expect(view.result.current.review.data).toEqual(review));
  await act(async () => {
    await view.result.current.write.mutateAsync(profileId);
  });
  await waitFor(() => expect(view.result.current.review.data).toEqual(withIntro));
  view.unmount();

  const returned = mount().result.current.review;
  expect(returned.data).toEqual(withIntro);
  expect(returned.fetchStatus).toBe("idle");
  expect(requests.map(({ method }) => method)).toEqual(["GET", "POST"]);
});

test("a 401 clears cached year-review data", async () => {
  const key = ["year-review", selfProfile.id];
  queryClient.setQueryData(key, { reportCount: 3 });
  fakeNetwork({ [`GET /profiles/${selfProfile.id}/year-review`]: refuseAfterTokenChange });
  const refresh = queryClient.fetchQuery({ ...yearReviewQuery(selfProfile.id), staleTime: 0 });
  await expect(refresh).rejects.toMatchObject({ status: 401 });
  expect(queryClient.getQueryState(key)?.status).toBe("error");
  expect(queryClient.getQueryData(key)).toBeUndefined();
});

test.each([
  { target: "report", mounted: true, lost: false },
  { target: "report", mounted: false, lost: false },
  { target: "profile", mounted: false, lost: false },
  { target: "report", mounted: true, lost: true },
])(
  "discard the affected intro for $target with review mounted=$mounted and response lost=$lost",
  async ({ target, mounted, lost }) => {
    const profileId = memberProfile.id;
    const otherId = selfProfile.id;
    const reportId = "00000000-0000-4000-8000-000000000031";
    const key = yearReviewQuery(profileId).queryKey;
    const otherKey = yearReviewQuery(otherId).queryKey;
    const episodesKey = episodesQuery(profileId).queryKey;
    const otherEpisodesKey = episodesQuery(otherId).queryKey;
    const detailKey = ["episodes", "affected"];
    const otherDetailKey = ["episodes", "other"];
    const oldReview: YearReview = {
      from: "2025-11-01",
      to: "2026-08-01",
      reportCount: 3,
      labCount: 1,
      score: { from: null, to: null },
      moved: [],
      stillAtRisk: [],
      measuredOnce: [],
      intro: null,
    };
    const currentReview = { ...oldReview, reportCount: 2 };
    const lateReview = { ...oldReview, intro: ["This review covers three reports."] };
    const otherReview = { ...oldReview, reportCount: 4 };
    const otherIntro = { ...otherReview, intro: ["This review covers four reports."] };
    const list = { episodes: [], proposal: null };
    const detail = { profileId, summary: ["The deleted report appears here."] };
    const otherDetail = { profileId: otherId, summary: ["Another profile's episode."] };
    let finishIntro!: () => void;
    const late = new Promise<void>((resolve) => {
      finishIntro = resolve;
    });
    let deleted = false;
    const deletePath = target === "report" ? `/reports/${reportId}` : `/profiles/${profileId}`;
    const introPath = `/profiles/${profileId}/year-review/intro`;
    const otherIntroPath = `/profiles/${otherId}/year-review/intro`;
    const requests = familyNetwork({
      "GET /profiles": () =>
        deleted && target === "profile" ? [selfProfile] : [selfProfile, memberProfile],
      [`GET /profiles/${otherId}/episodes`]: () => list,
      [`GET /profiles/${profileId}/episodes`]: () => list,
      [`GET /profiles/${profileId}/year-review`]: () =>
        new Response(JSON.stringify(deleted ? currentReview : oldReview), { status: 200 }),
      [`GET /profiles/${otherId}/year-review`]: () => otherReview,
      [`GET /reports/${reportId}`]: () => ({
        id: reportId,
        profileId,
        status: "failed",
        createdAt: "2026-08-04T12:00:00Z",
        collectedAt: null,
        header: { title: "Sample panel", titleEdited: false },
        labs: [],
        links: [],
        files: { otherDocuments: [], duplicates: [], identityRemoved: false },
      }),
      [`POST ${introPath}`]: () =>
        late.then(() => new Response(JSON.stringify(lateReview), { status: 200 })),
      [`POST ${otherIntroPath}`]: () => late.then(() => otherIntro),
      [`DELETE ${deletePath}`]: () => {
        deleted = true;
        if (lost) throw new TypeError("Connection lost");
        return new Response(null, { status: 204 });
      },
    });
    await renderApp(target === "report" ? `/reports/${reportId}` : "/profiles");
    queryClient.setQueryData(key, oldReview);
    queryClient.setQueryData(otherKey, otherReview);
    queryClient.setQueryData(episodesKey, list);
    queryClient.setQueryData(otherEpisodesKey, list);
    queryClient.setQueryData(detailKey, detail);
    queryClient.setQueryData(otherDetailKey, otherDetail);
    const { result } = renderHook(
      () => ({
        review: useYearReview(mounted ? profileId : undefined),
        affectedIntro: useWriteYearReviewIntro(),
        unaffectedIntro: useWriteYearReviewIntro(),
      }),
      {
        wrapper: ({ children }) =>
          createElement(QueryClientProvider, { client: queryClient }, children),
      },
    );
    let pending: Promise<unknown> | undefined;
    act(() => {
      pending = Promise.all([
        result.current.affectedIntro.mutateAsync(profileId),
        result.current.unaffectedIntro.mutateAsync(otherId),
      ]);
    });

    try {
      await waitFor(() => {
        const intros = requests.filter(({ method }) => method === "POST").map(({ path }) => path);
        expect(intros.sort()).toEqual([introPath, otherIntroPath].sort());
      });
      const text = messages.en;
      if (target === "report") {
        await userEvent.click(await screen.findByRole("button", { name: text.shell.moreActions }));
        await userEvent.click(await screen.findByRole("menuitem", { name: text.report.delete }));
        await userEvent.click(
          await screen.findByRole("button", { name: text.report.deleteDialog.confirm }),
        );
      } else {
        const name = text.profiles.card.remove(memberProfile.name);
        await userEvent.click(await screen.findByRole("button", { name }));
        await userEvent.click(
          await screen.findByRole("button", { name: text.profiles.remove.confirm }),
        );
      }
      await waitFor(() => {
        expect(deleted).toBe(true);
        expect(queryClient.getQueryData(detailKey)).toBeUndefined();
        expect(queryClient.getQueryData(key)).toEqual(mounted ? currentReview : undefined);
      });
      expect(queryClient.getQueryData(episodesKey)).toBeUndefined();
      expect(queryClient.getQueryData(otherEpisodesKey)).toEqual(list);
      expect(queryClient.getQueryData(otherDetailKey)).toEqual(otherDetail);
      expect(queryClient.getQueryData(otherKey)).toEqual(otherReview);
    } finally {
      await act(async () => {
        finishIntro();
        await pending;
      });
    }

    expect(queryClient.getQueryData(key)).toEqual(mounted ? currentReview : undefined);
    expect(queryClient.getQueryData(otherKey)).toEqual(otherIntro);
    expect(requests.filter(({ method }) => method === "DELETE")).toHaveLength(1);
  },
  15_000,
);
