/** @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { compile } from "tailwindcss";
import { afterEach, expect, test, vi } from "vitest";
import { queryClient } from "@/config/query-client";
import { messages } from "@/test/messages";
import {
  familyNetwork,
  memberProfile,
  problem,
  renderApp,
  resetApp,
  selfProfile,
  switchProfile,
  switcherText,
} from "@/test/render-app";

vi.setConfig({ testTimeout: 15_000 });

const trend = {
  markerKey: "tsh",
  name: "Thyroid stimulating hormone",
  shortName: "TSH",
  latestStatus: "unknown",
  category: "thyroid",
  unit: "µIU/mL",
  precision: 2,
  calibratedRange: null,
  labCount: 1,
  change: null,
  direction: "stable",
  suggestion: null,
  points: [],
};
const text = messages.en.trends.detail;
const missing = () => problem(404);

/** Serves the TSH trend per profile id, so each profile can have or lack the marker. */
function network(self: () => object | Response, member: () => object | Response) {
  return familyNetwork({
    "GET /trends": () => ({ markers: [], watch: [] }),
    "GET /trends/tsh": ({ path }) => (path.includes(memberProfile.id) ? member() : self()),
  });
}

afterEach(() => {
  resetApp();
  vi.restoreAllMocks();
});

test("switching to a profile that has the marker keeps the trend page", async () => {
  network(
    () => trend,
    () => trend,
  );
  await renderApp("/trends/tsh");
  expect(await screen.findByText(text.values(0, selfProfile.name))).toBeTruthy();

  await switchProfile(/Ravi Rao/);

  expect(await screen.findByText(text.values(0, memberProfile.name))).toBeTruthy();
  expect(window.location.pathname).toBe("/trends/tsh");
});

test("switching to a profile without the marker opens the trends list", async () => {
  network(() => trend, missing);
  await renderApp("/trends/tsh");
  expect(await screen.findByRole("heading", { name: trend.name })).toBeTruthy();

  await switchProfile(/Ravi Rao/);

  await waitFor(() => expect(window.location.pathname).toBe("/trends"));
  expect(screen.queryByText(text.emptyTitle)).toBeNull();
});

test("a direct visit to a trend with no values shows the empty state and stays", async () => {
  network(missing, () => trend);
  await renderApp("/trends/tsh");

  expect(await screen.findByText(text.emptyTitle)).toBeTruthy();
  expect(screen.getByRole("heading", { level: 1, name: text.emptyTitle })).toBeTruthy();
  expect(window.location.pathname).toBe("/trends/tsh");
});

test("after a direct visit with no values, switching away and back to the empty profile opens the trends list", async () => {
  network(missing, () => trend);
  await renderApp("/trends/tsh");
  expect(await screen.findByText(text.emptyTitle)).toBeTruthy();

  await switchProfile(/Ravi Rao/);
  expect(await screen.findByText(text.values(0, memberProfile.name))).toBeTruthy();
  await switchProfile(/Asha Rao/);

  await waitFor(() => expect(window.location.pathname).toBe("/trends"));
});

/** Builds one stored TSH value on `date`. */
function point(reportId: string, date: string, value: number) {
  return {
    reportId,
    labName: "Made-up Labs",
    labChange: false,
    labRange: { low: 0.4, high: 4.5 },
    calibratedRange: { low: 0.5, high: 2.5 },
    collectedAt: date,
    createdAt: `${date}T08:00:00Z`,
    value,
    status: value > 2.5 ? "watch" : "optimal",
    sameDay: [],
    linked: false,
    episode: null,
  };
}

