/** @vitest-environment jsdom */
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { signInUnavailable } from "@/common/hooks/use-sign-in-unavailable";
import { markers as hindiMarkers } from "@/config/messages/hi/markers";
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

const reportId = "00000000-0000-4000-8000-0000000000c1";
const path = `/reports/${reportId}/markers/tsh`;

const markerPage = {
  report: {
    id: reportId,
    title: "Thyroid panel",
    labName: "Made-up Labs B",
    collectedAt: "2026-08-04",
    createdAt: "2026-08-05T10:00:00.000Z",
  },
  profile: { id: memberProfile.id, sex: "male", ancestry: "south_asian" },
  marker: {
    markerKey: "tsh",
    name: "Thyroid stimulating hormone",
    shortName: "TSH",
    description: "",
    value: null,
    valueText: null,
    printed: null,
    equation: null,
    unit: "µIU/mL",
    precision: 2,
    status: "unknown",
    deviation: null,
    labRange: null,
    calibratedRange: null,
    labName: "Made-up Labs B",
  },
  watchRange: null,
  calibratedSource: null,
  history: [],
  knowledge: {
    whatItIs: "Made-up text.",
    whyItMatters: "Made-up text.",
    whatMovesIt: "Made-up text.",
  },
  southAsianNote: null,
  sources: [],
  followUps: [],
  previous: null,
  next: null,
};

const network = (marker: () => object | Response) => familyNetwork({ [`GET ${path}`]: marker });

afterEach(resetApp);

test.each([true, false])(
  "the trajectory retains every point and caveats the open report comparison when flagged: %s",
  async (flagged) => {
    network(() => ({
      ...markerPage,
      history: [
        { reportId: "earlier", collectedAt: "2026-02-03", value: 2.1, status: "unknown" },
        {
          reportId,
          collectedAt: "2026-08-04",
          value: 3.7,
          status: "risk",
          ...(flagged && { comparisonUnchecked: true }),
        },
        { reportId: "later", collectedAt: "2026-09-04", value: 3.4, status: "watch" },
      ],
    }));
    await renderApp(path);

    const chart = await screen.findByRole("img", {
      name: /: 2\.1 µIU\/mL .*: 3\.7 µIU\/mL .*: 3\.4 µIU\/mL/,
    });
    expect(chart.getAttribute("aria-label")).toContain("(Risk) (Thyroid panel)");
    const caveat =
      "MediWise could not check one of these results against a range, so this change may not be real. Ask your doctor to check both results.";
    if (flagged) {
      expect(await screen.findByText(caveat)).toBeTruthy();
      expect(screen.queryByText(/\+1\.6\d* µIU\/mL/)).toBeNull();
    } else {
      expect(screen.getAllByText(/\+1\.6\d* µIU\/mL/)).toHaveLength(2);
      expect(screen.queryByText(caveat)).toBeNull();
    }
  },
);

test("a withheld marker explains the lab flag without claiming that no range applies", async () => {
  network(() => ({ ...markerPage, marker: { ...markerPage.marker, value: 2, withheld: true } }));
  await renderApp(path);
  expect(await screen.findByText(/because of a flag on the lab report/)).toBeTruthy();
  expect(screen.queryByText(/range applies to your profile/)).toBeNull();
});

test("opening a family member's marker page makes that member the active profile", async () => {
  network(() => markerPage);
  await renderApp(path);

  expect(await screen.findByRole("heading", { name: markerPage.marker.name })).toBeTruthy();
  await waitFor(() => expect(switcherText()).toContain(memberProfile.name));
});

test("a marker page that returns 404 keeps the active profile", async () => {
  network(() => problem(404));
  await renderApp(path);
  expect(
    await screen.findByRole("heading", { level: 1, name: "This marker is not in this report" }),
  ).toBeTruthy();

  await waitFor(() => expect(switcherText()).toContain(selfProfile.name));
  expect(switcherText()).not.toContain(memberProfile.name);
});

