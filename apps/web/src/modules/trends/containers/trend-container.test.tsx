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

const selfTrend = { ...trend, points: [point("self-report", "2026-09-20", 2.1)] };
const memberTrend = { ...trend, points: [point("member-report", "2026-09-20", 3.7)] };
const memberReviewUrl = `/year-review?profileId=${memberProfile.id}`;
const memberTrendPath = `/trends/tsh?profileId=${memberProfile.id}`;
const selfTrendPath = `/trends/tsh?profileId=${selfProfile.id}`;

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
    "GET /trends/tsh": ({ path }) => (path === memberTrendPath ? memberTrend : selfTrend),
  });

  await renderApp(memberReviewUrl);
  await userEvent.click(await screen.findByRole("link", { name: "TSH" }));

  expect(await screen.findByText(text.values(1, memberProfile.name))).toBeTruthy();
  expect(within(screen.getByTestId("trend-point-member-report")).getByText("3.7")).toBeTruthy();
  expect(requests.map(({ path }) => path)).toContain(memberTrendPath);
  expect(requests.map(({ path }) => path)).not.toContain(selfTrendPath);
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
    "GET /trends/tsh": ({ path }) => (path === memberTrendPath ? memberTrend : selfTrend),
  });

  await renderApp(memberTrendPath);
  expect(await within(screen.getByRole("main")).findByRole("status")).toBeTruthy();
  expect(requests.some(({ path }) => path.startsWith("/trends/tsh?"))).toBe(false);

  resolveProfiles([selfProfile, memberProfile]);
  expect(await screen.findByText(text.values(1, memberProfile.name))).toBeTruthy();
  expect(requests.map(({ path }) => path)).toContain(memberTrendPath);
  expect(requests.map(({ path }) => path)).not.toContain(selfTrendPath);
});

test("a foreign profile in the address falls back to the active profile", async () => {
  const requests = familyNetwork({ "GET /trends/tsh": () => selfTrend });
  await renderApp("/trends/tsh?profileId=00000000-0000-4000-8000-0000000000c3");

  expect(await screen.findByText(text.values(1, selfProfile.name))).toBeTruthy();
  const trendRequests = requests.filter(({ path }) => path.startsWith("/trends/tsh?"));
  expect(trendRequests.map(({ path }) => path)).toEqual([selfTrendPath]);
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