test("same-day trend rows show their own dates in either order", async () => {
  const dated = { ...point("dated", "2026-06-01", 2.1), createdAt: "2026-05-31T20:00:00Z" };
  const undated = {
    ...point("undated", "2026-06-01", 2.2),
    collectedAt: null,
    createdAt: "2026-06-01T23:00:00Z",
  };
  network(
    () => ({ ...trend, points: [{ ...undated, sameDay: [dated] }] }),
    () => ({ ...trend, points: [{ ...dated, sameDay: [undated] }] }),
  );
  const { navigate } = await renderApp("/trends/tsh");

  async function expectRows(first: string, second: string) {
    const primary = await screen.findByTestId(`trend-point-${first}`);
    const alternative = screen.getByTestId(`trend-point-${second}`);
    expect(primary.nextElementSibling).toBe(alternative);
    const datedRow = screen.getByTestId("trend-point-dated");
    const undatedRow = screen.getByTestId("trend-point-undated");
    expect(within(datedRow).getByRole("link", { name: "1 Jun 2026" })).toBeTruthy();
    expect(within(undatedRow).getByRole("link", { name: "Uploaded on 1 Jun 2026" })).toBeTruthy();
  }

  await expectRows("undated", "dated");
  await switchProfile(/Ravi Rao/);
  await waitFor(() => expectRows("dated", "undated"));
  await navigate("/trends");
});

test("a same-day reading from the older API uses the main point's date", async () => {
  const primary = point("main-report", "2026-06-01", 2.1);
  const alternative = {
    reportId: "other-report",
    labName: "Made-up Labs",
    value: 2.2,
    status: "optimal",
  };
  network(() => ({ ...trend, points: [{ ...primary, sameDay: [alternative] }] }), missing);
  const { navigate } = await renderApp("/trends/tsh");

  const row = await screen.findByTestId("trend-point-other-report");
  expect(within(row).getByRole("link", { name: "1 Jun 2026" })).toBeTruthy();
  await navigate("/trends");
});

const selfTrend = { ...trend, points: [point("self-report", "2026-09-20", 2.1)] };
const memberTrend = { ...trend, points: [point("member-report", "2026-09-20", 3.7)] };
const memberReviewUrl = `/year-review?profileId=${memberProfile.id}`;
const memberTrendPath = `/trends/tsh?profileId=${memberProfile.id}`;
const selfTrendRequest = `/trends/tsh?profileId=${selfProfile.id}&textConflicts=1`;
const memberTrendRequest = `${memberTrendPath}&textConflicts=1`;

test("a marker opens the reviewed profile's trend and can return to that review", async () => {
  const requests = familyNetwork({
    [`GET /profiles/${memberProfile.id}/year-review`]: () => ({
      from: "2026-02-03",
      to: "2026-09-20",
      reportCount: 2,
      labCount: 1,
      score: { from: null, to: null },
      intro: ["This review covers 2 reports."],
      moved: [],
      stillAtRisk: [],
      measuredOnce: [
        {
          markerKey: "tsh",
          name: "TSH",
          unit: "µIU/mL",
          precision: 2,
          value: 3.7,
          status: "watch",
          date: "2026-09-20",
        },
      ],
    }),
    "GET /trends/tsh": ({ path }) => (path === memberTrendRequest ? memberTrend : selfTrend),
  });

  await renderApp(memberReviewUrl);
  await userEvent.click(await screen.findByRole("link", { name: "TSH" }));

  expect(await screen.findByText(text.values(1, memberProfile.name))).toBeTruthy();
  expect(within(screen.getByTestId("trend-point-member-report")).getByText("3.7")).toBeTruthy();
  expect(requests.map(({ path }) => path)).toContain(memberTrendRequest);
  expect(requests.map(({ path }) => path)).not.toContain(selfTrendRequest);
  expect(switcherText()).toContain(selfProfile.name);

  const back = within(screen.getByRole("main")).getByRole("link", {
    name: messages.en.yearReview.title,
  });
  expect(back.getAttribute("href")).toBe(memberReviewUrl);
  await userEvent.click(back);
  expect(await screen.findByText(/^Ravi Rao · /)).toBeTruthy();
});