test("a missing report marker stays out of the trends list after a 500", async () => {
  const missingReportId = "00000000-0000-4000-8000-0000000000c2";
  const missingPath = `/reports/${missingReportId}/markers/tsh`;
  const list = {
    reportCount: 2,
    categories: [{ key: "thyroid", label: "Thyroid" }],
    markers: [
      {
        ...markerPage.marker,
        category: "thyroid",
        points: [{ value: 2 }, { value: 3 }],
        labCount: 1,
        latestStatus: "optimal",
        change: { absolute: 1, percent: 50 },
        direction: "stable",
      },
    ],
    attention: [],
  };
  let failed = false;
  familyNetwork({
    "GET /trends": () => (failed ? problem(500) : list),
    [`GET ${missingPath}`]: () => problem(404),
  });
  const { navigate } = await renderApp("/trends");
  expect((await screen.findByTestId("trend-row")).textContent).toContain(markerPage.marker.name);

  await navigate(missingPath);
  expect(await screen.findByText(messages.en.markers.page.missingTitle)).toBeTruthy();

  failed = true;
  await navigate("/trends");
  expect(await screen.findByText(messages.en.trends.list.loadError)).toBeTruthy();
  const trends = queryClient.getQueryState(["trends", selfProfile.id]);
  expect(trends?.error).toMatchObject({ status: 500 });
  expect(screen.queryAllByTestId("trend-row")).toHaveLength(0);
  expect(screen.queryByText(messages.en.trends.list.facts(1, 2))).toBeNull();
});

test("switching profile on a family member's marker page opens the new profile's reports", async () => {
  const requests = network(() => markerPage);
  await renderApp(path);
  await waitFor(() => expect(switcherText()).toContain(memberProfile.name));

  await switchProfile(/Asha Rao/);

  await waitFor(() => expect(window.location.pathname).toBe("/reports"));
  expect(switcherText()).toContain(selfProfile.name);
  await waitFor(() =>
    expect(screen.queryByRole("heading", { name: markerPage.marker.name })).toBeNull(),
  );
  await waitFor(() =>
    expect(requests.some(({ path }) => path === `/reports?profileId=${selfProfile.id}`)).toBe(true),
  );
});

const albumin = {
  ...markerPage,
  marker: {
    ...markerPage.marker,
    markerKey: "tsh",
    name: "Urine albumin",
    shortName: null,
    description: "Made-up description.",
    value: 273,
    unit: "mg/L",
    precision: 0,
    status: "risk",
    deviation: 1.2,
    labRange: { low: null, high: 1.9 },
    calibratedRange: { low: null, high: 19 },
  },
  watchRange: { low: null, high: 200 },
  calibratedSource: { id: "tietz", title: "Made-up Textbook", year: 2022 },
  sources: [
    { id: "guide", title: "Made-up Guideline", year: 2024 },
    { id: "tietz", title: "Made-up Textbook", year: 2022 },
  ],
  knowledge: {
    whatItIs: "Made-up what it is.",
    whyItMatters: "Made-up why it matters.",
    whatMovesIt: "Made-up what moves it.",
  },
  followUps: [
    {
      kind: "retest",
      markerKey: "tsh",
      title: "Retest Urine albumin in 8 to 12 weeks",
      why: "Your Urine albumin is well outside your calibrated range. Made-up why it matters.",
      next: "Made-up what moves it. Take both reports to your doctor.",
      rank: 1,
    },
  ],
};

test("the retest card keeps its own sentences and leaves the catalog text to The knowledge", async () => {
  network(() => albumin);
  await renderApp(path);

  const title = await screen.findByRole("heading", { name: /^Retest Urine albumin/ });
  const card = title.closest("li");
  expect(card?.textContent).toContain("well outside your calibrated range.");
  expect(card?.textContent).toContain("Take both reports to your doctor.");
  expect(card?.textContent).not.toContain("Made-up why it matters.");
  expect(card?.textContent).not.toContain("Made-up what moves it.");
  expect(
    screen.getByText(
      "Your urine albumin is above the watch range. Speak with a doctor about this value.",
    ),
  ).toBeTruthy();
});

test("the range bar names each band and the calibrated source shows once, first in Sources", async () => {
  network(() => albumin);
  await renderApp(path);

  const bar = await screen.findByRole("img", { name: /^Value 273 mg\/L, Risk\./ });
  expect(bar.getAttribute("aria-label")).toContain(
    "Optimal below 19 mg/L. Watch 19 to 200 mg/L. Risk above 200 mg/L.",
  );
  const sources = screen.getByRole("region", { name: "Sources" });
  const items = within(sources).getAllByRole("listitem");
  expect(items[0]?.textContent).toBe("Made-up Textbook (2022)Calibrated range source");
  expect(screen.getAllByText(/Made-up Textbook/)).toHaveLength(1);
});

