/** @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { compile } from "tailwindcss";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { formatPlainDate } from "@/common/utils/date";
import { queryClient } from "@/config/query-client";
import { messages } from "@/test/messages";
import {
  fakeNetwork,
  familyNetwork,
  memberProfile,
  me,
  never,
  problem,
  refuseAfterTokenChange,
  renderApp,
  resetApp,
  selfProfile,
  type SentRequest,
  switchProfile,
} from "@/test/render-app";

/** Each test renders the whole app, and the first one loads its route, which can pass 5 s on a loaded 8 GB Mac. */
vi.setConfig({ testTimeout: 15_000 });

const reportId = "00000000-0000-4000-8000-0000000000c1";
const dashboard = {
  latest: {
    id: reportId,
    labName: "Made-up Labs B",
    title: "Blood panel",
    collectedAt: "2026-08-04",
    date: "2026-08-04",
    score: null,
    tier: null,
    coverage: null,
    mappedCount: 2,
    counts: { optimal: 0, watch: 2, risk: 0 },
    deltaSincePrevious: null,
  },
  newSince: [],
  moveFirst: [
    {
      reportId,
      markerKey: "ldl_cholesterol",
      name: "LDL cholesterol",
      description: null,
      value: 128,
      unit: "mg/dL",
      status: "watch",
    },
  ],
  attention: [
    {
      kind: "alert",
      group: "risk",
      markerKey: null,
      name: 'Your ultrasound report says: "Grade II fatty liver."',
      title: 'Your ultrasound report says: "Grade II fatty liver."',
      reportId,
      date: "2026-08-04",
    },
    {
      kind: "marker",
      group: "risk",
      markerKey: "vitamin_b12",
      name: "Vitamin B12",
      reportId: "00000000-0000-4000-8000-0000000000c0",
      date: "2026-03-12",
      value: 186,
      unit: "pg/mL",
      status: "risk",
      direction: "stable",
      precision: 0,
      previous: null,
    },
    {
      kind: "marker",
      group: "worsening",
      markerKey: "tsh",
      name: "Thyroid stimulating hormone",
      reportId,
      date: "2026-08-04",
      value: 5.8,
      unit: "µIU/mL",
      status: "watch",
      direction: "worsening",
      precision: 2,
      previous: {
        reportId: "00000000-0000-4000-8000-0000000000c0",
        date: "2026-03-12",
        value: 4.6,
      },
    },
  ],
  suggestions: [],
  patterns: [],
  retests: [{ markerKey: "hba1c", name: "HbA1c", dueOn: "2027-08-03", measuredOn: "2025-08-04" }],
  newestFinding: { reportId, title: "HbA1c is in the watch range" },
  recent: [],
  processingCount: 0,
};
const meOn = {
  ...me,
  questionsLeft: 12,
  assistant: { enabled: true, outOfQuestions: null, reviewRequired: false, consented: false },
};

function network(assistantMe: object, home: object = dashboard) {
  return fakeNetwork({
    "GET /me": () => assistantMe,
    "GET /profiles": () => [selfProfile],
    "GET /dashboard": () => home,
    "GET /dashboard/family": () => [],
    [`GET /profiles/${selfProfile.id}/questions`]: () => [],
  });
}

beforeEach(() => {
  vi.stubGlobal("requestIdleCallback", () => 1);
  vi.stubGlobal("cancelIdleCallback", vi.fn());
});

afterEach(() => {
  resetApp();
  vi.useRealTimers();
});

const dateOptions = { day: "numeric", month: "short", year: "numeric" } as const;

/** Makes `window.matchMedia` answer as a window at the Tailwind `lg` width or wider. */
function largeScreen() {
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query: string) =>
      ({
        matches: query.includes("64rem"),
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }) as unknown as MediaQueryList,
  );
}

function watchMarker(index: number) {
  return {
    kind: "marker",
    group: "watch",
    markerKey: `watch_${index}`,
    name: `Watch marker ${index}`,
    reportId,
    date: "2026-08-04",
    value: 10 + index,
    unit: "mg/dL",
    status: "watch",
    direction: "stable",
    precision: 0,
    previous: null,
  };
}

afterEach(() => vi.restoreAllMocks());

function dashboardCount(requests: SentRequest[]) {
  return requests.filter(({ path }) => path.split("?")[0] === "/dashboard").length;
}

async function returnToHomeTab() {
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 30_001);
  await showTab();
}

async function focusHome() {
  await showTab();
  await waitFor(() => expect(queryClient.isFetching({ queryKey: ["dashboard"] })).toBe(0));
}

