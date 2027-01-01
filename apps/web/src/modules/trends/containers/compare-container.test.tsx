/** @vitest-environment jsdom */
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test, vi } from "vitest";
import { queryClient } from "@/config/query-client";
import { messages } from "@/test/messages";
import { familyNetwork, problem, renderApp, resetApp, selfProfile } from "@/test/render-app";

vi.setConfig({ testTimeout: 15_000 });

const report = (id: string, collectedAt: string) => ({
  id,
  title: null,
  fileName: `${id}.pdf`,
  collectedAt,
  createdAt: `${collectedAt}T08:00:00Z`,
});

const row = (name: string, statusA: string, statusB: string, verdictChange: string) => ({
  markerKey: name.toLowerCase(),
  name,
  unit: "mg/dL",
  precision: 0,
  valueA: 100,
  valueB: 120,
  statusA,
  statusB,
  change: { absolute: 20, percent: 20 },
  verdictChange,
});

afterEach(resetApp);

test.each(["en", "hi"] as const)(
  "Compare warns in %s instead of claiming no status changed on unchecked reports",
  async (locale) => {
    const a = report("a", "2024-03-09");
    const b = report("b", "2025-03-29");
    const rows = [row("Creatinine", "optimal", "optimal", "same")];
    familyNetwork({
      "GET /compare": () => ({
        reports: [b, a],
        a,
        b,
        unchecked: true,
        summary: { improved: 0, worsened: 0, same: 1, new: 0, gone: 0 },
        groups: [{ key: "kidney", label: "Kidney", rows }],
      }),
    });
    await renderApp("/compare", { locale });
    const t = messages[locale].trends;
    await screen.findByTestId("compare-show");
    expect(screen.queryByText(t.compare.noChange)).toBeNull();
    expect(screen.getByText(t.watch.unchecked)).toBeTruthy();
  },
);

test("compare starts with the changed rows only, and Show all adds the unchanged rows", async () => {
  const a = report("a", "2024-03-09");
  const b = report("b", "2025-03-29");
  familyNetwork({
    "GET /compare": () => ({
      reports: [b, a],
      a,
      b,
      summary: { improved: 0, worsened: 1, same: 2, new: 0, gone: 0 },
      groups: [
        {
          key: "lipids",
          label: "Cholesterol and lipids",
          rows: [
            row("Triglycerides", "optimal", "risk", "worsened"),
            row("Cholesterol", "optimal", "optimal", "same"),
          ],
        },
        { key: "kidney", label: "Kidney", rows: [row("Creatinine", "optimal", "optimal", "same")] },
      ],
    }),
  });
  await renderApp("/compare");

  expect(await screen.findByRole("link", { name: "Triglycerides" })).toBeTruthy();
  expect(screen.queryByRole("link", { name: "Cholesterol" })).toBeNull();
  expect(screen.queryByText("Kidney")).toBeNull();

  await userEvent.click(screen.getByRole("button", { name: messages.en.common.showAll(3) }));

  expect(screen.getByRole("link", { name: "Cholesterol" })).toBeTruthy();
  expect(screen.getByText("Kidney")).toBeTruthy();
  expect(screen.getByRole("button", { name: messages.en.trends.compare.changedOnly })).toBeTruthy();
});

test("a failed profile request offers a retry on /compare", async () => {
  familyNetwork({ "GET /profiles": () => new Response(null, { status: 500 }) });
  await renderApp("/compare");
  expect(await screen.findByText(messages.en.profiles.page.loadError)).toBeTruthy();
  expect(screen.getByRole("button", { name: messages.en.common.retry })).toBeTruthy();
});

function kidneyComparison() {
  const a = report("a", "2024-03-09");
  const b = report("b", "2025-03-29");
  const rows = [row("Creatinine", "optimal", "risk", "worsened")];
  return {
    reports: [b, a],
    a,
    b,
    summary: { improved: 0, worsened: 1, same: 0, new: 0, gone: 0 },
    groups: [{ key: "kidney", label: "Kidney", rows }],
  };
}

const comparisonCaveat =
  "MediWise could not check one of these results against a range, so this change may not be real. Ask your doctor to check both results.";