test("a trend waits for the owned profiles before requesting readings", async () => {
  let resolveProfiles!: (profiles: (typeof selfProfile)[]) => void;
  const profiles = new Promise<(typeof selfProfile)[]>((resolve) => {
    resolveProfiles = resolve;
  });
  const requests = familyNetwork({
    "GET /profiles": () => profiles,
    "GET /trends/tsh": ({ path }) => (path === memberTrendRequest ? memberTrend : selfTrend),
  });

  await renderApp(memberTrendPath);
  expect(await within(screen.getByRole("main")).findByRole("status")).toBeTruthy();
  expect(requests.some(({ path }) => path.startsWith("/trends/tsh?"))).toBe(false);

  resolveProfiles([selfProfile, memberProfile]);
  expect(await screen.findByText(text.values(1, memberProfile.name))).toBeTruthy();
  expect(requests.map(({ path }) => path)).toContain(memberTrendRequest);
  expect(requests.map(({ path }) => path)).not.toContain(selfTrendRequest);
});

test("a foreign profile in the address falls back to the active profile", async () => {
  const requests = familyNetwork({ "GET /trends/tsh": () => selfTrend });
  await renderApp("/trends/tsh?profileId=00000000-0000-4000-8000-0000000000c3");

  expect(await screen.findByText(text.values(1, selfProfile.name))).toBeTruthy();
  const trendRequests = requests.filter(({ path }) => path.startsWith("/trends/tsh?"));
  expect(trendRequests.map(({ path }) => path)).toEqual([selfTrendRequest]);
});

test("a reviewed trend without values links back to the same review", async () => {
  network(() => selfTrend, missing);
  await renderApp(memberTrendPath);

  expect(await screen.findByText(text.emptyTitle)).toBeTruthy();
  const back = within(screen.getByRole("main")).getByRole("link", {
    name: messages.en.yearReview.title,
  });
  expect(back.getAttribute("href")).toBe(memberReviewUrl);
});

test("a trend with a change names its direction in visible text and marks only the last point with the tick", async () => {
  const worsening = {
    ...trend,
    calibratedRange: { low: 0.5, high: 2.5 },
    change: { absolute: 1.6, percent: 76.2 },
    direction: "worsening",
    points: [point("r1", "2026-02-03", 2.1), point("r2", "2026-08-04", 3.7)],
  };
  network(
    () => worsening,
    () => worsening,
  );
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(600);
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(240);
  await renderApp("/trends/tsh");

  const word = await screen.findByText(messages.en.trends.direction.worsening);
  const ancestors: HTMLElement[] = [];
  for (let el: HTMLElement | null = word; el; el = el.parentElement) {
    expect(el.className).not.toContain("sr-only");
    ancestors.push(el);
  }
  const tokens = readFileSync("../../packages/design-tokens/build/tokens.css", "utf8");
  const compiler = await compile(`${tokens}\n@tailwind utilities;`);
  const sheet = document.createElement("style");
  sheet.textContent = compiler.build(ancestors.flatMap((el) => [...el.classList]));
  document.head.append(sheet);
  try {
    for (const el of ancestors) {
      const style = getComputedStyle(el);
      expect(el.hidden).toBe(false);
      expect(style.display).not.toBe("none");
      expect(style.visibility).not.toMatch(/hidden|collapse/);
      expect(Number.parseFloat(style.opacity || "1")).toBeGreaterThan(0);
      expect(style.clip).toMatch(/^(auto)?$/);
      expect(style.getPropertyValue("clip-path")).toMatch(/^(none)?$/);
    }
  } finally {
    sheet.remove();
  }

  const chart = screen.getByRole("img", {
    name: /: 2\.1 µIU\/mL \(Optimal\), .*: 3\.7 µIU\/mL \(Watch\) \(Latest\),/,
  });
  await waitFor(() => expect(screen.getAllByTestId("chart-tick")).toHaveLength(1));
  const tick = screen.getByTestId("chart-tick");
  expect(chart.contains(tick)).toBe(true);
  const positions = Array.from(chart.querySelectorAll("circle"), (dot) =>
    Number(dot.getAttribute("cx")),
  );
  expect(positions).toHaveLength(2);
  expect(Math.max(...positions)).toBeGreaterThan(Math.min(...positions));
  const centre = Number(tick.getAttribute("x")) + Number(tick.getAttribute("width")) / 2;
  expect(centre).toBeCloseTo(Math.max(...positions));
});

test("a failed trend request has a page heading", async () => {
  network(() => problem(500), missing);
  await renderApp("/trends/tsh");
  expect(
    await screen.findByRole("heading", { level: 1, name: "We could not load this trend." }),
  ).toBeTruthy();
});