async function showTab() {
  await act(async () => {
    window.dispatchEvent(new Event("visibilitychange"));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

test("Home refetches on focus only after 30 seconds", async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const requests = network(me);
  await renderApp("/");
  await screen.findByTestId("latest-report-link");

  clock.mockReturnValue(now + 29_999);
  await focusHome();
  const insideWindow = dashboardCount(requests);

  clock.mockReturnValue(now + 30_001);
  await focusHome();
  expect([insideWindow, dashboardCount(requests)]).toEqual([1, 2]);
});

test("signing out from Home sends no further dashboard or family requests", async () => {
  const requests = fakeNetwork({
    "GET /me": () => me,
    "GET /profiles": () => [selfProfile],
    "GET /dashboard": () => dashboard,
    "GET /dashboard/family": () => [],
    "POST /auth/v1/logout": () => new Response(null, { status: 204 }),
  });
  const homeRequests = () =>
    requests
      .map(({ path }) => path.split("?")[0])
      .filter((path) => path === "/dashboard" || path === "/dashboard/family")
      .sort();
  await renderApp("/");
  await screen.findByTestId("latest-report-link");
  await userEvent.click(await screen.findByTestId("profile-menu"));
  const signOut = await screen.findByTestId("sign-out");
  expect(homeRequests()).toEqual(["/dashboard", "/dashboard/family"]);

  await userEvent.click(signOut);
  await screen.findByTestId("auth-password");
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(homeRequests()).toEqual(["/dashboard", "/dashboard/family"]);
});

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe("Home during a read", () => {
  const processing = messages.en.dashboard.processing;

  async function startReading(processingCount: number, allowRetry = false) {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const home = { ...dashboard, processingCount };
    const failed = {
      id: reportId,
      status: "failed",
      date: "2026-08-04",
      title: "Sample panel",
      fileNames: [],
      canRetry: true,
    };
    const requests = fakeNetwork({
      "GET /me": () => me,
      "GET /profiles": () => [selfProfile],
      "GET /dashboard": () =>
        allowRetry && home.processingCount === 0
          ? { ...home, latest: null, recent: [failed] }
          : home,
      "GET /dashboard/family": () => [],
      "GET /dashboard/status": () => ({ processingCount: home.processingCount }),
      [`POST /reports/${reportId}/retry`]: () => {
        home.processingCount = 1;
        return { id: reportId };
      },
    });
    await renderApp("/");
    const title =
      processingCount === 1 ? processing.titleOne : processing.titleMany(processingCount);
    await screen.findByText(title);
    return {
      home,
      requests,
      dashboards: () => dashboardCount(requests),
      polls: () =>
        requests.filter(({ path }) => path === `/dashboard/status?profileId=${selfProfile.id}`)
          .length,
    };
  }

  test("Home polls only status for a minute and reloads once when the last read ends", async () => {
    const { home, dashboards, polls } = await startReading(1);
    await advance(60_000);
    expect(dashboards()).toBe(1);
    expect(polls()).toBeGreaterThanOrEqual(12);

    home.processingCount = 0;
    await advance(5_100);
    await waitFor(() => expect(screen.queryByText(processing.titleOne)).toBeNull());
    expect(dashboards()).toBe(2);
    const stoppedAt = polls();
    await advance(15_000);
    expect(polls()).toBe(stoppedAt);
    expect(dashboards()).toBe(2);
  });

  test("Home reloads once when two reads drop to one and continues polling status", async () => {
    const { home, dashboards, polls } = await startReading(2);
    await advance(100);
    home.processingCount = 1;
    await advance(5_100);
    await screen.findByText(processing.titleOne);
    expect(dashboards()).toBe(2);
    const continuedFrom = polls();
    await advance(10_100);
    expect(dashboards()).toBe(2);
    expect(polls()).toBeGreaterThan(continuedFrom);
  });

  test("a second read ignores the previous read's cached zero count", async () => {
    const { home, requests, dashboards, polls } = await startReading(1, true);
    await advance(100);
    home.processingCount = 0;
    await advance(5_100);
    await waitFor(() => expect(screen.queryByText(processing.titleOne)).toBeNull());
    const stoppedAt = polls();
    const beforeRestart = dashboards();

    await userEvent.click(screen.getByRole("button", { name: messages.en.report.readAgain }));
    expect(requests.filter(({ method }) => method === "POST")).toMatchObject([
      { path: `/reports/${reportId}/retry` },
    ]);
    await advance(100);
    expect(dashboards() - beforeRestart).toBe(1);
    expect(screen.queryByText(processing.titleOne)).toBeTruthy();
    await advance(5_100);
    expect(dashboards() - beforeRestart).toBe(1);
    expect(polls()).toBeGreaterThan(stoppedAt);
  });
});

describe("returning Home within 30 seconds", () => {
  const defaults = queryClient.getDefaultOptions();
  const failure = "The sample report could not be read.";

  afterEach(() => queryClient.setDefaultOptions(defaults));

  async function renderHome(
    initialStatus: "failed" | "processing",
    destination: "list" | "detail",
    retry?: Promise<void>,
    canRetry = true,
  ) {
    queryClient.setDefaultOptions({
      ...defaults,
      queries: { ...defaults.queries, staleTime: 30_000 },
    });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const report = {
      id: reportId,
      profileId: selfProfile.id,
      status: initialStatus,
      canRetry,
      title: "Sample panel",
      date: "2026-08-04",
      createdAt: "2026-08-04T12:00:00Z",
      collectedAt: null,
      fileNames: [],
      header: { title: "Sample panel" },
      labs: [],
      links: [],
      files: { otherDocuments: [], duplicates: [], identityRemoved: false },
    };
    const count = () => (report.status === "processing" ? 1 : 0);
    const requests = fakeNetwork({
      "GET /me": () => me,
      "GET /profiles": () => [selfProfile],
      "GET /dashboard": () => ({
        ...dashboard,
        latest: null,
        recent: [{ ...report, error: report.status === "failed" ? failure : null }],
        processingCount: count(),
      }),
      "GET /dashboard/family": () => [],
      "GET /dashboard/status":
        destination === "list" ? never : () => ({ processingCount: count() }),
      "GET /reports": () => ({ items: destination === "list" ? [report] : [], nextCursor: null }),
      [`GET /reports/${reportId}`]: () => report,
      [`POST /reports/${reportId}/retry`]: async () => {
        if (retry) await retry;
        report.status = "processing";
        return { id: reportId };
      },
    });
    await renderApp("/");
    return { report, requests };
  }

  async function openReport(initialStatus: "failed" | "processing", retry?: Promise<void>) {
    const { report, requests } = await renderHome(initialStatus, "detail", retry);
    await userEvent.click(await screen.findByTestId("recent-report-link"));
    await screen.findByTestId("report-status");
    expect(dashboardCount(requests)).toBe(1);
    return { report, requests };
  }

  test("Home keeps the failure message without a retry button for a dropped original", async () => {
    await renderHome("failed", "detail", undefined, false);
    await screen.findByText(failure);
    expect(screen.queryByRole("button", { name: messages.en.report.readAgain })).toBeNull();
  });

  test("retrying a failed report on Home reloads the dashboard exactly once", async () => {
    const { requests } = await renderHome("failed", "detail");
    const retry = await screen.findByRole("button", { name: messages.en.report.readAgain });
    expect(dashboardCount(requests)).toBe(1);

    await userEvent.click(retry);
    await screen.findByText(messages.en.dashboard.processing.titleOne);
    await advance(100);
    expect(dashboardCount(requests)).toBe(2);
  });

  test("a retry on the report page makes Home show the new read immediately", async () => {
    const { requests } = await openReport("failed");
    await userEvent.click(screen.getByRole("button", { name: messages.en.report.readAgain }));
    await screen.findByText(messages.en.report.reading);
    await userEvent.click(screen.getByRole("link", { name: messages.en.shell.home }));

    await screen.findByTestId("recent-report-link");
    await waitFor(() => expect(dashboardCount(requests)).toBe(2));
    expect(await screen.findByText(messages.en.dashboard.processing.titleOne)).toBeTruthy();
    expect(screen.queryByText(failure)).toBeNull();
  });

  test("Home shows the new read when a retry completes after the user returns", async () => {
    let finishRetry: () => void = () => undefined;
    const retry = new Promise<void>((resolve) => {
      finishRetry = resolve;
    });
    const { requests } = await openReport("failed", retry);
    await userEvent.click(screen.getByRole("button", { name: messages.en.report.readAgain }));
    await waitFor(() =>
      expect(requests).toContainEqual(
        expect.objectContaining({ method: "POST", path: `/reports/${reportId}/retry` }),
      ),
    );
    await userEvent.click(screen.getByRole("link", { name: messages.en.shell.home }));
    await screen.findByTestId("recent-report-link");
    expect(screen.getByText(failure)).toBeTruthy();
    expect(dashboardCount(requests)).toBe(1);

    finishRetry();
    expect(await screen.findByText(messages.en.dashboard.processing.titleOne)).toBeTruthy();
    expect(screen.queryByText(failure)).toBeNull();
    expect(dashboardCount(requests)).toBe(2);
  });

  test("Home refetches after the Reports list sees a read fail", async () => {
    const { report, requests } = await renderHome("processing", "list");
    const { dashboard, report: detail, shell } = messages.en;
    await userEvent.click(await screen.findByRole("link", { name: dashboard.recent.all }));
    await screen.findByRole("heading", { name: detail.status.processing });
    report.status = "failed";
    await advance(10_100);
    await screen.findByRole("heading", { name: detail.status.failed });
    expect(dashboardCount(requests)).toBe(1);

    await userEvent.click(screen.getByRole("link", { name: shell.home }));
    await screen.findByTestId("recent-report-link");
    await waitFor(() => expect(dashboardCount(requests)).toBe(2));
    expect(await screen.findByText(failure)).toBeTruthy();
    expect(screen.queryByText(dashboard.processing.titleOne)).toBeNull();
  });

  test("Home refetches after the report page sees a read fail", async () => {
    const { report, requests } = await openReport("processing");
    await screen.findByText(messages.en.report.reading);
    report.status = "failed";
    await advance(3_100);
    await screen.findByRole("button", { name: messages.en.report.readAgain });
    await userEvent.click(screen.getByRole("link", { name: messages.en.shell.home }));

    await screen.findByTestId("recent-report-link");
    await waitFor(() => expect(dashboardCount(requests)).toBe(2));
    expect(await screen.findByText(failure)).toBeTruthy();
    expect(screen.queryByText(messages.en.dashboard.processing.titleOne)).toBeNull();
  });
});

describe.each(["en", "hi"] as const)("the header on Home in %s", (locale) => {
  const t = messages[locale].dashboard;

  test("the title names the page and the line under it gives the latest report date", async () => {
    network(me);
    await renderApp("/", { locale });

    expect(await screen.findByRole("heading", { level: 1, name: t.title })).toBeTruthy();
    const date = formatPlainDate("2026-08-04", dateOptions);
    expect(await screen.findByText(t.lead.latest(date))).toBeTruthy();
    expect(screen.getByText(t.lead.named(selfProfile.name, date))).toBeTruthy();
  });
});

describe.each(["en", "hi"] as const)("the ask item on Home in %s", (locale) => {
  const t = messages[locale].dashboard;

  test("the More list shows a question for the move-first marker, the newest finding and the next retest", async () => {
    network(meOn);
    await renderApp("/", { locale });

    const more = await screen.findByRole("region", { name: t.more });
    const ask = within(more).getByTestId("ask-card");
    expect(
      within(ask).getByRole("button", { name: t.ask.changed("LDL cholesterol") }),
    ).toBeTruthy();
    expect(
      within(ask).getByRole("button", { name: t.ask.finding("HbA1c is in the watch range") }),
    ).toBeTruthy();
    expect(within(ask).getByRole("button", { name: t.ask.retest("HbA1c") })).toBeTruthy();
    expect(within(ask).getByRole("button", { name: new RegExp(t.ask.title) })).toBeTruthy();
  });

  test("while the assistant is off Home shows no ask item", async () => {
    network(me);
    await renderApp("/", { locale });

    expect(await screen.findByTestId("latest-report-link")).toBeTruthy();
    expect(screen.queryByTestId("ask-card")).toBeNull();
  });
});

test("a suggestion opens the chat widget on Home with the question in the input and sends nothing", async () => {
  const account = { ...meOn };
  const requests = network(account);
  await renderApp("/");
  const t = messages.en;

  await userEvent.click(
    await screen.findByRole(
      "button",
      { name: t.dashboard.ask.changed("LDL cholesterol") },
      { timeout: 10_000 },
    ),
  );

  const panel = await screen.findByRole("dialog");
  const input = await within(panel).findByRole(
    "textbox",
    { name: t.assistant.inputLabel },
    { timeout: 10_000 },
  );
  const question = t.dashboard.ask.changed("LDL cholesterol");
  expect((input as HTMLTextAreaElement).value).toBe(question);
  await userEvent.type(input, " Since August?", { initialSelectionStart: question.length });
  expect(within(panel).queryByTestId("assistant-left")).toBeNull();
  const balanceReads = () =>
    requests.filter(({ path, method }) => path === "/me" && method === "GET");
  const before = balanceReads().length;
  account.questionsLeft = 4;
  await returnToHomeTab();
  await waitFor(() => expect(balanceReads()).toHaveLength(before + 1));
  await waitFor(() => expect(within(panel).queryByText(t.assistant.left(4))).toBeTruthy());
  expect(within(panel).getByRole("textbox", { name: t.assistant.inputLabel })).toBe(input);
  expect((input as HTMLTextAreaElement).value).toBe(`${question} Since August?`);
  expect(window.location.pathname).toBe("/");
  expect(requests.some(({ method }) => method === "POST")).toBe(false);
});

describe.each(["en", "hi"] as const)("the attention list on Home in %s", (locale) => {
  const t = messages[locale];
  const text = t.dashboard.attention;
  const rows = (list: HTMLElement) =>
    within(list)
      .getAllByTestId("attention-row")
      .map((row) => row.textContent);

  test.each([undefined, "range", "both"])(
    "the warning for %s stays visible when a filter hides all rows",
    async (uncheckedCause) => {
      network(me, {
        ...dashboard,
        attention: [1, 2, 3, 4].map(watchMarker),
        latestUnchecked: true,
        uncheckedCause,
      });
      await renderApp("/", { locale });
      const list = await screen.findByRole("region", { name: new RegExp(text.title) });
      const range = text.unreadRanges;
      const warning =
        uncheckedCause === "both"
          ? `${range} ${text.unchecked}`
          : uncheckedCause === "range"
            ? range
            : text.unchecked;
      expect(within(list).getByText(warning)).toBeTruthy();
      await userEvent.click(within(list).getByRole("button", { name: text.filters.risk }));
      expect(within(list).queryAllByTestId("attention-row")).toHaveLength(0);
      expect(within(list).getByText(warning)).toBeTruthy();
    },
  );

  test("an empty list with unread ranges gives no all-clear", async () => {
    network(me, { ...dashboard, attention: [], latestUnchecked: true, uncheckedCause: "range" });
    await renderApp("/", { locale });
    expect(await screen.findByText(text.unreadRanges)).toBeTruthy();
    expect(screen.queryByText(text.none)).toBeNull();
  });

  test("an empty list warns about unchecked pages instead of giving the all-clear", async () => {
    network(me, { ...dashboard, attention: [], latestUnchecked: true });
    await renderApp("/", { locale });
    const list = await screen.findByRole("region", { name: new RegExp(text.title) });
    expect(within(list).queryByText(text.none)).toBeNull();
    const warning =
      locale === "en"
        ? "We could not check every page of your reports."
        : "हम आपकी रिपोर्टों का हर पेज नहीं जाँच सके।";
    expect(within(list).getByText(warning)).toBeTruthy();
  });

  test.each([{}, { latestUnchecked: false }])(
    "an empty list keeps the all-clear for %j",
    async (flags) => {
      network(me, { ...dashboard, attention: [], ...flags });
      await renderApp("/", { locale });
      expect(await screen.findByText(text.none)).toBeTruthy();
    },
  );

  test.each([false, true])(
    "a glucose conflict follows urgent rows when present %s",
    async (urgent) => {
      const hemoglobin = {
        ...dashboard.attention[1],
        markerKey: "hemoglobin",
        name: "Hemoglobin",
        value: 6,
        unit: "g/dL",
      };
      network(me, {
        ...dashboard,
        attention: urgent ? [hemoglobin, dashboard.attention[0]] : [],
        conflicts: {
          markers: [{ markerKey: "glucose_fasting", name: "Fasting glucose", date: "2026-06-11" }],
          clearedPatterns: [],
        },
      });
      await renderApp("/", { locale });
      const list = await screen.findByRole("region", { name: text.title });
      const links = within(list).getAllByRole("link");
      expect(links.at(-1)?.getAttribute("href")).toBe("/trends/glucose_fasting");
      expect(links.at(-1)?.textContent).toContain(t.trends.conflict);
      expect(within(list).getByText(urgent ? "3" : "1")).toBeTruthy();
      expect(within(list).queryByText(text.none)).toBeNull();
      if (urgent) {
        const [first, alert] = within(list).getAllByTestId("attention-row");
        expect(first?.textContent).toContain("Hemoglobin");
        expect(alert?.textContent).toContain(dashboard.attention[0]!.name);
      }
    },
  );

  test("rows from every report show their date and change, worsening is text, and the chips filter them", async () => {
    network(me, { ...dashboard, attention: [...dashboard.attention, watchMarker(1)] });
    await renderApp("/", { locale });

    const list = await screen.findByRole("region", { name: new RegExp(text.title) });
    await userEvent.click(within(list).getByRole("button", { name: t.common.showAll(4) }));
    expect(rows(list)).toHaveLength(4);
    expect(rows(list)[1]).toContain("Vitamin B12");
    const change = text.change("+1.2", formatPlainDate("2026-03-12", dateOptions));
    expect(rows(list)[2]).toContain(text.worsening(change));

    await userEvent.click(within(list).getByRole("button", { name: text.filters.worsening }));
    expect(rows(list)).toEqual([expect.stringContaining("Thyroid stimulating hormone")]);

    await userEvent.click(within(list).getByRole("button", { name: text.filters.risk }));
    expect(rows(list)).toHaveLength(2);

    await userEvent.click(within(list).getByRole("button", { name: text.filters.watch }));
    expect(rows(list)).toHaveLength(2);
  });

  test("attention labels uploads for a scan, a marker and its previous reading", async () => {
    const [scan, marker, worsening] = dashboard.attention;
    network(me, {
      ...dashboard,
      attention: [
        { ...scan, uploaded: true },
        { ...marker, uploaded: true },
        { ...worsening, previous: { ...worsening!.previous, uploaded: true } },
      ],
    });
    await renderApp("/", { locale });

    const list = await screen.findByRole("region", { name: text.title });
    const [scanRow, markerRow, worseningRow] = rows(list);
    const label = (date: string) => t.report.uploadedOn(formatPlainDate(date, dateOptions));
    expect(scanRow).toContain(label(scan!.date));
    expect(markerRow).toContain(label(marker!.date));
    const previousDate = formatPlainDate(worsening!.previous!.date, dateOptions);
    const change =
      locale === "en"
        ? `+1.2 since the report uploaded on ${previousDate}`
        : `${previousDate} को अपलोड की गई रिपोर्ट से +1.2`;
    expect(worseningRow).toContain(text.worsening(change));
  });

  test("on a phone the list shows 3 rows and Show all reveals the rest in place", async () => {
    const attention = [...dashboard.attention, watchMarker(1), watchMarker(2), watchMarker(3)];
    network(me, { ...dashboard, attention });
    await renderApp("/", { locale });

    const list = await screen.findByRole("region", { name: new RegExp(text.title) });
    expect(within(list).getByText("6")).toBeTruthy();
    expect(rows(list)).toHaveLength(3);
    await userEvent.click(within(list).getByRole("button", { name: t.common.showAll(6) }));
    expect(rows(list)).toHaveLength(6);
    expect(within(list).queryByRole("button", { name: t.common.showAll(6) })).toBeNull();
  });

  test("on a large screen the list shows 3 rows before Show all, the same as a phone", async () => {
    largeScreen();
    const attention = [...dashboard.attention, ...[1, 2, 3, 4].map(watchMarker)];
    network(me, { ...dashboard, attention });
    await renderApp("/", { locale });

    const list = await screen.findByRole("region", { name: new RegExp(text.title) });
    expect(rows(list)).toHaveLength(3);
    expect(within(list).getByRole("button", { name: t.common.showAll(7) })).toBeTruthy();
  });

  test("a list that fits in its cap shows no filter chips", async () => {
    network(me);
    await renderApp("/", { locale });

    const list = await screen.findByRole("region", { name: new RegExp(text.title) });
    expect(rows(list)).toHaveLength(3);
    expect(within(list).queryByRole("group", { name: text.filter })).toBeNull();
    expect(within(list).queryByRole("button", { name: t.common.showAll(3) })).toBeNull();
  });
});

const olderReportId = "00000000-0000-4000-8000-0000000000c0";
const disclaimer = "MediWise is for information. Ask your doctor before you act on this.";
const b12Marker = {
  markerKey: "vitamin_b12",
  name: "Vitamin B12",
  value: 186,
  unit: "pg/mL",
  reportId: olderReportId,
};

function suggestion(kind: string, rank: number, title: string, markers: object[] = []) {
  return {
    kind,
    markerKeys: markers.map(() => "vitamin_b12"),
    markers,
    reportId,
    date: "2026-08-04",
    sources: [],
    title,
    why: `Why ${title}`,
    next: `Next ${title}`,
    disclaimer,
    rank,
    ...(kind === "retest" && { dueOn: "2026-11-01" }),
  };
}

const overview = {
  ...dashboard,
  recent: [
    {
      id: reportId,
      status: "done",
      canRetry: true,
      error: null,
      labName: "Made-up Labs B",
      title: "Blood panel",
      collectedAt: "2026-08-04",
      date: "2026-08-04",
      score: null,
      tier: null,
      fileNames: [],
    },
  ],
  suggestions: [
    suggestion("doctor_now", 1, "Your ultrasound report needs a doctor."),
    suggestion("doctor_soon", 2, "Show your Vitamin B12 result to your doctor", [b12Marker]),
    suggestion("supplement_ask", 3, "Ask your doctor about a supplement for low Vitamin B12", [
      b12Marker,
    ]),
    suggestion("retest", 4, "Retest your Vitamin B12", [b12Marker]),
    suggestion("habit", 5, "Habits that can help your Vitamin B12", [b12Marker]),
  ],
  patterns: [
    {
      key: "b12_deficiency",
      severity: "risk",
      change: "worsening",
      name: "B12 deficiency pattern",
      description: "High homocysteine with low or low-normal vitamin B12.",
      matched: [{ ...b12Marker, unit: "pg/mL" }],
    },
    {
      key: "prediabetes",
      severity: "watch",
      change: "cleared",
      name: "Prediabetes pattern",
      description: "HbA1c or fasting glucose in the prediabetes range.",
      matched: [{ markerKey: "hba1c", name: "HbA1c", value: 6.1, unit: "%", reportId }],
    },
  ],
};

const yearReview = {
  from: "2025-11-02",
  to: "2026-09-20",
  reportCount: 3,
  labCount: 2,
  score: { from: 71, to: 78 },
  intro: [],
  moved: [],
  stillAtRisk: [],
  measuredOnce: [],
};

function overviewNetwork(
  home: object,
  episodes: () => object = () => ({ episodes: [], proposal: null }),
  family: () => object[] = () => [],
) {
  return fakeNetwork({
    "GET /me": () => me,
    "GET /profiles": () => [selfProfile],
    "GET /dashboard": () => home,
    "GET /dashboard/family": family,
    [`GET /profiles/${selfProfile.id}/episodes`]: episodes,
    [`GET /profiles/${selfProfile.id}/year-review`]: () => yearReview,
    [`GET /profiles/${selfProfile.id}/questions`]: () => [],
  });
}

test("Home shows the latest report while Your family waits for episodes", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const episode = {
    id: "00000000-0000-4000-8000-0000000000e1",
    name: "Follow-up visits",
    startedOn: "2026-08-04",
    endedOn: null,
    reportIds: [reportId],
  };
  overviewNetwork(overview, async () => {
    await pending;
    return { episodes: [episode], proposal: null };
  });
  await renderApp("/");

  expect(await screen.findByTestId("latest-report-link")).toBeTruthy();
  const family = { name: messages.en.dashboard.family.title };
  expect(screen.queryByRole("region", family)).toBeNull();

  release();
  expect(await screen.findByRole("region", { name: episode.name })).toBeTruthy();
  expect(await screen.findByRole("region", family)).toBeTruthy();
});

test("Home shows Your family when the episodes request fails", async () => {
  overviewNetwork(overview, () => problem(500));
  await renderApp("/");

  const family = await screen.findByRole("region", { name: messages.en.dashboard.family.title });
  expect(family).toBeTruthy();
});

function heldEpisodes() {
  let start!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const respond = async () => {
    start();
    await pending;
    return { episodes: [], proposal: null };
  };
  return { started, release, respond };
}

test("Your family stays on Home during a refetch after episodes failed", async () => {
  const held = heldEpisodes();
  const members = [selfProfile, memberProfile].map((profile) => ({ ...profile, latest: null }));
  let refetching = false;
  const requests = overviewNetwork(
    overview,
    () => (refetching ? held.respond() : problem(500)),
    () => (refetching ? members : []),
  );
  await renderApp("/");
  const family = { name: messages.en.dashboard.family.title };
  const row = await screen.findByRole("region", family);
  expect(within(row).getByText(messages.en.dashboard.family.empty)).toBeTruthy();

  const reads = () =>
    requests.filter(
      ({ method, path }) => method === "GET" && path === `/profiles/${selfProfile.id}/episodes`,
    );
  const before = reads().length;
  expect(before).toBeGreaterThan(0);
  refetching = true;
  try {
    await returnToHomeTab();
    await waitFor(() => expect(reads()).toHaveLength(before + 1));
    await act(async () => {
      await held.started;
      await new Promise<number>((resolve) => {
        requestAnimationFrame(resolve);
      });
    });
    expect(screen.queryByRole("region", family)).toBe(row);
    await waitFor(() => expect(within(row).queryByText(memberProfile.name)).toBeTruthy());
  } finally {
    await act(async () => {
      held.release();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
});

test("Home shows Your family while the episodes request retries", async () => {
  const defaults = queryClient.getDefaultOptions();
  const held = heldEpisodes();
  let attempts = 0;
  overviewNetwork(overview, () => (++attempts === 1 ? problem(500) : held.respond()));
  queryClient.setDefaultOptions({
    ...defaults,
    queries: { ...defaults.queries, retry: 1, retryDelay: 1 },
  });
  try {
    await renderApp("/");
    await held.started;
    const family = await screen.findByRole("region", { name: messages.en.dashboard.family.title });
    expect(family).toBeTruthy();
  } finally {
    held.release();
    queryClient.setDefaultOptions(defaults);
  }
});

const olderReport = {
  ...overview.recent[0],
  id: olderReportId,
  title: "Older blood panel",
  date: "2026-03-12",
  collectedAt: "2026-03-12",
};

async function badgeColours(badge: HTMLElement) {
  const tokens = readFileSync("../../packages/design-tokens/build/tokens.css", "utf8");
  const globals = readFileSync("src/styles/globals.css", "utf8");
  const theme = globals.match(/@theme inline\s*\{[^}]+\}/)?.[0];
  const compiler = await compile(`${tokens}\n${theme}\n@tailwind utilities;`);
  const css = compiler.build([...badge.classList]);
  const variable = css.match(/\scolor:\s*var\((--[\w-]+)\)/)?.[1];
  const value = css.split(`${variable}:`)[1]?.split(";")[0]?.trim();
  const colours = value?.match(/^light-dark\((.+),\s*(.+)\)$/);
  expect(colours).toBeTruthy();
  return { variable, light: colours?.[1], dark: colours?.[2] };
}

describe.each(["en", "hi"] as const)("the health overview on Home in %s", (locale) => {
  const t = messages[locale];
  const tab = (name: string) => screen.getByRole("tab", { name: new RegExp(`^${name}`) });

  test("the summary leads, then needs attention, next steps, the family and the More list", async () => {
    overviewNetwork(overview);
    await renderApp("/", { locale });
    await screen.findByRole("link", { name: new RegExp(t.yearReview.title) });

    const headings = screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
    const order = [
      t.dashboard.latest.fallbackTitle,
      t.dashboard.attention.title,
      t.dashboard.nextSteps,
      t.dashboard.family.title,
      t.dashboard.more,
    ].map((title) => headings.indexOf(title));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect(order).toEqual(order.toSorted((a, b) => a - b));
  });

  test("Recent reports leaves out the latest report, which the summary shows", async () => {
    overviewNetwork({ ...overview, recent: [...overview.recent, olderReport] });
    await renderApp("/", { locale });

    const recent = await screen.findByRole("region", { name: t.dashboard.recent.title });
    expect(
      within(recent)
        .getAllByTestId("recent-report-link")
        .map((link) => link.getAttribute("href")),
    ).toEqual([`/reports/${olderReportId}`]);
    expect(screen.getByTestId("latest-report-link").getAttribute("href")).toBe(
      `/reports/${reportId}`,
    );
  });

  test("Recent reports labels uploads and More summarizes the full list", async () => {
    const latest = { ...overview.latest, collectedAt: null };
    const older = { ...olderReport, collectedAt: null };
    overviewNetwork({
      ...overview,
      latest,
      recent: [{ ...overview.recent[0]!, collectedAt: null }, older],
    });
    await renderApp("/", { locale });

    const label = (date: string) => t.report.uploadedOn(formatPlainDate(date, dateOptions));
    const recent = await screen.findByTestId("recent-report-link");
    expect(within(recent).getByText(label(older.date))).toBeTruthy();
    const more = screen.getByRole("region", { name: t.dashboard.more });
    expect(within(more).getByText(t.dashboard.recent.summary(2, label(latest.date)))).toBeTruthy();
  });

  test("the year in review row links to the review and names only facts that are not zero", async () => {
    overviewNetwork(overview);
    await renderApp("/", { locale });

    const row = await screen.findByRole("link", { name: new RegExp(t.yearReview.title) });
    expect(row.getAttribute("href")).toBe(`/year-review?profileId=${selfProfile.id}`);
    expect(row.textContent).not.toContain(t.yearReview.card.moved(0));
  });

  test("a Home load with no year in review intro only reads, so it never asks for an intro", async () => {
    const requests = fakeNetwork({
      "GET /me": () => me,
      "GET /profiles": () => [selfProfile],
      "GET /dashboard": () => overview,
      "GET /dashboard/family": () => [],
      [`GET /profiles/${selfProfile.id}/year-review`]: () => ({ ...yearReview, intro: null }),
      [`GET /profiles/${selfProfile.id}/questions`]: () => [],
    });
    await renderApp("/", { locale });

    expect(await screen.findByRole("link", { name: new RegExp(t.yearReview.title) })).toBeTruthy();
    expect(requests.filter((r) => r.method !== "GET")).toEqual([]);
  });

  test("next steps has one tab per group with its count, and each panel ends with one disclaimer line", async () => {
    overviewNetwork(overview);
    await renderApp("/", { locale });

    const steps = await screen.findByRole("region", { name: t.dashboard.nextSteps });
    expect(
      within(steps)
        .getAllByRole("tab")
        .map((tab) => tab.textContent),
    ).toEqual([
      `${t.dashboard.doctor.title}2`,
      `${t.dashboard.patterns.title}2`,
      `${t.dashboard.habits.habits}1`,
      `${t.dashboard.habits.questions}1`,
      `${t.dashboard.retest.title}2`,
    ]);
    expect(screen.getAllByRole("link", { name: t.dashboard.trendsLink })).toHaveLength(1);

    const notes = [
      [t.dashboard.doctor.title, t.dashboard.suggestion.disclaimer],
      [t.dashboard.patterns.title, t.dashboard.suggestion.disclaimer],
      [t.dashboard.habits.habits, t.dashboard.suggestion.disclaimer],
      [t.dashboard.habits.questions, t.dashboard.suggestion.disclaimer],
      [t.dashboard.retest.title, t.dashboard.retest.askDoctor],
    ];
    for (const [name, note] of notes) {
      await userEvent.click(tab(name!));
      const panel = within(steps).getByRole("tabpanel");
      expect(within(panel).getAllByText(note!)).toHaveLength(1);
      expect(panel.lastElementChild?.textContent).toBe(note);
    }
  });

  test("on a large screen the tab list is vertical and the down arrow moves to the next tab", async () => {
    largeScreen();
    overviewNetwork(overview);
    await renderApp("/", { locale });

    const steps = await screen.findByRole("region", { name: t.dashboard.nextSteps });
    expect(within(steps).getByRole("tablist").getAttribute("aria-orientation")).toBe("vertical");
    await userEvent.click(tab(t.dashboard.doctor.title));
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(tab(t.dashboard.patterns.title));
    expect(tab(t.dashboard.patterns.title).getAttribute("aria-selected")).toBe("true");
  });

  test("on a large screen Needs attention comes before the summary in the page order", async () => {
    largeScreen();
    overviewNetwork(overview);
    await renderApp("/", { locale });
    await screen.findByRole("region", { name: t.dashboard.nextSteps });

    const headings = screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
    expect(headings.indexOf(t.dashboard.attention.title)).toBeLessThan(
      headings.indexOf(t.dashboard.latest.fallbackTitle),
    );
  });

  test("see a doctor shows today in red with its study link and soon in amber with its markers", async () => {
    overviewNetwork(overview);
    await renderApp("/", { locale });

    const panel = await screen.findByRole("tabpanel");
    expect(within(panel).getByText(t.dashboard.doctor.source)).toBeTruthy();
    const now = within(panel).getByTestId("suggestion-doctor_now");
    const todayBadge = within(now).getByText(t.dashboard.doctor.now);
    expect(todayBadge.className).toContain("text-risk");
    const today = await badgeColours(todayBadge);
    expect(
      within(now)
        .getByRole("link", { name: t.dashboard.suggestion.openStudy })
        .getAttribute("href"),
    ).toBe(`/reports/${reportId}#studies`);
    const soon = within(panel).getByTestId("suggestion-doctor_soon");
    const laterBadge = within(soon).getByText(t.dashboard.doctor.soon);
    expect(laterBadge.className).toContain("text-watch");
    const later = await badgeColours(laterBadge);
    expect(today.variable).toBe("--risk");
    expect(later.variable).toBe("--watch");
    expect(today.light).not.toBe(later.light);
    expect(today.dark).not.toBe(later.dark);
    expect(
      within(soon)
        .getByRole("link", { name: /Vitamin B12/ })
        .getAttribute("href"),
    ).toBe(`/reports/${olderReportId}/markers/vitamin_b12`);
  });

  test.each([false, true])(
    "clearance text reflects whether its readings disagree %s",
    async (disputed) => {
      const warning =
        locale === "hi"
          ? "MediWise free T4 की जाँच नहीं कर सका।"
          : "MediWise could not check free T4.";
      const thyroid = {
        ...overview.patterns[1]!,
        key: "subclinical_hypothyroidism",
        description: warning,
      };
      overviewNetwork({
        ...overview,
        patterns: [overview.patterns[0], thyroid],
        ...(disputed && {
          conflicts: {
            markers: [{ markerKey: "tsh", name: "TSH", date: "2026-06-10" }],
            clearedPatterns: [thyroid.key],
          },
        }),
      });
      await renderApp("/", { locale });
      await screen.findByRole("region", { name: t.dashboard.nextSteps });
      await userEvent.click(tab(t.dashboard.patterns.title));

      const panel = screen.getByRole("tabpanel");
      const [active, clearance] = within(panel).getAllByTestId("pattern-row");
      expect(active?.textContent).toContain(t.dashboard.patterns.change.worsening);
      expect(within(active!).getByRole("link", { name: /Vitamin B12/ })).toBeTruthy();
      const row = within(clearance!);
      expect(row.getByText(warning)).toBeTruthy();
      const label = disputed ? t.trends.conflict : t.dashboard.patterns.change.cleared;
      expect(row.getByText(label)).toBeTruthy();
      expect(row.queryByRole("link")).toBeNull();
    },
  );

  test.each([false, true])("affected rows show one localized dispute note %s", async (disputed) => {
    const note =
      locale === "en"
        ? "One or more markers have conflicting same-day readings."
        : "एक या ज़्यादा मार्करों की एक ही दिन की रीडिंग अलग हैं।";
    overviewNetwork({
      ...overview,
      suggestions: overview.suggestions.map((suggestion) =>
        disputed && suggestion.markers.length ? { ...suggestion, disputed: true } : suggestion,
      ),
      patterns: overview.patterns.map((pattern) =>
        disputed && pattern.change !== "cleared" ? { ...pattern, disputed: true } : pattern,
      ),
    });
    await renderApp("/", { locale });
    await screen.findByRole("region", { name: t.dashboard.nextSteps });

    const rows = [
      [t.dashboard.doctor.title, "suggestion-doctor_soon"],
      [t.dashboard.patterns.title, "pattern-row"],
      [t.dashboard.habits.habits, "suggestion-habit"],
      [t.dashboard.retest.title, "retest-row-vitamin_b12"],
    ];
    for (const [name, id] of rows) {
      await userEvent.click(tab(name!));
      const panel = within(screen.getByRole("tabpanel"));
      const row = panel.getAllByTestId(id!)[0]!;
      expect(within(row).queryAllByText(note)).toHaveLength(disputed ? 1 : 0);
      expect(panel.queryAllByText(note)).toHaveLength(disputed ? 1 : 0);
    }
    expect(within(screen.getByTestId("retest-row-hba1c")).queryByText(note)).toBeNull();
  });

  test("a disputed urgent potassium row shows one note beside a study alert", async () => {
    const title = "Show your potassium result to your doctor today";
    const potassium = {
      markerKey: "potassium",
      name: "Potassium",
      value: 6.8,
      unit: "mmol/L",
      reportId,
    };
    overviewNetwork({
      ...overview,
      suggestions: [
        {
          ...suggestion("doctor_now", 0, title, [potassium]),
          markerKeys: ["potassium"],
          disputed: true,
        },
        ...overview.suggestions,
      ],
    });
    await renderApp("/", { locale });

    const panel = within(await screen.findByRole("tabpanel"));
    const [markerRow, studyRow] = panel.getAllByTestId("suggestion-doctor_now");
    expect(within(markerRow!).getByText(title)).toBeTruthy();
    expect(within(markerRow!).getAllByText(t.dashboard.disputedReadings)).toHaveLength(1);
    expect(within(studyRow!).getByText("Your ultrasound report needs a doctor.")).toBeTruthy();
    expect(within(studyRow!).queryByText(t.dashboard.disputedReadings)).toBeNull();
  });

  test("a disputed B12 supplement keeps the doctor question and self-start warning", async () => {
    const supplement = overview.suggestions.find(({ kind }) => kind === "supplement_ask")!;
    const date = "2026-06-11";
    const next =
      locale === "hi"
        ? "डॉक्टर से पूछें कि क्या सप्लीमेंट आपके लिए ठीक है। अपने आप सप्लीमेंट शुरू न करें।"
        : "Ask your doctor if a supplement is right for you. Do not start one on your own.";
    overviewNetwork({
      ...overview,
      suggestions: [{ ...supplement, date, next, disputed: true }],
      conflicts: {
        markers: [{ markerKey: "vitamin_b12", name: "Vitamin B12", date }],
        clearedPatterns: [],
      },
    });
    await renderApp("/", { locale });
    await screen.findByRole("region", { name: t.dashboard.nextSteps });
    await userEvent.click(tab(t.dashboard.habits.questions));

    const row = within(screen.getByTestId("suggestion-supplement_ask"));
    expect(row.getByText(t.trends.conflict)).toBeTruthy();
    expect(row.getByText(t.dashboard.suggestion.conflictQuestion)).toBeTruthy();
    expect(row.getByText(next)).toBeTruthy();
    expect(row.queryByText(supplement.title)).toBeNull();
    expect(row.queryByText(supplement.why)).toBeNull();
    expect(row.queryByText(t.dashboard.disputedReadings)).toBeNull();
  });

  test("habits, questions and retests each open in their tab, and a retest keeps its calendar button", async () => {
    overviewNetwork(overview);
    await renderApp("/", { locale });
    await screen.findByRole("region", { name: t.dashboard.nextSteps });

    await userEvent.click(tab(t.dashboard.habits.habits));
    expect(within(screen.getByRole("tabpanel")).getByTestId("suggestion-habit")).toBeTruthy();
    await userEvent.click(tab(t.dashboard.habits.questions));
    expect(
      within(screen.getByRole("tabpanel")).getByTestId("suggestion-supplement_ask"),
    ).toBeTruthy();
    await userEvent.click(tab(t.dashboard.retest.title));
    const row = within(screen.getByRole("tabpanel")).getByTestId("retest-row-vitamin_b12");
    expect(row.textContent).toContain("Why Retest your Vitamin B12");
    expect(
      within(row).getByRole("button", { name: t.dashboard.retest.addLabel("Vitamin B12") }),
    ).toBeTruthy();
  });

  test("with no suggestion and no pattern Home shows only the retest tab and keeps the rest", async () => {
    overviewNetwork({ ...overview, suggestions: [], patterns: [] });
    await renderApp("/", { locale });

    const steps = await screen.findByRole("region", { name: t.dashboard.nextSteps });
    expect(
      within(steps)
        .getAllByRole("tab")
        .map((tab) => tab.textContent),
    ).toEqual([`${t.dashboard.retest.title}1`]);
    expect(
      screen.getByRole("region", { name: new RegExp(t.dashboard.attention.title) }),
    ).toBeTruthy();
    expect(screen.getByRole("heading", { name: t.dashboard.family.title })).toBeTruthy();
  });
});

test("only the active family member is current and the risk count has text", async () => {
  fakeNetwork({
    "GET /me": () => me,
    "GET /profiles": () => [selfProfile, memberProfile],
    "GET /dashboard": () => dashboard,
    [`GET /profiles/${selfProfile.id}/episodes`]: () => ({ episodes: [], proposal: null }),
    "GET /dashboard/family": () => [
      { ...selfProfile, latest: { ...dashboard.latest, riskCount: 2 }, typicalGapDays: null },
      { ...memberProfile, latest: null, typicalGapDays: null },
    ],
  });
  await renderApp("/");
  const family = within(
    await screen.findByRole("region", { name: messages.en.dashboard.family.title }),
  );
  const self = family.getByRole("button", { name: /Asha Rao/ });
  const member = family.getByRole("button", { name: /Ravi Rao/ });
  expect(within(self).getByText(messages.en.dashboard.family.atRisk(2))).toBeTruthy();
  expect(self.getAttribute("aria-current")).toBe("true");
  expect(member.hasAttribute("aria-current")).toBe(false);
});

/** Serves two profiles, picked by the `profileId` query, and reads the self dashboard on each request. */
function twoProfileNetwork(self: () => object, member: object) {
  return fakeNetwork({
    "GET /me": () => me,
    "GET /profiles": () => [selfProfile, memberProfile],
    "GET /dashboard": ({ path }) => (path.includes(memberProfile.id) ? member : self()),
    "GET /dashboard/family": () => [],
    [`GET /profiles/${selfProfile.id}/questions`]: () => [],
    [`GET /profiles/${memberProfile.id}/questions`]: () => [],
  });
}

test.each(["failed", "pending"])(
  "Home keeps a %s retry on the original report after a profile switch",
  async (state) => {
    const first = { ...overview.recent[0], status: "failed" };
    const second = {
      ...first,
      id: "00000000-0000-4000-8000-0000000000c2",
      error: "The sample report could not be read.",
    };
    familyNetwork({
      "GET /dashboard": ({ path }) => ({
        ...dashboard,
        latest: null,
        recent: [path.includes(memberProfile.id) ? second : first],
      }),
      "GET /dashboard/family": () => [],
      [`POST /reports/${reportId}/retry`]: state === "pending" ? never : () => problem(500),
    });
    await renderApp("/");
    const retry = { name: messages.en.report.readAgain };
    await userEvent.click(await screen.findByRole("button", retry));
    if (state === "pending") {
      await waitFor(() =>
        expect(screen.getByRole("button", retry)).toHaveProperty("disabled", true),
      );
    } else {
      await screen.findByText(messages.en.common.requestFailed);
    }

    await switchProfile(/Ravi Rao/);
    await screen.findByText(second.error);
    expect(screen.queryByText(messages.en.common.requestFailed)).toBeNull();
    expect(screen.getByRole("button", retry)).toHaveProperty("disabled", false);
  },
);

describe("state that outlives the data on Home", () => {
  const t = messages.en.dashboard;
  const attention = [...dashboard.attention, watchMarker(1)];
  const rows = () =>
    within(screen.getByRole("region", { name: new RegExp(t.attention.title) })).getAllByTestId(
      "attention-row",
    );

  test("a tab that a refetch no longer shows falls back to the first shown tab", async () => {
    let home: object = overview;
    const requests = twoProfileNetwork(() => home, overview);
    await renderApp("/");
    await screen.findByRole("region", { name: t.nextSteps });

    await userEvent.click(screen.getByRole("tab", { name: new RegExp(`^${t.patterns.title}`) }));
    expect(screen.getByRole("tab", { selected: true }).textContent).toContain(t.patterns.title);
    home = { ...overview, patterns: [] };
    await returnToHomeTab();
    await waitFor(() => expect(dashboardCount(requests)).toBe(2));
    await waitFor(() => expect(screen.getAllByRole("tab")).toHaveLength(4));

    const panel = screen.getByRole("tabpanel");
    expect(within(panel).getByText(t.doctor.source)).toBeTruthy();
    expect(
      screen
        .getByRole("tab", { name: new RegExp(`^${t.doctor.title}`) })
        .getAttribute("aria-selected"),
    ).toBe("true");
  });

  test("a profile switch resets the attention filter to All", async () => {
    twoProfileNetwork(() => ({ ...dashboard, attention }), { ...dashboard, attention });
    await renderApp("/");
    await screen.findByRole("region", { name: new RegExp(t.attention.title) });

    await userEvent.click(screen.getByTestId("attention-filter-worsening"));
    expect(rows()).toHaveLength(1);
    expect(screen.getByTestId("attention-filter-worsening").getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(screen.getByTestId("attention-filter-all").getAttribute("aria-pressed")).toBe("false");
    await switchProfile(/Ravi Rao/);

    await waitFor(() =>
      expect(screen.getByTestId("attention-filter-all").getAttribute("aria-pressed")).toBe("true"),
    );
    expect(rows()).toHaveLength(3);
  });
});

test("a failed profile request offers a retry on /", async () => {
  fakeNetwork({ "GET /profiles": () => new Response(null, { status: 500 }) });
  await renderApp("/");
  expect(await screen.findByText(messages.en.profiles.page.loadError)).toBeTruthy();
  const heading = screen.getByRole("heading", { level: 1 });
  expect(heading.textContent).toBe(messages.en.dashboard.title);
  expect(screen.getByRole("button", { name: messages.en.common.retry })).toBeTruthy();
});

test.each([
  { path: "/dashboard/family", key: ["dashboard", "family"] },
  { path: `/profiles/${selfProfile.id}/episodes`, key: ["episodes", "profile", selfProfile.id] },
  { path: `/profiles/${selfProfile.id}/year-review`, key: ["year-review", selfProfile.id] },
])("Home offers retry after a 401 on $path", async ({ path, key }) => {
  overviewNetwork(overview);
  await renderApp("/");
  await screen.findByTestId("latest-report-link");
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  fakeNetwork({ [`GET ${path}`]: refuseAfterTokenChange });
  await act(() => queryClient.refetchQueries({ queryKey: key, exact: true }));
  await screen.findByText(messages.en.dashboard.loadError);
  expect(screen.queryByText(messages.en.dashboard.empty.title)).toBeNull();
  overviewNetwork(overview);
  await userEvent.click(screen.getByRole("button", { name: messages.en.common.retry }));
  await waitFor(() => expect(screen.queryByText(messages.en.dashboard.loadError)).toBeNull());
  await waitFor(() => expect(queryClient.getQueryState(key)?.status).toBe("success"));
});