describe.each([
  {
    locale: "en",
    unchecked: "We could not check 1 change",
    uncheckedTwo: "We could not check 2 changes",
  },
  {
    locale: "hi",
    unchecked: "1 में बदलाव की जाँच नहीं हो सकी",
    uncheckedTwo: "2 में बदलाव की जाँच नहीं हो सकी",
  },
] as const)("Compare in $locale", ({ locale, unchecked, uncheckedTwo }) => {
  test.each(["flagged same", "unflagged same", "flagged worsened", "mixed"] as const)(
    "shows the correct verdict and summary for %s",
    async (kind) => {
      const data = kidneyComparison();
      const flaggedSame = {
        ...row("Haemoglobin", "unknown", "optimal", "same"),
        comparisonUnchecked: true,
      };
      const flaggedWorsened = {
        ...row("Creatinine", "unknown", "risk", "worsened"),
        comparisonUnchecked: true,
      };
      const checkedSame = row("Albumin", "optimal", "optimal", "same");
      const groups = [
        {
          key: "kidney",
          label: "Kidney",
          rows: {
            "flagged same": [flaggedSame],
            "unflagged same": [checkedSame],
            "flagged worsened": [flaggedWorsened],
            mixed: [flaggedWorsened, flaggedSame, checkedSame],
          }[kind],
        },
        ...(kind === "mixed"
          ? [
              {
                key: "blood_count",
                label: "Blood count",
                rows: [{ ...flaggedSame, markerKey: "esr", name: "ESR" }],
              },
            ]
          : []),
      ];
      const worsened = kind === "flagged worsened" || kind === "mixed" ? 1 : 0;
      const same = kind === "mixed" ? 3 : 1 - worsened;
      familyNetwork({
        "GET /compare": () => ({ ...data, groups, summary: { ...data.summary, same, worsened } }),
      });
      await renderApp("/compare", { locale });

      const t = messages[locale].trends;
      const parts = [
        t.summary.improved(0),
        t.summary.worsened(worsened),
        t.summary.same(kind === "flagged same" ? 0 : kind === "mixed" ? 1 : same),
        t.summary.new(0),
      ];
      if (kind === "flagged same") parts.push(unchecked);
      if (kind === "mixed") parts.push(uncheckedTwo);
      const summary = await screen.findByTestId("compare-summary");
      expect.soft(summary.textContent).toBe(parts.join(", "));
      expect(screen.queryByRole("link", { name: flaggedSame.name })).toBeNull();
      expect(screen.queryByRole("link", { name: checkedSame.name })).toBeNull();
      expect(screen.queryByRole("link", { name: "ESR" })).toBeNull();
      if (worsened) {
        const link = screen.getByRole("link", { name: flaggedWorsened.name });
        const verdicts = within(link.closest("tr")!).getAllByText(t.verdict.worsened);
        expect(verdicts).toHaveLength(2);
        expect(verdicts.every((verdict) => verdict.classList.contains("text-risk"))).toBe(true);
      }

      await userEvent.click(screen.getByTestId("compare-show"));
      expect.soft(summary.textContent).toBe(parts.join(", "));
      if (kind === "flagged same" || kind === "mixed") {
        const link = screen.getByRole("link", { name: flaggedSame.name });
        expect(within(link.closest("tr")!).queryByText(t.verdict.same)).toBeNull();
      }
      if (kind === "unflagged same" || kind === "mixed") {
        const link = screen.getByRole("link", { name: checkedSame.name });
        expect(within(link.closest("tr")!).getAllByText(t.verdict.same)).toHaveLength(2);
      }
    },
  );
});

test.each(["checked", "unchecked", "fallback"])(
  "a %s comparison preserves the readings, verdict and summary across layouts",
  async (kind) => {
    const data = kidneyComparison();
    const compared = {
      ...row("Creatinine", "unknown", "risk", "worsened"),
      ...(kind !== "checked" && { comparisonUnchecked: true }),
      ...(kind === "fallback" && { valueA: null, change: null }),
    };
    familyNetwork({
      "GET /compare": () => ({
        ...data,
        groups: [{ key: "kidney", label: "Kidney", rows: [compared] }],
      }),
    });
    await renderApp("/compare");

    const link = await screen.findByRole("link", { name: "Creatinine" });
    const rendered = within(link.closest("tr")!);
    expect(rendered.getAllByText("Worsened")).toHaveLength(2);
    expect(rendered.getByText("Unknown")).toBeTruthy();
    expect(rendered.getByText("Risk")).toBeTruthy();
    expect(rendered.getByText(kind === "fallback" ? "No value" : "100")).toBeTruthy();
    expect(rendered.getByText("120")).toBeTruthy();
    expect(screen.getByTestId("compare-summary").textContent).toContain("1 worsened");
    expect(screen.getByTestId("compare-show").textContent).toBe(messages.en.common.showAll(1));
    if (kind === "checked") {
      expect(screen.getByText(/\+20 mg\/dL \(\+20%\)/)).toBeTruthy();
      expect(screen.queryByText(comparisonCaveat)).toBeNull();
    } else {
      expect(await screen.findByText(comparisonCaveat)).toBeTruthy();
      expect(screen.queryByText(/\+20 mg\/dL \(\+20%\)/)).toBeNull();
    }
  },
);