test("a failed profile request offers a retry on /trends/tsh", async () => {
  familyNetwork({ "GET /profiles": () => new Response(null, { status: 500 }) });
  await renderApp("/trends/tsh");
  expect(
    await screen.findByRole("heading", { level: 1, name: messages.en.profiles.page.loadError }),
  ).toBeTruthy();
  expect(screen.getByRole("button", { name: messages.en.common.retry })).toBeTruthy();
});

test("a refused comparison keeps the old trend hidden when the next trend request fails", async () => {
  let failed = false;
  familyNetwork({
    "GET /trends/tsh": () => (failed ? problem(500) : trend),
    "GET /compare": () => problem(403),
  });
  const { navigate } = await renderApp("/trends/tsh");
  expect(await screen.findByRole("heading", { name: trend.name })).toBeTruthy();

  await navigate("/compare");
  expect(await screen.findByText(messages.en.trends.compare.loadError)).toBeTruthy();

  failed = true;
  await navigate("/trends/tsh");
  expect(await screen.findByText(text.loadError)).toBeTruthy();
  const state = queryClient.getQueryState(["trends", selfProfile.id, "tsh"]);
  expect(state?.error).toMatchObject({ status: 500 });
  expect(screen.queryByRole("heading", { name: trend.name })).toBeNull();
});