test("on a phone each knowledge block starts collapsed and opens on a tap", async () => {
  network(() => albumin);
  await renderApp(path);

  const [heading] = await screen.findAllByRole("heading", { name: "Why it matters" });
  const row = heading?.closest("details");
  if (!row) throw new Error("The knowledge row is not a details element.");
  expect(row.open).toBe(false);
  await userEvent.click(within(row).getByText("Why it matters"));
  expect(row.open).toBe(true);
});

test.each([
  ["Thyroid panel", "Thyroid panel"],
  [null, "Your report"],
])("the trajectory names the selected older report with title %s", async (title, label) => {
  network(() => ({
    ...albumin,
    report: { ...albumin.report, title },
    history: [
      { reportId, collectedAt: "2026-08-04", value: 273, status: "risk" },
      { reportId: "later", collectedAt: "2026-09-04", value: 12, status: "optimal" },
    ],
  }));
  await renderApp(path);
  const chart = await screen.findByRole("img", { name: /: 273 mg\/L/ });
  expect(chart.getAttribute("aria-label")).toContain(`273 mg/L (Risk) (${label}),`);
  expect(chart.getAttribute("aria-label")).toContain("12 mg/L (Optimal),");
});

test("a failed marker request has a page heading", async () => {
  network(() => problem(500));
  await renderApp(path);
  expect(
    await screen.findByRole("heading", { level: 1, name: "We could not load this marker." }),
  ).toBeTruthy();
});