test.each([true, false])(
  "the empty changed-only view uses the unchecked comparison caveat when flagged: %s",
  async (flagged) => {
    const data = kidneyComparison();
    const compared = {
      ...row("Creatinine", "unknown", "optimal", "same"),
      ...(flagged && { comparisonUnchecked: true }),
    };
    familyNetwork({
      "GET /compare": () => ({
        ...data,
        summary: { ...data.summary, worsened: 0, same: 1 },
        groups: [{ key: "kidney", label: "Kidney", rows: [compared] }],
      }),
    });
    await renderApp("/compare");

    const noChange = messages.en.trends.compare.noChange;
    expect(await screen.findByText(flagged ? comparisonCaveat : noChange)).toBeTruthy();
    expect(screen.queryByText(flagged ? noChange : comparisonCaveat)).toBeNull();
    expect(screen.queryByRole("link", { name: "Creatinine" })).toBeNull();

    await userEvent.click(screen.getByTestId("compare-show"));
    expect(await screen.findByRole("link", { name: "Creatinine" })).toBeTruthy();
    if (flagged) expect(await screen.findByText(comparisonCaveat)).toBeTruthy();
  },
);

test("a missing trend keeps old comparison rows hidden when the next comparison fails", async () => {
  let failed = false;
  familyNetwork({
    "GET /compare": () => (failed ? problem(500) : kidneyComparison()),
    "GET /trends/creatinine": () => problem(404),
  });
  const { navigate } = await renderApp("/compare");
  expect(await screen.findByRole("link", { name: "Creatinine" })).toBeTruthy();

  await navigate("/trends/creatinine");
  expect(await screen.findByText(messages.en.trends.detail.emptyTitle)).toBeTruthy();

  failed = true;
  await navigate("/compare");
  expect(await screen.findByText(messages.en.trends.compare.loadError)).toBeTruthy();
  const state = queryClient.getQueryState(["trends", "compare", { profileId: selfProfile.id }]);
  expect(state?.error).toMatchObject({ status: 500 });
  expect(screen.queryAllByRole("row")).toHaveLength(0);
  expect(screen.queryByRole("link", { name: "Creatinine" })).toBeNull();
});

async function loadComparison() {
  const comparison = kidneyComparison();
  let status = 0;
  let requests = 0;
  const reply = () => {
    requests += 1;
    return status ? problem(status) : comparison;
  };
  familyNetwork({ "GET /compare": reply });
  await renderApp("/compare");
  expect(await screen.findByRole("link", { name: "Creatinine" })).toBeTruthy();

  const queryKey = ["trends", "compare", { profileId: selfProfile.id }];
  return async (nextStatus: number) => {
    const previous = requests;
    status = nextStatus;
    await act(async () => {
      await queryClient.refetchQueries({ queryKey, exact: true });
      await new Promise((resolve) => setTimeout(resolve));
    });
    expect(requests).toBeGreaterThan(previous);
    return queryKey;
  };
}

test("the report comparison stays visible when a background refresh fails", async () => {
  const refresh = await loadComparison();
  const queryKey = await refresh(500);

  expect(queryClient.getQueryState(queryKey)?.status).toBe("error");
  expect(screen.queryByText(messages.en.trends.compare.loadError)).toBeNull();
  expect(screen.getByRole("link", { name: "Creatinine" })).toBeTruthy();
});

test("the report comparison shows the not-found state after a 404 refresh", async () => {
  const refresh = await loadComparison();
  await refresh(404);

  expect(await screen.findByText(messages.en.trends.compare.notFoundTitle)).toBeTruthy();
  expect(screen.queryByRole("link", { name: "Creatinine" })).toBeNull();
});

test("the report comparison stays hidden when a 500 follows a 403", async () => {
  const refresh = await loadComparison();
  const queryKey = await refresh(403);

  expect(await screen.findByText(messages.en.trends.compare.loadError)).toBeTruthy();
  expect(screen.queryByRole("link", { name: "Creatinine" })).toBeNull();
  await waitFor(() =>
    expect(queryClient.getQueryState(queryKey)).toMatchObject({
      data: undefined,
      error: { status: 403 },
      fetchStatus: "idle",
    }),
  );

  await refresh(500);
  expect(queryClient.getQueryState(queryKey)?.error).toMatchObject({ status: 500 });
  expect(screen.getByText(messages.en.trends.compare.loadError)).toBeTruthy();
  expect(screen.queryByRole("link", { name: "Creatinine" })).toBeNull();
});

test("Compare keeps the page warning beside the range warning", async () => {
  const a = report("a", "2024-03-09");
  const b = report("b", "2025-03-29");
  familyNetwork({
    "GET /compare": () => ({
      reports: [b, a],
      a,
      b,
      unchecked: true,
      uncheckedCause: "both",
      summary: { improved: 0, worsened: 0, same: 0, new: 0, gone: 0 },
      groups: [],
    }),
  });
  await renderApp("/compare");
  expect(
    await screen.findByText(
      "We could not read every lab range in your reports. We could not check every page of your reports.",
    ),
  ).toBeTruthy();
});