async function loadTrend() {
  let status = 0;
  let requests = 0;
  const reply = () => {
    requests += 1;
    return status ? problem(status) : trend;
  };
  network(reply, missing);
  await renderApp("/trends/tsh");
  expect(await screen.findByRole("heading", { name: trend.name })).toBeTruthy();

  const queryKey = ["trends", selfProfile.id, "tsh"];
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

test("the trend stays visible when a background refresh fails", async () => {
  const refresh = await loadTrend();
  const queryKey = await refresh(500);

  expect(queryClient.getQueryState(queryKey)?.status).toBe("error");
  expect(screen.queryByText(text.loadError)).toBeNull();
  expect(screen.getByRole("heading", { name: trend.name })).toBeTruthy();
});

test("the trend shows the not-found state after a 404 refresh", async () => {
  const refresh = await loadTrend();
  await refresh(404);

  expect(await screen.findByText(text.emptyTitle)).toBeTruthy();
  expect(screen.queryByRole("heading", { name: trend.name })).toBeNull();
});

test("the trend stays hidden when a 500 follows a 403", async () => {
  const refresh = await loadTrend();
  const queryKey = await refresh(403);

  expect(await screen.findByText(text.loadError)).toBeTruthy();
  expect(screen.queryByRole("heading", { name: trend.name })).toBeNull();
  await waitFor(() =>
    expect(queryClient.getQueryState(queryKey)).toMatchObject({
      data: undefined,
      error: { status: 403 },
      fetchStatus: "idle",
    }),
  );

  await refresh(500);
  expect(queryClient.getQueryState(queryKey)?.error).toMatchObject({ status: 500 });
  expect(screen.getByText(text.loadError)).toBeTruthy();
  expect(screen.queryByRole("heading", { name: trend.name })).toBeNull();
});

test("a change that rounds to zero shows Stable and a neutral change label", async () => {
  network(
    () => ({
      ...trend,
      change: { absolute: 0.002, percent: 0.1 },
      direction: "worsening",
      points: [point("r1", "2026-02-03", 1.344), point("r2", "2026-08-04", 1.346)],
    }),
    missing,
  );
  await renderApp("/trends/tsh");

  const word = await screen.findByText("Stable");
  expect(word.closest("p")?.querySelector("svg")).toBeNull();
  expect(screen.getByText("No change").classList.contains("text-muted-foreground")).toBe(true);
});

test("a stable fall in the detail header has no signs or arrow", async () => {
  network(
    () => ({
      ...trend,
      change: { absolute: -0.25, percent: -12.5 },
      points: [point("r1", "2026-02-03", 2), point("r2", "2026-08-04", 1.75)],
    }),
    missing,
  );
  await renderApp("/trends/tsh");

  const header = (await screen.findByText("Stable")).closest("p");
  expect.soft(header?.textContent).toContain("Changed by 0.25 µIU/mL (12.5%)");
  expect.soft(header?.querySelector("svg")).toBeNull();
});

test("the header shows No change without an arrow at marker precision", async () => {
  network(
    () => ({
      ...trend,
      precision: 1,
      direction: "improving",
      change: { absolute: -0.01, percent: -0.4 },
      points: [point("r1", "2026-02-03", 2.51), point("r2", "2026-08-04", 2.5)],
    }),
    missing,
  );
  await renderApp("/trends/tsh");

  const header = (await screen.findByText("Stable")).closest("p");
  expect.soft(header?.textContent).toContain("No change");
  expect.soft(header?.querySelector("svg")).toBeNull();
});

test.each(["worsening", "stable", "improving"] as const)(
  "an unchecked %s trend keeps its readings and suggestion and shows the caveat",
  async (direction) => {
    const suggestion = "Ask your doctor to repeat this test.";
    network(
      () => ({
        ...trend,
        comparisonUnchecked: true,
        change:
          direction === "stable" ? { absolute: 0, percent: 0 } : { absolute: 1.6, percent: 76.2 },
        direction,
        suggestion,
        points: [point("r1", "2026-02-03", 2.1), point("r2", "2026-08-04", 3.7)],
      }),
      missing,
    );
    await renderApp("/trends/tsh");

    expect(
      await screen.findByText(
        "MediWise could not check one of these results against a range, so this change may not be real. Ask your doctor to check both results.",
      ),
    ).toBeTruthy();
    const mark = screen.queryByText(messages.en.trends.direction.worsening);
    if (direction === "worsening") expect(mark?.classList.contains("text-risk")).toBe(true);
    else expect(mark).toBeNull();
    expect(screen.queryByText(/76\.2%|No change|^Improving$/)).toBeNull();
    expect(screen.getByTestId("trend-detail-suggestion").textContent).toContain(suggestion);
    expect(screen.getByRole("img", { name: /: 2\.1 µIU\/mL .*: 3\.7 µIU\/mL/ })).toBeTruthy();
  },
);

test.each([
  {
    locale: "en",
    claim: "Thyroid stimulating hormone moves toward your optimal range.",
    advice: "Retest it in 8 to 12 weeks. Ask your doctor before you act on this.",
  },
  {
    locale: "hi",
    claim: "Thyroid stimulating hormone आपकी सबसे अच्छी रेंज की ओर बढ़ रहा है।",
    advice: "8 से 12 हफ़्ते में इसका दोबारा टेस्ट करें। इस पर कुछ भी करने से पहले अपने डॉक्टर से पूछें।",
  },
] as const)(
  "an unchecked improving trend keeps the $locale advice without the improvement claim",
  async ({ locale, claim, advice }) => {
    network(
      () => ({
        ...trend,
        comparisonUnchecked: true,
        direction: "improving",
        change: { absolute: -1.6, percent: -30.2 },
        suggestion: `${claim} ${advice}`,
        points: [point("r1", "2026-02-03", 5.3), point("r2", "2026-08-04", 3.7)],
      }),
      missing,
    );
    await renderApp("/trends/tsh", { locale });

    const suggestion = await screen.findByTestId("trend-detail-suggestion");
    expect(suggestion.textContent).toContain(advice);
    expect(suggestion.textContent).not.toContain(claim);
  },
);

test("a first-day conflict keeps worsening and links to the report", async () => {
  const first = {
    ...point("r1", "2026-02-03", 2.1),
    conflict: {
      unit: "µIU/mL",
      readings: [{ reportId: "r1", value: 8, unit: "µIU/mL", status: "risk" }],
    },
  };
  network(
    () => ({
      ...trend,
      change: { absolute: 1.6, percent: 76.2 },
      direction: "worsening",
      latestStatus: "watch",
      calibratedRange: { low: 0.5, high: 2.5 },
      suggestion:
        "Retest Thyroid stimulating hormone in 8 to 12 weeks to see if this change continues. Ask your doctor before you act on this.",
      points: [first, point("r2", "2026-08-04", 3.7)],
    }),
    missing,
  );
  await renderApp("/trends/tsh");

  expect(await screen.findByText(messages.en.trends.direction.worsening)).toBeTruthy();
  expect(screen.getByText(messages.en.trends.earlierConflict)).toBeTruthy();
  expect(screen.getByText("8")).toBeTruthy();
  expect(screen.getByText(messages.en.common.status.risk)).toBeTruthy();
  expect(screen.getByRole("link", { name: /Open the report.*8.*Risk/ }).getAttribute("href")).toBe(
    "/reports/r1",
  );
});

test.each(["en", "hi"] as const)("a latest conflict replaces reassurance in %s", async (locale) => {
  const t = messages[locale];
  const suggestion =
    locale === "en"
      ? "Keep your current habits. Measure Thyroid stimulating hormone again at your next checkup. Ask your doctor before you act on this."
      : "अपनी अभी की आदतें बनाए रखें। अगले चेकअप में Thyroid stimulating hormone का टेस्ट फिर से कराएँ। इस पर कुछ भी करने से पहले अपने डॉक्टर से पूछें।";
  const conflictSuggestion =
    locale === "en"
      ? "Readings from this day do not agree. Ask your doctor which reading to use and when to test again."
      : "इस दिन की रीडिंग अलग हैं। अपने डॉक्टर से पूछें कि कौन सी रीडिंग मानें और दोबारा टेस्ट कब कराएँ।";
  network(
    () => ({
      ...trend,
      latestStatus: "optimal",
      calibratedRange: { low: 0.5, high: 2.5 },
      change: { absolute: 0, percent: 0 },
      suggestion,
      conflictSuggestion,
      conflicting: true,
      points: [
        point("r1", "2026-02-03", 2.1),
        {
          ...point("r2", "2026-08-04", 2.1),
          conflict: {
            unit: "µIU/mL",
            readings: [{ reportId: "r2", value: 8, unit: "µIU/mL", status: "risk" }],
          },
        },
      ],
    }),
    missing,
  );
  await renderApp("/trends/tsh", { locale });

  expect((await screen.findByTestId("trend-detail-suggestion")).textContent).toContain(
    conflictSuggestion,
  );
  expect(screen.queryByText(suggestion)).toBeNull();
  expect(screen.queryByText(t.trends.direction.stable)).toBeNull();
  expect(screen.queryByText(t.markers.noChange)).toBeNull();
});

test("the detail keeps its original suggestion when the API omits conflict fields", async () => {
  const suggestion =
    "Keep your current habits. Measure Thyroid stimulating hormone again at your next checkup. Ask your doctor before you act on this.";
  network(
    () => ({
      ...trend,
      latestStatus: "optimal",
      calibratedRange: { low: 0.5, high: 2.5 },
      suggestion,
      change: { absolute: 0, percent: 0 },
      points: [point("r1", "2026-02-03", 2.1), point("r2", "2026-08-04", 2.1)],
    }),
    missing,
  );
  await renderApp("/trends/tsh");

  expect(await screen.findByText(suggestion)).toBeTruthy();
  expect(screen.getByText(messages.en.trends.direction.stable)).toBeTruthy();
  expect(screen.queryByText(messages.en.trends.conflict)).toBeNull();
});

test("the selected study lab drives the table and chart lab change", async () => {
  familyNetwork({
    "GET /trends": () => ({ markers: [], attention: [] }),
    "GET /trends/heart_rate": () => ({
      ...trend,
      name: "Heart rate",
      category: "studies",
      unit: "bpm",
      labCount: 1,
      displayLabCount: 2,
      points: [
        {
          ...point("r1", "2026-02-03", 72),
          labName: "Study Lab A",
          labRange: null,
          calibratedRange: null,
          displayLab: { name: "Study Lab B", change: false },
          conflict: {
            unit: "bpm",
            primary: {
              reportId: "r1",
              value: 150,
              unit: "bpm",
              status: "risk",
              labName: "Study Lab B",
            },
            readings: [
              { reportId: "r1", value: 72, unit: "bpm", status: "optimal", labName: "Study Lab A" },
            ],
          },
        },
        {
          ...point("r2", "2026-08-04", 72),
          labName: "Study Lab A",
          labRange: null,
          calibratedRange: null,
          displayLab: { name: "Study Lab A", change: true },
        },
      ],
    }),
  });
  await renderApp("/trends/heart_rate");

  const row = within(await screen.findByTestId("trend-point-r1"));
  expect(row.getAllByText("Study Lab B")).toHaveLength(2);
  expect(row.queryByText("Study Lab A")).toBeNull();
  expect(row.getByText(messages.en.common.status.risk)).toBeTruthy();
  expect(screen.getByTestId("value-chart").getAttribute("aria-label")).toContain(
    messages.en.common.chart.labChangedShort,
  );
  expect(screen.getByText(text.labNote(2))).toBeTruthy();
});

test.each([false, true])(
  "the detail shows the lab caution with the risk reading first: %s",
  async (riskFirst) => {
    const optimal = { reportId: "r1", value: 72, status: "optimal", labName: "Lab A" };
    const risk = { reportId: "r1", value: 150, status: "risk", labName: "Lab B" };
    familyNetwork({
      "GET /trends/heart_rate": () => ({
        ...trend,
        markerKey: "heart_rate",
        name: "Heart rate",
        category: "studies",
        unit: "bpm",
        labCount: riskFirst ? 1 : 2,
        mixedLabEvidence: true,
        ...(!riskFirst && { displayLabCount: 1 }),
        points: [
          {
            ...point("r1", "2026-02-03", 72),
            ...(riskFirst ? risk : optimal),
            labRange: null,
            calibratedRange: null,
            ...(!riskFirst && { displayLab: { name: "Lab B", change: false } }),
            conflict: {
              unit: "bpm",
              readings: [{ ...optimal, unit: "bpm" }],
              ...(!riskFirst && { primary: { ...risk, unit: "bpm" } }),
            },
          },
          {
            ...point("r2", "2026-08-04", 105),
            labName: "Lab B",
            labRange: null,
            calibratedRange: null,
            labChange: !riskFirst,
            ...(!riskFirst && { displayLab: { name: "Lab B", change: false } }),
          },
        ],
      }),
    });
    await renderApp("/trends/heart_rate");

    for (const reportId of ["r1", "r2"]) {
      const row = within(await screen.findByTestId(`trend-point-${reportId}`));
      expect(row.getAllByText("Lab B")).toHaveLength(2);
    }
    const evidence = screen.getByRole("link", { name: /Open the report.*72.*Optimal.*Lab A/ });
    expect(evidence.getAttribute("href")).toBe("/reports/r1");
    const label = screen.getByTestId("value-chart").getAttribute("aria-label");
    expect(label).toContain("150 bpm");
    expect(label).not.toContain(messages.en.common.chart.labChangedShort);
    expect(screen.getByText(text.labRangeCaution)).toBeTruthy();
    expect(screen.queryByText(text.labNote(2))).toBeNull();
  },
);

test.each([
  { locale: "en", mixed: false },
  { locale: "hi", mixed: false },
  { locale: "en", mixed: true },
  { locale: "hi", mixed: true },
] as const)(
  "trend detail shows dated evidence in $locale with mixed=$mixed",
  async ({ locale, mixed }) => {
    const date = "2025-03-29";
    const points = mixed ? [point("numeric", date, 2)] : [];
    const negative = {
      reportId: "negative",
      valueText: "Negative",
      status: "optimal",
      labName: "Lab A",
    };
    const positive = {
      reportId: "positive",
      valueText: "Positive",
      status: "risk",
      labName: "Lab B",
    };
    const day = {
      date,
      readings: mixed
        ? [
            {
              reportId: "numeric",
              value: 2,
              status: "optimal",
              labName: "Made-up Labs",
              unit: trend.unit,
            },
          ]
        : [],
      textReadings: mixed ? [positive] : [negative, positive],
    };
    familyNetwork({
      "GET /trends/tsh": ({ path }) => {
        expect(path).toContain("textConflicts=1");
        return { ...trend, points, conflicting: true, textConflicts: [day] };
      },
    });

    await renderApp("/trends/tsh", { locale });
    const t = messages[locale];
    expect(await screen.findByText(t.trends.detail.values(2, selfProfile.name))).toBeTruthy();
    const result = screen.getByRole("link", { name: /Positive/ });
    expect(result.getAttribute("href")).toBe("/reports/positive");
    expect(within(result).getByText(t.common.status.risk)).toBeTruthy();
    expect(within(result).getByText("Lab B")).toBeTruthy();
    expect(screen.queryAllByTestId("value-chart")).toHaveLength(mixed ? 1 : 0);
    expect(screen.queryAllByRole("table")).toHaveLength(mixed ? 1 : 0);
  },
);

test("an older mixed conflict shows each alternative once and keeps the numeric history", async () => {
  const date = "2025-03-29";
  const alternative = {
    reportId: "other",
    value: 8,
    unit: trend.unit,
    labName: "Lab B",
    status: "risk",
  };
  const points = [
    {
      ...point("first", date, 2),
      conflict: { unit: trend.unit, readings: [alternative] },
    },
    point("second", "2025-06-29", 2.2),
    point("third", "2025-09-29", 2.5),
  ];
  network(
    () => ({
      ...trend,
      points,
      textConflicts: [
        {
          date,
          readings: [alternative],
          textReadings: [
            { reportId: "text", valueText: "Negative", labName: "Lab C", status: "optimal" },
          ],
        },
      ],
    }),
    missing,
  );

  await renderApp("/trends/tsh");
  expect(await screen.findByText(text.values(5, selfProfile.name))).toBeTruthy();
  expect(screen.getByText(messages.en.trends.earlierConflict)).toBeTruthy();
  expect(screen.getByRole("link", { name: /8.*Lab B/ }).getAttribute("href")).toBe(
    "/reports/other",
  );
  expect(screen.getByTestId("trend-point-first")).toBeTruthy();
  expect(screen.getByTestId("trend-point-third")).toBeTruthy();
});

test.each([false, true])(
  "a merged day preserves its report and warning, later numeric conflict %s",
  async (laterNumeric) => {
    const date = "2026-01-01";
    const primary = { ...point("primary", date, 12), collectedAt: null, status: "optimal" };
    const alternative = {
      reportId: "numeric",
      value: 5,
      unit: trend.unit,
      status: "watch",
      labName: "Lab B",
    };
    const mixed = {
      ...primary,
      conflict: { unit: trend.unit, readings: [alternative] },
    };
    const later = {
      ...point("later", "2026-01-02", 2),
      conflict: { unit: trend.unit, readings: [{ ...alternative, reportId: "later-alt" }] },
    };
    network(
      () => ({
        ...trend,
        name: "Anti-HBs",
        points: laterNumeric ? [mixed, later] : [mixed],
        conflicting: true,
        textConflicts: [
          {
            date,
            readings: [
              alternative,
              { ...alternative, reportId: "other", value: 12, status: "optimal" },
            ],
            textReadings: [
              { reportId: "text", valueText: "<10", status: "watch", labName: "Lab C" },
            ],
          },
        ],
      }),
      missing,
    );

    await renderApp("/trends/tsh");
    const earlier = await screen.findByRole("link", { name: /Open the report.*<10/ });
    const dateLink = screen.getByRole("link", { name: /Open the report.*Uploaded on 1 Jan 2026/ });
    expect(dateLink.getAttribute("href")).toBe("/reports/primary");
    expect(
      within(earlier.parentElement!)
        .getByRole("link", { name: /5.*Lab B/ })
        .getAttribute("href"),
    ).toBe("/reports/numeric");
    if (laterNumeric) {
      const laterValue = screen.getByRole("link", {
        name: /Uploaded on 2 Jan 2026|Open the report.*2 Jan 2026/,
      });
      expect(
        earlier.compareDocumentPosition(laterValue) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(screen.getByText(messages.en.trends.earlierConflict)).toBeTruthy();
    } else {
      expect(screen.getByText(messages.en.trends.conflict)).toBeTruthy();
    }
  },
);