async function loadMarker() {
  let status = 0;
  let requests = 0;
  const reply = () => {
    requests += 1;
    return status ? problem(status) : markerPage;
  };
  network(reply);
  await renderApp(path);
  expect(await screen.findByRole("heading", { name: markerPage.marker.name })).toBeTruthy();

  const queryKey = ["markers", reportId, "tsh"];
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

test("the marker stays visible when a background refresh fails", async () => {
  const refresh = await loadMarker();
  const queryKey = await refresh(500);

  expect(queryClient.getQueryState(queryKey)?.status).toBe("error");
  expect(screen.queryByText(messages.en.markers.page.loadError)).toBeNull();
  expect(screen.getByRole("heading", { name: markerPage.marker.name })).toBeTruthy();
});

test("a 404 refresh removes the report title and marker name from the breadcrumb", async () => {
  const id = "00000000-0000-4000-8000-0000000000c3";
  const markerPath = `/reports/${id}/markers/tsh`;
  const page = {
    ...markerPage,
    report: { ...markerPage.report, id },
    marker: { ...markerPage.marker, shortName: null },
  };
  let missing = false;
  familyNetwork({ [`GET ${markerPath}`]: () => (missing ? problem(404) : page) });
  await renderApp(markerPath);
  expect(await screen.findByRole("heading", { name: page.marker.name })).toBeTruthy();
  const breadcrumb = () =>
    within(screen.getByRole("navigation", { name: messages.en.shell.breadcrumb }));
  expect(await breadcrumb().findByText(page.report.title)).toBeTruthy();
  expect(await breadcrumb().findByText(page.marker.name)).toBeTruthy();

  missing = true;
  await act(() => queryClient.refetchQueries({ queryKey: ["markers", id, "tsh"], exact: true }));
  expect(await screen.findByText(messages.en.markers.page.missingTitle)).toBeTruthy();
  expect(breadcrumb().queryByText(page.report.title)).toBeNull();
  expect(breadcrumb().queryByText(page.marker.name)).toBeNull();
});

test("the marker shows the not-found state after a 404 refresh", async () => {
  const refresh = await loadMarker();
  await refresh(404);

  expect(await screen.findByText(messages.en.markers.page.missingTitle)).toBeTruthy();
  expect(screen.queryByRole("heading", { name: markerPage.marker.name })).toBeNull();
});

test("a 401 during a sign-in outage hides the marker and shows the load error", async () => {
  const refresh = await loadMarker();
  const { supabase } = await vi.importActual<{
    supabase: { auth: { getSession(): Promise<{ data: { session: null }; error: Error }> } };
  }>("@/lib/supabase");
  const session = vi.spyOn(supabase.auth, "getSession").mockResolvedValue({
    data: { session: null },
    error: Object.assign(new Error(), { name: "AuthRetryableFetchError" }),
  });

  try {
    const queryKey = await refresh(401);
    expect(await screen.findByText(messages.en.markers.page.loadError)).toBeTruthy();
    expect(screen.queryByRole("heading", { name: markerPage.marker.name })).toBeNull();
    await waitFor(() =>
      expect(queryClient.getQueryState(queryKey)).toMatchObject({
        data: undefined,
        error: { status: 401 },
        fetchStatus: "idle",
      }),
    );
  } finally {
    session.mockRestore();
    signInUnavailable.set(undefined);
  }
});

test("the marker stays hidden when a 500 follows a 403", async () => {
  const refresh = await loadMarker();
  const queryKey = await refresh(403);

  expect(await screen.findByText(messages.en.markers.page.loadError)).toBeTruthy();
  expect(screen.queryByRole("heading", { name: markerPage.marker.name })).toBeNull();
  await waitFor(() =>
    expect(queryClient.getQueryState(queryKey)).toMatchObject({
      data: undefined,
      error: { status: 403 },
      fetchStatus: "idle",
    }),
  );

  await refresh(500);
  expect(queryClient.getQueryState(queryKey)?.error).toMatchObject({ status: 500 });
  expect(screen.getByText(messages.en.markers.page.loadError)).toBeTruthy();
  expect(screen.queryByRole("heading", { name: markerPage.marker.name })).toBeNull();
});

test.each([
  { unit: "mIU/L", suffix: " mIU/L", value: 3 },
  { unit: "ratio", suffix: "", value: 1 },
  { unit: null, suffix: "", value: null },
])("the header preserves the printed bounds for unit $unit", async ({ unit, suffix, value }) => {
  network(() => ({
    ...markerPage,
    marker: {
      ...markerPage.marker,
      value,
      unreadLabRange: { printed: { low: 1.00009, high: 1.00001, unit } },
    },
  }));
  await renderApp(path);
  expect(
    await screen.findByText(
      `The lab printed the range 1.00009 to 1.00001${suffix}. The ends of this range are in the wrong order.`,
    ),
  ).toBeTruthy();
  expect(screen.queryByText("The report shows no lab range.")).toBeNull();
  expect(screen.queryByText("No range applies to your profile.")).toBeNull();
});

test("the header warns without range numbers after a unit conversion", async () => {
  network(() => ({
    ...markerPage,
    marker: {
      ...markerPage.marker,
      value: 1,
      unreadLabRange: { printed: null },
    },
  }));
  await renderApp(path);
  const warning = await screen.findByText(
    "MediWise could not read the lab range. Its ends are in the wrong order.",
  );
  expect(warning.textContent).not.toMatch(/\d/);
  expect(screen.queryByText(/The lab printed the range/)).toBeNull();
  expect(screen.queryByText("The report shows no lab range.")).toBeNull();
  expect(screen.queryByText("No range applies to your profile.")).toBeNull();
});

test("an urgent result without bounds shows advice without a range or points", async () => {
  network(() => ({
    ...markerPage,
    urgent: true,
    scoredUnknown: false,
    marker: {
      ...markerPage.marker,
      name: "Hemoglobin",
      value: 5,
      unit: "g/dL",
      status: "risk",
      deviation: -Number.MAX_SAFE_INTEGER,
    },
  }));
  await renderApp(path);
  expect(await screen.findByText(/This result needs urgent attention/)).toBeTruthy();
  expect(screen.queryByText(/20 points/)).toBeNull();
  expect(screen.queryByText(/below the lab range/)).toBeNull();
});

test("a nonurgent risk without a range gives advice without a range comparison", async () => {
  network(() => ({
    ...markerPage,
    urgent: false,
    scoredUnknown: false,
    marker: {
      ...markerPage.marker,
      name: "HBsAg",
      valueText: "Reactive",
      unit: null,
      status: "risk",
    },
  }));
  await renderApp(path);
  expect(await screen.findByText("Speak with a doctor about this value.")).toBeTruthy();
  expect(screen.queryByText(/outside the lab range/)).toBeNull();
  expect(screen.queryByText(/See a doctor today/)).toBeNull();
});

test("an unchecked number can contribute 20 points without a risk label", async () => {
  network(() => ({
    ...markerPage,
    scoredUnknown: true,
    marker: {
      ...markerPage.marker,
      name: "Ferritin",
      value: 20,
      unit: "ng/mL",
      unreadLabRange: { printed: null },
    },
  }));
  await renderApp(path);
  expect(
    await screen.findByText(
      "MediWise could not read the lab range. Your score can count this value as 20 points.",
    ),
  ).toBeTruthy();
  expect(screen.queryByText(/MediWise could not check this value/)).toBeNull();
  expect(hindiMarkers.sentence.scoredUnknown).toContain("20 अंक गिन सकते हैं।");
});
