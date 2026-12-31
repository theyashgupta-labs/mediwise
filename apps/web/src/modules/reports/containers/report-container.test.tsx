/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test, vi } from "vitest";
import { signInUnavailable } from "@/common/hooks/use-sign-in-unavailable";
import { messages } from "@/test/messages";
import { queryClient } from "@/config/query-client";
import {
  fakeNetwork,
  familyNetwork,
  me,
  memberProfile,
  never,
  problem,
  renderApp,
  resetApp,
  selfProfile,
  switchProfile,
  switcherText,
} from "@/test/render-app";

/** Each test renders the whole app, and the first one loads its route, which can pass 5 s on a loaded 8 GB Mac. */
vi.setConfig({ testTimeout: 15_000 });

const report = {
  id: "00000000-0000-4000-8000-0000000000c1",
  profileId: "00000000-0000-4000-8000-0000000000b2",
  status: "done",
  canRetry: true,
  error: null,
  createdAt: "2026-10-13T20:41:52.055Z",
  header: {
    title: "Blood panel",
    titleEdited: false,
    labName: "Made-up Labs B",
    collectedAt: "2026-08-04",
    reportedAt: null,
    markerCount: 2,
    score: null,
    tier: null,
    coverage: {
      measured: 2,
      core: 16,
      pct: null,
    },
    capped: true,
    formula:
      "A marker in its optimal range scores 100. A marker in watch scores 60. A marker in risk scores 20. A critical value with no range also scores 20. A number with a lab range that we cannot read can score 20. A core marker counts two times. Your score is the weighted mean of these points. When the report has fewer than half of the core markers, the highest score is 70. When the report has fewer than a quarter of the core markers, the highest score is 50.",
  },
  verdict: null,
  note: null,
  moveFirst: [],
  categories: [],
  derived: [],
  unmapped: [],
  followUps: [],
  unmeasured: [],
  patterns: [],
  doctorQuestions: [],
  narrative: null,
  findings: [],
  settled: [],
  studies: [],
  labs: ["Made-up Labs B"],
  files: {
    otherDocuments: [],
    images: [],
    duplicates: [],
    identityRemoved: false,
  },
  links: [],
};
const meOn = {
  ...me,
  questionsLeft: 12,
  assistant: { enabled: true, outOfQuestions: null, reviewRequired: false, consented: false },
};

function network(assistantMe: object) {
  return fakeNetwork({
    "GET /me": () => assistantMe,
    "GET /profiles": () => [selfProfile, memberProfile],
    [`GET /reports/${report.id}`]: () => report,
    "GET /reports": () => ({ items: [], nextCursor: null }),
    "GET /reports/siblings": () => ({ items: [] }),
    [`GET /profiles/${memberProfile.id}/questions`]: () => [],
  });
}

afterEach(() => {
  resetApp();
  signInUnavailable.set(undefined);
});

test("a report without a score shows its verdict without score details", async () => {
  const verdict =
    "Markers in your calibrated ranges: 0 of 1. Ask your doctor to read the full report.";
  familyNetwork({
    [`GET /reports/${report.id}`]: () => ({ ...report, verdict }),
  });
  await renderApp(`/reports/${report.id}`);
  await screen.findByRole("heading", { name: verdict });
  expect(screen.queryByTestId("score-ring")).toBeNull();
  expect(screen.queryByText(/core markers/)).toBeNull();
  expect(screen.queryByText(/We capped the score/)).toBeNull();
});

test("a scored report shows the study warning with its score", async () => {
  const verdict = "1 of 1 markers sit in your calibrated ranges. We could not check 1 study page.";
  const header = { ...report.header, score: 50, tier: "bronze" };
  familyNetwork({
    [`GET /reports/${report.id}`]: () => ({ ...report, header, verdict }),
  });
  await renderApp(`/reports/${report.id}`);
  await screen.findByRole("heading", { name: verdict });
  expect(screen.getByTestId("score-ring")).toBeTruthy();
});

test.each([
  {
    source: "a film",
    images: ["Image 1"],
    verdict: "We could not check any marker on this report against a calibrated range.",
  },
  {
    source: "a study without an age",
    images: [],
    verdict: "हम इस रिपोर्ट का कोई मार्कर कैलिब्रेटेड रेंज से नहीं जाँच सके।",
  },
  {
    source: "unreadable pages",
    images: [],
    verdict: "हम इस रिपोर्ट का कोई मार्कर कैलिब्रेटेड रेंज से नहीं जाँच सके। हम रिपोर्ट के 2 पेज नहीं जाँच सके।",
  },
])("$source shows the verdict without a score", async ({ images, verdict }) => {
  const files = { ...report.files, images };
  familyNetwork({
    [`GET /reports/${report.id}`]: () => ({ ...report, files, verdict }),
  });
  await renderApp(`/reports/${report.id}`, { locale: images.length ? "en" : "hi" });
  await screen.findByRole("heading", { name: verdict });
  expect(screen.queryByTestId("score-ring")).toBeNull();
  expect(screen.queryByText(messages.hi.report.summary.verdictHint)).toBeNull();
});

test("a dropped original leaves the failure message without a retry button", async () => {
  const error = "The sample report could not be read.";
  familyNetwork({
    [`GET /reports/${report.id}`]: () => ({ ...report, status: "failed", canRetry: false, error }),
  });
  await renderApp(`/reports/${report.id}`);

  await screen.findByText(error);
  expect(screen.queryByRole("button", { name: messages.en.report.readAgain })).toBeNull();
});

test.each(["failed", "pending"])(
  "a %s retry stays on the original report after navigation",
  async (state) => {
    const first = { ...report, status: "failed" };
    const second = {
      ...first,
      id: "00000000-0000-4000-8000-0000000000c2",
      error: "The sample report could not be read.",
    };
    familyNetwork({
      [`GET /reports/${first.id}`]: () => first,
      [`GET /reports/${second.id}`]: () => second,
      [`POST /reports/${first.id}/retry`]: state === "pending" ? never : () => problem(500),
    });
    const { navigate } = await renderApp(`/reports/${first.id}`);
    const retry = { name: messages.en.report.readAgain };
    await userEvent.click(await screen.findByRole("button", retry));
    if (state === "pending") {
      await waitFor(() =>
        expect(screen.getByRole("button", retry)).toHaveProperty("disabled", true),
      );
    } else {
      await screen.findByText(messages.en.common.requestFailed);
    }

    await navigate(`/reports/${second.id}`);
    await screen.findByText(second.error);
    expect(screen.queryByText(messages.en.common.requestFailed)).toBeNull();
    expect(screen.getByRole("button", retry)).toHaveProperty("disabled", false);
  },
);

test("a failed report skips the list of reports to link", async () => {
  const requests = familyNetwork({
    [`GET /reports/${report.id}`]: () => ({ ...report, status: "failed" }),
  });
  await renderApp(`/reports/${report.id}`);

  await screen.findByRole("button", { name: messages.en.report.readAgain }, { timeout: 10_000 });
  expect(requests.some(({ path }) => path.startsWith("/reports?"))).toBe(false);
  expect(requests.some(({ path }) => path.startsWith("/reports/siblings"))).toBe(false);
});

test("a processing report skips the list of reports to link", async () => {
  const requests = familyNetwork({
    [`GET /reports/${report.id}`]: () => ({ ...report, status: "processing" }),
  });
  await renderApp(`/reports/${report.id}`);

  await screen.findByText(messages.en.report.reading, {}, { timeout: 10_000 });
  expect(requests.some(({ path }) => path.split("?")[0] === "/reports")).toBe(false);
  expect(requests.some(({ path }) => path.startsWith("/reports/siblings"))).toBe(false);
});

test("deleting a report offline sends no DELETE, even after reconnect", async () => {
  const text = messages.en;
  const requests = familyNetwork({
    [`GET /reports/${report.id}`]: () => report,
  });
  const { onlineManager } = await renderApp(`/reports/${report.id}`);
  await userEvent.click(await screen.findByRole("button", { name: text.shell.moreActions }));
  await userEvent.click(await screen.findByRole("menuitem", { name: text.report.delete }));
  const dialog = within(
    await screen.findByRole("dialog", { name: text.report.deleteDialog.title }),
  );

  const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  onlineManager.setOnline(false);
  try {
    await userEvent.click(dialog.getByRole("button", { name: text.report.deleteDialog.confirm }));

    expect((await dialog.findByRole("alert")).textContent).toBe(text.common.requestFailed);
    expect(requests.filter(({ method }) => method === "DELETE")).toHaveLength(0);
    const cancel = dialog.getByRole("button", { name: text.report.deleteDialog.cancel });
    expect(cancel).toHaveProperty("disabled", false);
    await userEvent.click(cancel);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  } finally {
    onLine.mockRestore();
    await act(async () => onlineManager.setOnline(true));
  }
  expect(requests.filter(({ method }) => method === "DELETE")).toHaveLength(0);
});

test("the delete dialog shows a read conflict and retries the same report", async () => {
  const title = "We are reading this report";
  const path = `/reports/${report.id}`;
  let attempts = 0;
  const requests = familyNetwork({
    [`GET ${path}`]: () => ({ ...report, status: "processing" }),
    [`DELETE ${path}`]: () => {
      attempts++;
      return attempts === 1
        ? new Response(JSON.stringify({ title }), { status: 409 })
        : new Response(null, { status: 204 });
    },
  });
  await renderApp(path);

  const text = messages.en;
  await userEvent.click(await screen.findByRole("button", { name: text.shell.moreActions }));
  await userEvent.click(await screen.findByRole("menuitem", { name: text.report.delete }));
  const dialog = within(
    await screen.findByRole("dialog", { name: text.report.deleteDialog.title }),
  );
  const confirm = { name: text.report.deleteDialog.confirm };
  await userEvent.click(dialog.getByRole("button", confirm));
  expect((await dialog.findByRole("alert")).textContent).toBe(title);
  await userEvent.click(dialog.getByRole("button", confirm));
  await screen.findByRole("heading", { name: text.reports.list.title });
  const deletions = requests.filter(({ method }) => method === "DELETE");
  expect(deletions.map((request) => request.path)).toEqual([path, path]);
});

test.each([
  ["before", 204],
  ["before", 409],
  ["before", 408],
  ["after", 204],
  ["after", 409],
  ["after", 408],
] as const)("returns to a report %s its deletion settles (%s)", async (forward, status) => {
  const t = messages.en;
  const path = `/reports/${report.id}`;
  const otherId = "00000000-0000-4000-8000-0000000000c2";
  const otherPath = `/reports/${otherId}`;
  const otherTitle = "Second panel";
  const failure = "The first report could not be deleted.";
  let deleted = false;
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const requests = familyNetwork({
    [`GET ${path}`]: () => (deleted ? problem(404) : report),
    [`GET ${otherPath}`]: () => ({
      ...report,
      id: otherId,
      header: { ...report.header, title: otherTitle },
      links: [
        {
          id: "00000000-0000-4000-8000-0000000000d1",
          kind: "repeat",
          state: "confirmed",
          createdBy: "user",
          role: "later",
          other: { id: report.id, title: report.header.title, date: "2026-07-01" },
        },
      ],
    }),
    [`DELETE ${path}`]: async () => {
      await held;
      deleted = status === 204;
      return deleted ? new Response(null, { status }) : problem(status, failure);
    },
  });
  const deletions = () => requests.filter(({ method }) => method === "DELETE");
  const actions = { name: t.shell.moreActions };
  const deleteItem = { name: t.report.delete };
  const dialogName = { name: t.report.deleteDialog.title };
  const confirmName = { name: t.report.deleteDialog.confirm };

  await renderApp(otherPath);
  await userEvent.click(
    await screen.findByRole("link", { name: t.report.links.repeatOf(report.header.title) }),
  );
  const getStyle = window.getComputedStyle;
  const styles = vi.spyOn(window, "getComputedStyle").mockImplementation((element, pseudo) => {
    const style = getStyle(element, pseudo);
    if (element.getAttribute("data-slot") === "dialog-content") {
      Object.defineProperty(style, "animationName", {
        get: () => (element.getAttribute("data-state") === "closed" ? "exit" : "none"),
      });
    }
    return style;
  });
  try {
    await userEvent.click(await screen.findByRole("button", actions));
    await userEvent.click(await screen.findByRole("menuitem", deleteItem));
    const confirm = await screen.findByRole("button", confirmName);
    await userEvent.click(confirm);
    await waitFor(() => expect(deletions()).toHaveLength(1));

    history.back();
    await screen.findByText(otherTitle, { selector: "h1" });
    fireEvent.click(confirm);
    expect(deletions().map(({ path }) => path)).toEqual([path]);
    expect(screen.queryByRole("dialog", dialogName)).toBeNull();

    await userEvent.click(screen.getByRole("button", actions));
    const item = await screen.findByRole("menuitem", deleteItem);
    expect(item.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(item);
    expect(screen.queryByRole("dialog", dialogName)).toBeNull();
    await userEvent.keyboard("{Escape}");

    if (forward === "before") {
      history.forward();
      const dialog = within(await screen.findByRole("dialog", dialogName));
      expect(dialog.getByRole("button", { name: t.report.deleteDialog.deleting })).toHaveProperty(
        "disabled",
        true,
      );
    }

    release();
    if (status === 204) {
      await screen.findByText(t.report.deleted);
    } else {
      const mutations = queryClient.getMutationCache();
      await waitFor(() => expect(mutations.getAll().at(-1)?.state.error?.message).toBe(failure));
    }

    if (forward === "after") {
      expect(location.pathname).toBe(otherPath);
      expect(screen.getByRole("heading", { name: otherTitle })).toBeTruthy();
      expect(screen.queryByRole("dialog", dialogName)).toBeNull();
      expect(screen.queryByText(failure)).toBeNull();
      expect(screen.queryByText(t.report.deleteUncertain)).toBeNull();
      history.forward();
    }

    if (status === 204) {
      const name = forward === "before" ? t.reports.list.title : t.shell.notFound.title;
      await screen.findByRole("heading", { name });
    } else if (status === 408) {
      await screen.findByRole("heading", { name: t.report.deleteUncertain });
    } else if (forward === "before") {
      const dialog = within(await screen.findByRole("dialog", dialogName));
      expect((await dialog.findByRole("alert")).textContent).toBe(failure);
      expect(dialog.getByRole("button", confirmName)).toHaveProperty("disabled", false);
    } else {
      await screen.findByRole("heading", { name: report.header.title });
      expect(screen.queryByRole("dialog", dialogName)).toBeNull();
      expect(screen.queryByText(failure)).toBeNull();
    }
    expect(deletions().map(({ path }) => path)).toEqual([path]);
  } finally {
    styles.mockRestore();
    release();
  }
});

test("an uncertain deletion shows the reports link during and after a failed refresh", async () => {
  const t = messages.en;
  const path = `/reports/${report.id}`;
  const key = ["reports", report.id];
  const failure = () => new Response(JSON.stringify({ title: "Request failed" }), { status: 500 });
  let deleting = false;
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const requests = familyNetwork({
    [`GET ${path}`]: () =>
      deleting ? held.then(failure) : new Response(JSON.stringify(report), { status: 200 }),
    [`DELETE ${path}`]: () => {
      deleting = true;
      return failure();
    },
  });
  await renderApp(path);
  await screen.findByRole("heading", { name: report.header.title });
  await userEvent.click(await screen.findByRole("button", { name: t.shell.moreActions }));
  await userEvent.click(await screen.findByRole("menuitem", { name: t.report.delete }));
  await userEvent.click(await screen.findByRole("button", { name: t.report.deleteDialog.confirm }));

  try {
    const error = await screen.findByRole("heading", { name: t.report.deleteUncertain });
    const next = within(error.closest("section")!).getByRole("link", { name: t.shell.nav.reports });
    expect(next.getAttribute("href")).toBe("/reports");
    expect(screen.queryByText(report.header.title)).toBeNull();
    expect(queryClient.getQueryState(key)).toMatchObject({
      fetchStatus: "fetching",
      data: undefined,
    });
  } finally {
    release();
  }

  await waitFor(() => expect(queryClient.getQueryState(key)?.error).toMatchObject({ status: 500 }));
  expect(screen.getByRole("heading", { name: t.report.deleteUncertain })).toBeTruthy();
  expect(screen.queryByTestId("report-done")).toBeNull();
  expect(requests.filter(({ method }) => method === "DELETE")).toHaveLength(1);
});

test("an uncertain deletion shows the reports link after a successful refresh", async () => {
  const t = messages.en;
  const path = `/reports/${report.id}`;
  const key = ["reports", report.id];
  let deleting = false;
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  familyNetwork({
    [`GET ${path}`]: async () => {
      if (deleting) await held;
      return new Response(JSON.stringify(report), { status: 200 });
    },
    [`DELETE ${path}`]: () => {
      deleting = true;
      return problem(500);
    },
  });
  await renderApp(path);
  await userEvent.click(await screen.findByRole("button", { name: t.shell.moreActions }));
  await userEvent.click(await screen.findByRole("menuitem", { name: t.report.delete }));
  try {
    await userEvent.click(
      await screen.findByRole("button", { name: t.report.deleteDialog.confirm }),
    );
    await screen.findByRole("heading", { name: t.report.deleteUncertain });
    expect(queryClient.getQueryData(key)).toBeUndefined();
  } finally {
    await act(async () => release());
  }
  await waitFor(() => expect(queryClient.getQueryData(key)).toEqual(report));
  const error = screen.getByRole("heading", { name: t.report.deleteUncertain });
  const next = within(error.closest("section")!).getByRole("link", { name: t.shell.nav.reports });
  expect(next.getAttribute("href")).toBe("/reports");
});

test("confirmed deletion goes back to reports without showing a missing report", async () => {
  const t = messages.en;
  const path = `/reports/${report.id}`;
  const key = ["reports", report.id];
  let deleted = false;
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  familyNetwork({
    [`GET ${path}`]: () =>
      deleted
        ? new Response(JSON.stringify({ title: "Report missing" }), { status: 404 })
        : new Response(JSON.stringify(report), { status: 200 }),
    [`DELETE ${path}`]: () => {
      deleted = true;
      return held.then(() => new Response(null, { status: 204 }));
    },
  });
  await renderApp(path);
  await userEvent.click(await screen.findByRole("button", { name: t.shell.moreActions }));
  await userEvent.click(await screen.findByRole("menuitem", { name: t.report.delete }));
  const flashes: Element[] = [];
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node instanceof Element && node.matches('[data-testid="route-message"]')) {
          flashes.push(node);
        }
      }
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
  try {
    await userEvent.click(
      await screen.findByRole("button", { name: t.report.deleteDialog.confirm }),
    );
    await waitFor(() => expect(deleted).toBe(true));
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: key, exact: true });
    });
    expect(queryClient.getQueryState(key)?.error).toMatchObject({ status: 404 });
    expect(screen.queryByTestId("route-message")).toBeNull();
    release();
    await screen.findByRole("heading", { name: t.reports.list.title });
    await screen.findByText(t.report.deleted);
    expect(flashes).toHaveLength(0);
    expect(screen.queryByTestId("route-message")).toBeNull();
  } finally {
    release();
    observer.disconnect();
  }
});

test("the delete dialog shows the saved chat notice when the assistant is on", async () => {
  network(meOn);
  await renderApp(`/reports/${report.id}`);
  const text = messages.en;
  const { title, description, savedAnswers } = text.report.deleteDialog;

  await userEvent.click(await screen.findByRole("button", { name: text.shell.moreActions }));
  await userEvent.click(await screen.findByRole("menuitem", { name: text.report.delete }));
  const dialog = await screen.findByRole("dialog", {
    name: title,
    description: `${description} ${savedAnswers}`,
  });
  expect(dialog.contains(screen.getByText(savedAnswers))).toBe(true);
});

test("the delete dialog omits the saved chat notice when the assistant is off", async () => {
  network(me);
  await renderApp(`/reports/${report.id}`);
  const text = messages.en;
  const { title, description, savedAnswers } = text.report.deleteDialog;

  await userEvent.click(await screen.findByRole("button", { name: text.shell.moreActions }));
  await userEvent.click(await screen.findByRole("menuitem", { name: text.report.delete }));
  expect(await screen.findByRole("dialog", { name: title, description })).toBeTruthy();
  expect(screen.queryByText(savedAnswers)).toBeNull();
});

describe.each([
  {
    locale: "en",
    uploaded: "Uploaded on 1 Jun 2026",
    uploadDay: "1 Jun 2026",
    collected: "2 Jun 2026",
    printed: "30 May 2026",
  },
  {
    locale: "hi",
    uploaded: "1 जून 2026 को अपलोड किया गया",
    uploadDay: "1 जून 2026",
    collected: "2 जून 2026",
    printed: "30 मई 2026",
  },
] as const)("Family, Home and report dates in $locale", (labels) => {
  const sources = ["upload", "collection", "old API", "no printed date"];

  test.each(sources)("shows the %s date", async (source) => {
    const { locale, uploaded, uploadDay, collected, printed } = labels;
    const collectedAt = source === "collection" ? "2026-06-02" : null;
    const reportedAt = source === "no printed date" ? null : "2026-05-30";
    const date = collectedAt ?? "2026-06-01";
    const detail = {
      ...report,
      profileId: selfProfile.id,
      createdAt: "2026-06-01T23:30:00Z",
      header: { ...report.header, titleEdited: true, collectedAt, reportedAt },
      labs: [],
    };
    const latest = { id: detail.id, score: null, tier: null, riskCount: 0 };
    const reply = (body: object) => new Response(JSON.stringify(body), { status: 200 });
    familyNetwork({
      "GET /dashboard": () =>
        reply({
          latest: {
            ...latest,
            date,
            ...(source !== "old API" && { collectedAt }),
            coverage: null,
            counts: { optimal: 0, watch: 0, risk: 0 },
            deltaSincePrevious: null,
          },
          newSince: [],
          attention: [],
          patterns: [],
          retests: [],
          recent: [],
          processingCount: 0,
        }),
      "GET /dashboard/family": () =>
        reply([
          {
            ...selfProfile,
            latest: {
              ...latest,
              date: collectedAt ?? reportedAt ?? date,
              ...(source === "no printed date" && { uploaded: true }),
            },
            typicalGapDays: null,
          },
          { ...memberProfile, latest: null, typicalGapDays: null },
        ]),
      [`GET /profiles/${selfProfile.id}/episodes`]: () => reply({ episodes: [], proposal: null }),
      [`GET /reports/${report.id}`]: () => reply(detail),
    });
    await renderApp("/", { locale });

    const [row] = await screen.findAllByTestId("family-row");
    expect(row!.textContent).toContain(collectedAt ? collected : reportedAt ? printed : uploaded);
    const reportDate = collectedAt ? collected : uploaded;
    const lead = messages[locale].dashboard.lead.latest;
    expect(screen.getByText(lead(source === "old API" ? uploadDay : reportDate))).toBeTruthy();
    if (source === "old API") {
      expect(screen.queryByText(uploaded, { exact: false })).toBeNull();
    }
    await userEvent.click(await screen.findByTestId("latest-report-link"));
    expect(await screen.findByText(reportDate)).toBeTruthy();
  });
});

describe.each(["en", "hi"] as const)("the report header in %s", (locale) => {
  const t = messages[locale].assistant;

  test("a done report offers Ask about this report while the assistant is on", async () => {
    network(meOn);
    await renderApp(`/reports/${report.id}`, { locale });

    const link = await screen.findByRole("link", { name: t.askReport });
    expect(link.getAttribute("href")).toBe(`/ask?report=${report.id}`);
  });

  test("the header has no ask link while the assistant is off", async () => {
    network(me);
    await renderApp(`/reports/${report.id}`, { locale });

    expect(await screen.findByRole("link", { name: messages[locale].report.compare })).toBeTruthy();
    expect(screen.queryByRole("link", { name: t.askReport })).toBeNull();
  });

  test("delete is only in the more actions menu, and opens the confirm dialog", async () => {
    network(me);
    await renderApp(`/reports/${report.id}`, { locale });
    const text = messages[locale];

    const more = await screen.findByRole("button", { name: text.shell.moreActions });
    expect(screen.getByRole("button", { name: text.reports.share.button })).toBeTruthy();
    expect(screen.getByRole("link", { name: text.report.export })).toBeTruthy();
    expect(screen.queryByRole("button", { name: text.report.delete })).toBeNull();

    await userEvent.click(more);
    await userEvent.click(await screen.findByRole("menuitem", { name: text.report.delete }));

    expect(
      await screen.findByRole("dialog", { name: text.report.deleteDialog.title }),
    ).toBeTruthy();
  });
});

test("asking about a family family member's report switches to that profile and opens its chat", async () => {
  const requests = network(meOn);
  await renderApp(`/reports/${report.id}`);

  await userEvent.click(
    await screen.findByRole("link", { name: messages.en.assistant.askReport }, { timeout: 10_000 }),
  );

  expect(
    await screen.findByRole(
      "heading",
      { name: messages.en.assistant.titleFor("Ravi Rao") },
      { timeout: 10_000 },
    ),
  ).toBeTruthy();
  await waitFor(() =>
    expect(requests.some(({ path }) => path === `/profiles/${memberProfile.id}/questions`)).toBe(
      true,
    ),
  );
  expect(requests.some(({ path }) => path === `/profiles/${selfProfile.id}/questions`)).toBe(false);
});

test("opening a family family member's report makes that memberProfile the active profile", async () => {
  network(me);
  await renderApp(`/reports/${report.id}`);

  await waitFor(() => expect(switcherText()).toContain(memberProfile.name), { timeout: 10_000 });
});

test("switching profile on a family family member's report opens the new profile's reports", async () => {
  network(me);
  await renderApp(`/reports/${report.id}`);
  await waitFor(() => expect(switcherText()).toContain(memberProfile.name), { timeout: 10_000 });

  await switchProfile(/Asha Rao/);

  await waitFor(() => expect(window.location.pathname).toBe("/reports"));
  expect(switcherText()).toContain(selfProfile.name);
});

test("a fold the reader opens stays open the next time a report renders", async () => {
  network(me);
  await renderApp(`/reports/${report.id}`);
  const title = () =>
    screen.findByRole("heading", { name: messages.en.report.note.label }, { timeout: 10_000 });
  const fold = async () => (await title()).closest("details");

  expect((await fold())?.open).toBe(false);
  await userEvent.click(await title());
  await waitFor(async () => expect((await fold())?.open).toBe(true));

  cleanup();
  await renderApp(`/reports/${report.id}`);
  expect((await fold())?.open).toBe(true);
});

test("a marker filter keeps each matching group mounted and opens it, so no group flashes out and back", async () => {
  const row = (markerKey: string, name: string, status: "risk" | "watch" | "optimal") => ({
    markerKey,
    name,
    shortName: null,
    description: "",
    value: 1,
    valueText: null,
    printed: null,
    equation: null,
    unit: "mg/dL",
    precision: 0,
    status,
    deviation: null,
    labRange: null,
    calibratedRange: null,
    labName: "Made-up Labs B",
  });
  fakeNetwork({
    "GET /me": () => me,
    "GET /profiles": () => [selfProfile, memberProfile],
    [`GET /reports/${report.id}`]: () => ({
      ...report,
      categories: [
        {
          key: "heart",
          label: "Heart",
          labNames: [],
          markers: [
            row("homocysteine", "Homocysteine", "risk"),
            row("hs_crp", "High-sensitivity CRP", "watch"),
          ],
        },
        {
          key: "kidney",
          label: "Kidney",
          labNames: [],
          markers: [row("creatinine", "Creatinine", "optimal")],
        },
      ],
    }),
    "GET /reports/siblings": () => ({ items: [] }),
  });
  await renderApp(`/reports/${report.id}`);
  const group = async () =>
    (await screen.findByRole("heading", { name: /^Heart/ }, { timeout: 10_000 })).closest(
      "details",
    );
  const before = await group();
  expect(before?.open).toBe(false);

  await userEvent.click(screen.getByTestId("marker-filter-risk"));
  await waitFor(() => expect(screen.queryByRole("heading", { name: /^Kidney/ })).toBeNull());
  expect(await group()).toBe(before);
  expect(before?.open).toBe(true);
  expect(screen.getByTestId("marker-filter-risk").getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByTestId("marker-filter-all").getAttribute("aria-pressed")).toBe("false");

  before!.open = false;
  await userEvent.click(screen.getByTestId("marker-filter-watch"));
  await waitFor(() => expect(before?.open).toBe(true));
  expect(await group()).toBe(before);
});

const rename = messages.en.report.rename;
const moreActions = { name: messages.en.shell.moreActions };

async function openRename() {
  const button = await screen.findByRole("button", moreActions, { timeout: 10_000 });
  await userEvent.click(button);
  await userEvent.click(await screen.findByRole("menuitem", { name: rename.open }));
  return (await screen.findByRole("textbox", { name: rename.label })) as HTMLInputElement;
}

test("Rename sits in the more actions menu and opens the title field", async () => {
  network(me);
  await renderApp(`/reports/${report.id}`);
  const field = await openRename();
  expect(field.value).toBe("Blood panel");
  await waitFor(() => expect(document.activeElement).toBe(field));
});

async function editTitle(save: () => object) {
  familyNetwork({
    [`GET /reports/${report.id}`]: () => report,
    [`PUT /reports/${report.id}/title`]: save,
  });
  await renderApp(`/reports/${report.id}`);
  const field = await openRename();
  await userEvent.clear(field);
  await userEvent.type(field, "August panel");
}

test("a failed rename keeps the draft and shows an alert in the form until retry", async () => {
  let first = true;
  await editTitle(() => {
    if (!first) return { title: "August panel", titleEdited: true };
    first = false;
    return problem(500);
  });
  await userEvent.click(screen.getByRole("button", { name: rename.save }));
  const alert = await screen.findByText(rename.saveError);
  const field = screen.getByRole("textbox", { name: rename.label }) as HTMLInputElement;
  expect(field.value).toBe("August panel");
  expect(alert.getAttribute("role")).toBe("alert");
  expect(field.form?.contains(alert)).toBe(true);

  await userEvent.click(screen.getByRole("button", { name: rename.save }));
  await screen.findByRole("heading", { level: 1, name: "August panel" });
  expect(screen.queryByText(rename.saveError)).toBeNull();
});

test("the title stays open until save succeeds and focus returns to More actions", async () => {
  let finish = () => {};
  const pending = new Promise<object>((resolve) => {
    finish = () => resolve({ title: "August panel", titleEdited: true });
  });
  await editTitle(() => pending);
  await userEvent.click(screen.getByRole("button", { name: rename.save }));
  expect(screen.getByDisplayValue("August panel")).toBeTruthy();
  finish();
  await screen.findByRole("heading", { level: 1, name: "August panel" });
  await waitFor(() => expect(screen.queryByRole("textbox", { name: rename.label })).toBeNull());
  expect(document.activeElement).toBe(screen.getByRole("button", moreActions));
});

test("Cancel clears the error and draft and returns focus to More actions", async () => {
  await editTitle(() => problem(500));
  await userEvent.click(screen.getByRole("button", { name: rename.save }));
  await screen.findByText(rename.saveError);
  await userEvent.click(screen.getByRole("button", { name: rename.cancel }));
  expect(screen.queryByRole("textbox", { name: rename.label })).toBeNull();
  expect(screen.queryByText(rename.saveError)).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole("button", moreActions));
  expect((await openRename()).value).toBe(report.header.title);
  expect(screen.queryByText(rename.saveError)).toBeNull();
});

test("a pending save that fails after Cancel and Rename shows the error in the form", async () => {
  let fail = () => {};
  const pending = new Promise<Response>((resolve) => {
    fail = () => resolve(problem(500));
  });
  await editTitle(() => pending);
  await userEvent.click(screen.getByRole("button", { name: rename.save }));
  await userEvent.click(screen.getByRole("button", { name: rename.cancel }));
  const field = await openRename();
  fail();
  const alert = await screen.findByText(rename.saveError);
  expect(field.form?.contains(alert)).toBe(true);
});

test("a failed title restore keeps the form open with an alert", async () => {
  familyNetwork({
    [`GET /reports/${report.id}`]: () => ({
      ...report,
      header: { ...report.header, titleEdited: true },
    }),
    [`PUT /reports/${report.id}/title`]: () => problem(500),
  });
  await renderApp(`/reports/${report.id}`);
  const field = await openRename();
  await userEvent.click(screen.getByRole("button", { name: rename.restore }));
  const alert = await screen.findByText(rename.saveError);
  expect(alert.getAttribute("role")).toBe("alert");
  expect(field.form?.contains(alert)).toBe(true);
});

test("Findings shows its first 2 cards in the sections list, and Show all reveals the rest", async () => {
  const finding = (index: number) => ({
    kind: "change",
    severity: "watch",
    title: `Marker ${index} worsening`,
    body: `Marker ${index} rose by ${index}.5 mg/dL.`,
    citedKeys: [],
    citedStudyIds: [],
    sequence: null,
  });
  fakeNetwork({
    "GET /me": () => me,
    "GET /profiles": () => [selfProfile, memberProfile],
    [`GET /reports/${report.id}`]: () => ({ ...report, findings: [1, 2, 3, 4].map(finding) }),
    "GET /reports/siblings": () => ({ items: [] }),
  });
  await renderApp(`/reports/${report.id}`);
  const sections = await screen.findByRole(
    "region",
    { name: messages.en.report.sections.nav },
    { timeout: 10_000 },
  );

  expect(screen.queryByRole("navigation", { name: messages.en.report.sections.nav })).toBeNull();
  expect(screen.getAllByRole("heading", { name: /^Marker \d worsening$/ })).toHaveLength(2);
  expect(sections.contains(screen.getByRole("heading", { name: "Marker 1 worsening" }))).toBe(true);

  await userEvent.click(screen.getByRole("button", { name: messages.en.common.showAll(4) }));

  expect(screen.getAllByRole("heading", { name: /^Marker \d worsening$/ })).toHaveLength(4);
  expect(screen.queryByRole("button", { name: messages.en.common.showAll(4) })).toBeNull();
});

test("the fold titles sit as level 3 headings under the Report sections heading", async () => {
  network(me);
  await renderApp(`/reports/${report.id}`);

  expect(
    await screen.findByRole(
      "heading",
      { level: 2, name: messages.en.report.sections.nav },
      { timeout: 10_000 },
    ),
  ).toBeTruthy();
  expect(
    screen.getByRole("heading", { level: 3, name: messages.en.report.note.label }),
  ).toBeTruthy();
});

test("the picker loads 30 siblings once and lists only eligible reports in order", async () => {
  const newer = {
    id: "00000000-0000-4000-8000-0000000000c2",
    status: "done",
    title: "Thyroid panel",
    collectedAt: "2026-07-01",
    createdAt: "2026-07-02T12:00:00.000Z",
  };
  const older = {
    id: "00000000-0000-4000-8000-0000000000c3",
    status: "done",
    title: "Lipid panel",
    collectedAt: "2026-06-01",
    createdAt: "2026-06-02T12:00:00.000Z",
  };
  const linked = { ...newer, id: "00000000-0000-4000-8000-0000000000c4", title: "Iron panel" };
  const link = {
    id: "00000000-0000-4000-8000-0000000000d1",
    kind: "repeat",
    state: "confirmed",
    createdBy: "user",
    role: "later",
    other: { id: linked.id, title: linked.title, date: linked.collectedAt },
  };
  const items = [
    { ...newer, id: report.id, title: report.header.title },
    newer,
    linked,
    ...Array.from({ length: 26 }, (_, i) => ({ ...older, id: String(i), status: "failed" })),
    older,
  ];
  const requests = familyNetwork({
    [`GET /reports/${report.id}`]: () => ({ ...report, links: [link] }),
    "GET /reports/siblings": () => ({ items }),
  });
  await renderApp(`/reports/${report.id}`);
  const text = messages.en.report.links;

  await userEvent.click(await screen.findByRole("combobox", { name: text.otherReport }));

  const first = await screen.findByRole("option", { name: newer.title });
  const second = await screen.findByRole("option", { name: older.title });
  expect(screen.getAllByRole("option")).toEqual([first, second]);
  expect(requests.filter(({ path }) => path.startsWith("/reports/siblings"))).toEqual([
    expect.objectContaining({
      method: "GET",
      path: `/reports/siblings?profileId=${report.profileId}`,
    }),
  ]);
  expect(requests.some(({ path }) => path.startsWith("/reports?"))).toBe(false);
});

test("the link picker shows upload dates for two siblings with the same title", async () => {
  const sibling = {
    id: "00000000-0000-4000-8000-0000000000c2",
    status: "done",
    title: "Thyroid panel",
    collectedAt: "2026-07-01",
    createdAt: "2026-07-03T12:00:00Z",
  };
  const items = [
    sibling,
    { ...sibling, id: "00000000-0000-4000-8000-0000000000c3", createdAt: "2026-07-02T12:00:00Z" },
  ];
  familyNetwork({
    [`GET /reports/${report.id}`]: () => report,
    "GET /reports/siblings": () => ({ items }),
  });
  await renderApp(`/reports/${report.id}`);
  const name = messages.en.report.links.otherReport;
  await userEvent.click(await screen.findByRole("combobox", { name }));

  const options = await screen.findAllByRole("option");
  expect(options.map((option) => option.textContent)).toEqual([
    "Thyroid panel, 3 Jul 2026",
    "Thyroid panel, 2 Jul 2026",
  ]);
});

test("the third report keeps its number when the second is already linked", async () => {
  const sibling = {
    status: "done",
    title: "Thyroid panel",
    collectedAt: "2026-07-01",
  };
  const upload = (id: string, minute: string) => ({
    ...sibling,
    id: `00000000-0000-4000-8000-0000000000${id}`,
    createdAt: `2026-07-03T12:${minute}:00Z`,
  });
  const linked = upload("c3", "01");
  const items = [upload("c4", "02"), linked, upload("c2", "00")];
  const link = {
    id: "00000000-0000-4000-8000-0000000000d1",
    kind: "repeat",
    state: "confirmed",
    createdBy: "user",
    role: "later",
    other: { id: linked.id, title: linked.title, date: linked.collectedAt },
  };
  familyNetwork({
    [`GET /reports/${report.id}`]: () => ({ ...report, links: [link] }),
    "GET /reports/siblings": () => ({ items }),
  });
  await renderApp(`/reports/${report.id}`);
  const name = messages.en.report.links.otherReport;
  await userEvent.click(await screen.findByRole("combobox", { name }));

  const options = await screen.findAllByRole("option");
  expect(options.map((option) => option.textContent)).toEqual([
    "Thyroid panel, 3 Jul 2026 (3)",
    "Thyroid panel, 3 Jul 2026",
  ]);
});

test("an open title field closes when the reader moves to another report", async () => {
  const otherId = "00000000-0000-4000-8000-0000000000c2";
  fakeNetwork({
    "GET /me": () => me,
    "GET /profiles": () => [selfProfile, memberProfile],
    [`GET /reports/${report.id}`]: () => ({
      ...report,
      links: [
        {
          id: "00000000-0000-4000-8000-0000000000d1",
          kind: "repeat",
          state: "confirmed",
          createdBy: "user",
          role: "later",
          other: { id: otherId, title: "Second panel", date: "2026-07-01" },
        },
      ],
    }),
    [`GET /reports/${otherId}`]: () => ({
      ...report,
      id: otherId,
      header: { ...report.header, title: "Second panel" },
    }),
    "GET /reports/siblings": () => ({ items: [] }),
  });
  const { navigate } = await renderApp(`/reports/${report.id}`);
  const text = messages.en.report;

  await userEvent.click(
    await screen.findByRole("button", { name: messages.en.shell.moreActions }, { timeout: 10_000 }),
  );
  await userEvent.click(await screen.findByRole("menuitem", { name: text.rename.open }));
  expect(await screen.findByRole("textbox", { name: text.rename.label })).toBeTruthy();

  await userEvent.click(
    await screen.findByRole("link", { name: text.links.repeatOf("Second panel") }),
  );

  expect(
    await screen.findByRole("heading", { level: 1, name: "Second panel" }, { timeout: 10_000 }),
  ).toBeTruthy();
  expect(screen.queryByRole("textbox", { name: text.rename.label })).toBeNull();

  await navigate(`/reports/${report.id}`);
  await screen.findByRole("heading", { level: 1, name: report.header.title });
  expect(screen.queryByRole("textbox", { name: text.rename.label })).toBeNull();
});

describe("loading reports for the link picker", () => {
  const text = messages.en.report.links;
  const loadError = "We could not load all your reports.";
  const retry = { name: messages.en.common.retry };
  const otherSections = {
    [`GET /reports/${report.id}/share`]: () => [],
    [`GET /profiles/${report.profileId}/episodes`]: () => ({ episodes: [] }),
  };
  const picker = { name: text.otherReport };
  const newer = {
    id: "00000000-0000-4000-8000-0000000000c2",
    status: "done",
    title: "Thyroid panel",
  };
  const older = {
    id: "00000000-0000-4000-8000-0000000000c3",
    status: "done",
    title: "Lipid panel",
  };
  const link = {
    id: "00000000-0000-4000-8000-0000000000d1",
    kind: "repeat",
    state: "confirmed",
    createdBy: "user",
    role: "later",
    other: { id: newer.id, title: newer.title, date: "2026-07-01" },
  };

  async function failLink() {
    let dismissed = false;
    let olderDismissed = false;
    const olderLink = { ...link, id: "00000000-0000-4000-8000-0000000000d2", role: "earlier" };
    const other = { id: report.id, title: report.header.title, date: report.header.collectedAt };
    familyNetwork({
      ...otherSections,
      [`GET /reports/${report.id}`]: () => (dismissed ? report : { ...report, links: [link] }),
      [`GET /reports/${newer.id}`]: () => ({
        ...report,
        id: newer.id,
        header: { ...report.header, title: newer.title },
        links: [{ ...link, role: "earlier", other }],
      }),
      [`GET /reports/${newer.id}/share`]: () => [],
      [`GET /reports/${older.id}`]: () => ({
        ...report,
        id: older.id,
        header: { ...report.header, title: older.title },
        links: olderDismissed ? [] : [olderLink],
      }),
      [`GET /reports/${older.id}/share`]: () => [],
      "GET /reports/siblings": () => ({ items: [older] }),
      [`POST /reports/${report.id}/links`]: () => problem(500),
      [`PATCH /reports/${report.id}/links/${link.id}`]: () => {
        dismissed = true;
        return { ...link, state: "dismissed" };
      },
      [`PATCH /reports/${older.id}/links/${olderLink.id}`]: () => {
        olderDismissed = true;
        return { ...olderLink, state: "dismissed" };
      },
    });
    const { navigate } = await renderApp(`/reports/${report.id}`);
    await userEvent.click(await screen.findByRole("combobox", picker, { timeout: 10_000 }));
    await userEvent.click(await screen.findByRole("option", { name: older.title }));
    await userEvent.click(screen.getByRole("button", { name: text.add }));
    expect((await screen.findByRole("alert")).textContent).toBe(text.failed);
    return navigate;
  }

  async function dismissLink(name: string) {
    await screen.findByRole("link", { name });
    await userEvent.click(screen.getByRole("button", { name: text.dismiss }));
    await waitFor(() => expect(screen.queryByRole("link", { name })).toBeNull());
  }

  test("dismissing another link clears the error from a failed link", async () => {
    await failLink();
    await dismissLink(text.repeatOf(newer.title));
    expect(screen.queryByText(text.failed)).toBeNull();
  });

  test("dismissing a link on another report does not bring back a cleared error", async () => {
    const navigate = await failLink();
    await dismissLink(text.repeatOf(newer.title));
    expect(screen.queryByText(text.failed)).toBeNull();

    await navigate(`/reports/${older.id}`);
    await dismissLink(text.repeatedIn(newer.title));

    await navigate(`/reports/${report.id}`);
    await screen.findByRole("heading", { level: 1, name: report.header.title });
    await screen.findByRole("combobox", picker);
    expect(screen.queryByText(text.failed)).toBeNull();
  });

  test("opening a linked report leaves the link error on the original report", async () => {
    await failLink();
    await userEvent.click(screen.getByRole("link", { name: text.repeatOf(newer.title) }));
    const back = await screen.findByRole("link", { name: text.repeatedIn(report.header.title) });
    expect(screen.queryByText(text.failed)).toBeNull();

    await userEvent.click(back);
    await screen.findByRole("heading", { level: 1, name: report.header.title });
    expect((await screen.findByRole("alert")).textContent).toBe(text.failed);
  });

  async function openLinks() {
    await renderApp(`/reports/${report.id}`);
    await userEvent.click(
      await screen.findByRole("heading", { name: text.title }, { timeout: 10_000 }),
    );
    expect(await screen.findByText(loadError)).toBeTruthy();
    expect(screen.getByRole("button", retry)).toBeTruthy();
  }

  test("retry replaces the load error with the available reports", async () => {
    let available = false;
    familyNetwork({
      ...otherSections,
      [`GET /reports/${report.id}`]: () => report,
      "GET /reports/siblings": () =>
        available ? { items: [newer, older] } : new Response(null, { status: 500 }),
    });
    await openLinks();
    expect(screen.queryByRole("combobox", picker)).toBeNull();

    available = true;
    await userEvent.click(screen.getByRole("button", retry));
    await waitFor(() => expect(screen.queryByText(loadError)).toBeNull());
    expect(screen.queryByRole("button", retry)).toBeNull();
    await userEvent.click(screen.getByRole("combobox", picker));
    expect(await screen.findByRole("option", { name: older.title })).toBeTruthy();
    expect(screen.getByRole("option", { name: newer.title })).toBeTruthy();
  });

  test("the links section offers retry without a picker when loading siblings fails", async () => {
    familyNetwork({
      ...otherSections,
      [`GET /reports/${report.id}`]: () => report,
      "GET /reports/siblings": () => new Response(null, { status: 500 }),
    });
    await openLinks();
    expect(screen.queryByRole("combobox", picker)).toBeNull();
  });

  test("the links section and error stay visible during retry", async () => {
    let startRetry!: () => void;
    const started = new Promise<void>((resolve) => {
      startRetry = resolve;
    });
    let retrying = false;
    familyNetwork({
      ...otherSections,
      [`GET /reports/${report.id}`]: () => report,
      "GET /reports/siblings": () =>
        retrying ? new Promise<never>(() => startRetry()) : new Response(null, { status: 500 }),
    });
    await openLinks();

    retrying = true;
    await userEvent.click(screen.getByRole("button", retry));
    await act(async () => {
      await started;
      await new Promise<number>((resolve) => {
        requestAnimationFrame(resolve);
      });
    });
    expect(screen.getByRole("heading", { name: text.title })).toBeTruthy();
    expect(screen.getByText(loadError)).toBeTruthy();
    expect(screen.getByRole("button", retry)).toBeTruthy();
  });

  test("an existing link stays visible alongside the load error and retry button", async () => {
    familyNetwork({
      ...otherSections,
      [`GET /reports/${report.id}`]: () => ({ ...report, links: [link] }),
      "GET /reports/siblings": () => new Response(null, { status: 500 }),
    });
    await renderApp(`/reports/${report.id}`);
    expect(await screen.findByText(loadError, {}, { timeout: 10_000 })).toBeTruthy();
    expect(screen.getByRole("link", { name: text.repeatOf(newer.title) })).toBeTruthy();
    expect(screen.getByRole("button", retry)).toBeTruthy();
  });
});

test("a missing report shows the not-found page without a retry button", async () => {
  familyNetwork({ [`GET /reports/${report.id}`]: () => problem(404) });
  await renderApp(`/reports/${report.id}`);
  await screen.findByRole("heading", { name: messages.en.shell.notFound.title });
  expect(screen.getByRole("link", { name: messages.en.shell.notFound.home })).toBeTruthy();
  expect(screen.queryByRole("button", { name: messages.en.common.retry })).toBeNull();
});

test.each([200, 500, "network", 401] as const)(
  "a token swap retries the report once and keeps the draft unless refused (%s)",
  async (status) => {
    const path = `/reports/${report.id}`;
    let refreshing = false;
    let attempts = 0;
    familyNetwork({
      [`GET ${path}`]: () => {
        if (!refreshing) return report;
        attempts++;
        if (attempts === 1 || status === 401) {
          const key = "sb-localhost-auth-token";
          const session = JSON.parse(localStorage.getItem(key) ?? "null");
          const token = attempts === 1 ? "new" : "latest";
          localStorage.setItem(key, JSON.stringify({ ...session, access_token: token }));
          return problem(401);
        }
        if (status === "network") throw new TypeError("Failed to fetch");
        return status === 200 ? report : problem(status);
      },
    });
    await renderApp(path);
    const name = messages.en.report.note.label;
    await userEvent.click(await screen.findByRole("heading", { name }));
    await userEvent.type(await screen.findByRole("textbox", { name }), "Bring the earlier panel");
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));

    refreshing = true;
    const queryKey = ["reports", report.id];
    await act(async () => {
      await queryClient.refetchQueries({ queryKey, exact: true });
      await new Promise((resolve) => setTimeout(resolve));
    });
    expect(attempts).toBe(2);
    if (status === 401) {
      await screen.findByRole("heading", { level: 1, name: messages.en.report.loadError });
      expect(queryClient.getQueryData(queryKey)).toBeUndefined();
      expect(screen.queryByDisplayValue("Bring the earlier panel")).toBeNull();
      expect(screen.queryByText(report.header.title)).toBeNull();
      return;
    }
    expect(queryClient.getQueryState(queryKey)?.status).toBe(status === 200 ? "success" : "error");
    expect(screen.getByRole("heading", { name: report.header.title })).toBeTruthy();
    expect(screen.getByDisplayValue("Bring the earlier panel")).toBeTruthy();
  },
);

test("a failed refresh keeps the loaded report and visit note draft", async () => {
  let failed = false;
  familyNetwork({ [`GET /reports/${report.id}`]: () => (failed ? problem(500) : report) });
  await renderApp(`/reports/${report.id}`);
  const name = messages.en.report.note.label;
  await userEvent.click(await screen.findByRole("heading", { name }));
  await userEvent.type(await screen.findByRole("textbox", { name }), "Bring the earlier panel");

  failed = true;
  const queryKey = ["reports", report.id];
  await act(async () => {
    await queryClient.refetchQueries({ queryKey, exact: true });
    await new Promise((resolve) => setTimeout(resolve));
  });
  expect(queryClient.getQueryState(queryKey)?.status).toBe("error");
  expect(screen.getByDisplayValue("Bring the earlier panel")).toBeTruthy();
});

test("a 404 removes the report and draft and a later 500 cannot restore them", async () => {
  let status = 200;
  familyNetwork({
    [`GET /reports/${report.id}`]: () => (status === 200 ? report : problem(status)),
  });
  await renderApp(`/reports/${report.id}`);
  const name = messages.en.report.note.label;
  await userEvent.click(await screen.findByRole("heading", { name }));
  await userEvent.type(await screen.findByRole("textbox", { name }), "Bring the earlier panel");

  const queryKey = ["reports", report.id];
  status = 404;
  await act(() => queryClient.refetchQueries({ queryKey, exact: true }));
  await screen.findByRole("heading", { name: messages.en.shell.notFound.title });
  expect(screen.queryByDisplayValue("Bring the earlier panel")).toBeNull();
  expect(screen.getByRole("link", { name: messages.en.shell.notFound.home })).toBeTruthy();
  expect(screen.queryByTestId("report-done")).toBeNull();
  expect(screen.queryByRole("button", { name: messages.en.common.retry })).toBeNull();

  status = 500;
  await act(async () => {
    await queryClient.refetchQueries({ queryKey, exact: true });
    await new Promise((resolve) => setTimeout(resolve));
  });
  expect(queryClient.getQueryState(queryKey)?.error).toMatchObject({ status: 500 });
  expect(screen.queryByDisplayValue("Bring the earlier panel")).toBeNull();
  expect(screen.queryByTestId("report-done")).toBeNull();
});

test("a 401 during a sign-in outage clears the report and draft", async () => {
  let refused = false;
  familyNetwork({
    [`GET /reports/${report.id}`]: () => {
      if (!refused) return report;
      const key = "sb-localhost-auth-token";
      const session = JSON.parse(localStorage.getItem(key) ?? "null");
      const expired = { ...session, refresh_token: "report-refresh", expires_at: 1 };
      localStorage.setItem(key, JSON.stringify(expired));
      signInUnavailable.set(undefined);
      return problem(401);
    },
    "POST /auth/v1/token": () => problem(429),
  });
  await renderApp(`/reports/${report.id}`);
  const name = messages.en.report.note.label;
  await userEvent.click(await screen.findByRole("heading", { name }));
  await userEvent.type(await screen.findByRole("textbox", { name }), "Bring the earlier panel");
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));

  refused = true;
  const queryKey = ["reports", report.id];
  await act(() => queryClient.refetchQueries({ queryKey, exact: true }));
  await waitFor(() => {
    expect(queryClient.getQueryState(queryKey)?.error).toMatchObject({
      status: 401,
      message: messages.en.common.signInUnavailable,
    });
    expect(queryClient.getQueryData(queryKey)).toBeUndefined();
    expect(screen.queryByText(report.header.title)).toBeNull();
    expect(screen.queryByDisplayValue("Bring the earlier panel")).toBeNull();
  });
});

test("a 403 on refresh replaces the cached report with the load error", async () => {
  let forbidden = false;
  familyNetwork({ [`GET /reports/${report.id}`]: () => (forbidden ? problem(403) : report) });
  await renderApp(`/reports/${report.id}`);
  await screen.findByTestId("report-done");
  forbidden = true;
  await act(() => queryClient.refetchQueries({ queryKey: ["reports", report.id], exact: true }));
  await screen.findByRole("heading", { level: 1, name: messages.en.report.loadError });
  expect(screen.queryByTestId("report-done")).toBeNull();
});

test("a refused report stays hidden after a 500 and a return to the page", async () => {
  let status = 200;
  const path = `/reports/${report.id}`;
  familyNetwork({ [`GET ${path}`]: () => (status === 200 ? report : problem(status)) });
  const { navigate } = await renderApp(path);
  await screen.findByRole("heading", { level: 1, name: report.header.title });
  const name = messages.en.report.note.label;
  await userEvent.click(await screen.findByRole("heading", { name }));
  await userEvent.type(await screen.findByRole("textbox", { name }), "Bring the earlier panel");

  const queryKey = ["reports", report.id];
  status = 403;
  await act(() => queryClient.refetchQueries({ queryKey, exact: true }));
  await screen.findByRole("heading", { level: 1, name: messages.en.report.loadError });
  status = 500;
  await act(() => queryClient.refetchQueries({ queryKey, exact: true }));
  expect(queryClient.getQueryState(queryKey)?.error).toMatchObject({ status: 500 });

  await navigate("/reports");
  await screen.findByRole("heading", { level: 1, name: messages.en.reports.list.title });
  await navigate(path);
  await screen.findByRole("heading", { level: 1, name: messages.en.report.loadError });
  expect(screen.queryByText(report.header.title)).toBeNull();
  expect(screen.queryByDisplayValue("Bring the earlier panel")).toBeNull();
});

test("a 500 shows a page heading and a retry button", async () => {
  familyNetwork({ [`GET /reports/${report.id}`]: () => problem(500) });
  await renderApp(`/reports/${report.id}`);
  expect(
    await screen.findByRole("heading", { level: 1, name: messages.en.report.loadError }),
  ).toBeTruthy();
  expect(screen.getByRole("button", { name: messages.en.common.retry })).toBeTruthy();
});

test("a failed retry after the 15 minute wait keeps the load error visible", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  let failed = false;
  familyNetwork({
    [`GET /reports/${report.id}`]: () =>
      failed ? problem(500) : { ...report, status: "processing" },
  });
  await renderApp(`/reports/${report.id}`);
  await screen.findByText(messages.en.report.reading);
  await act(async () => {
    vi.advanceTimersByTime(15 * 60_000);
  });
  expect(screen.getByText(messages.en.report.loadError)).toBeTruthy();
  const queryKey = ["reports", report.id];
  await waitFor(() => expect(queryClient.isFetching({ queryKey, exact: true })).toBe(0));

  failed = true;
  await userEvent.click(screen.getByRole("button", { name: messages.en.common.retry }));
  await waitFor(() => {
    expect(queryClient.getQueryState(queryKey)?.error).toMatchObject({ status: 500 });
  });
  expect(screen.getByText(messages.en.report.loadError)).toBeTruthy();
  expect(screen.queryByText(messages.en.report.reading)).toBeNull();
});

test("cancelling a retry after the wait expires keeps the load error visible", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const retry = vi.fn(never);
  let expired = false;
  familyNetwork({
    [`GET /reports/${report.id}`]: () => (expired ? retry() : { ...report, status: "processing" }),
  });
  await renderApp(`/reports/${report.id}`);
  await screen.findByText(messages.en.report.reading);
  await act(async () => {
    vi.advanceTimersByTime(15 * 60_000);
  });
  expect(screen.getByText(messages.en.report.loadError)).toBeTruthy();
  const filters = { queryKey: ["reports", report.id], exact: true };
  await waitFor(() => expect(queryClient.isFetching(filters)).toBe(0));

  expired = true;
  await userEvent.click(screen.getByRole("button", { name: messages.en.common.retry }));
  await waitFor(() => expect(retry).toHaveBeenCalledOnce());
  await act(() => queryClient.cancelQueries(filters));
  expect(queryClient.getQueryState(filters.queryKey)?.status).toBe("success");
  expect(screen.getByText(messages.en.report.loadError)).toBeTruthy();
  expect(screen.queryByText(messages.en.report.reading)).toBeNull();
});

test.each(["queued", "processing"])("a %s report gets a fresh wait on retry", async (status) => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  let current = status;
  const requests = familyNetwork({
    [`GET /reports/${report.id}`]: () => ({ ...report, status: current }),
  });
  await renderApp(`/reports/${report.id}`);
  await screen.findByText(messages.en.report.reading);
  const advance = (minutes: number) =>
    act(async () => {
      vi.advanceTimersByTime(minutes * 60_000);
    });
  await advance(10);
  expect(screen.getByText(messages.en.report.reading)).toBeTruthy();
  await advance(5);
  expect(screen.getByText(messages.en.report.loadError)).toBeTruthy();
  expect(screen.queryByText(messages.en.report.reading)).toBeNull();

  const reads = () => requests.filter(({ path }) => path === `/reports/${report.id}`).length;
  const before = reads();
  await userEvent.click(screen.getByRole("button", { name: messages.en.common.retry }));
  await waitFor(() => expect(reads()).toBeGreaterThan(before));
  expect(screen.getByText(messages.en.report.reading)).toBeTruthy();
  await advance(15);
  expect(screen.getByText(messages.en.report.loadError)).toBeTruthy();
  current = "done";
  await userEvent.click(screen.getByRole("button", { name: messages.en.common.retry }));
  expect(await screen.findByTestId("report-done")).toBeTruthy();
});

test("a paused report keeps its explanation beyond the active wait limit", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  familyNetwork({
    [`GET /reports/${report.id}`]: () => ({ ...report, status: "paused" }),
  });
  await renderApp(`/reports/${report.id}`);
  await screen.findByText(messages.en.report.paused);
  await act(async () => {
    vi.advanceTimersByTime(16 * 60_000);
  });
  expect(screen.getByText(messages.en.report.paused)).toBeTruthy();
  expect(screen.queryByText(messages.en.report.loadError)).toBeNull();
});

test("a second waiting report gets its own full wait on the same page", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const first = { ...report, status: "processing" };
  const second = {
    ...first,
    id: "00000000-0000-4000-8000-0000000000c2",
    header: { ...report.header, title: "Second sample panel" },
  };
  familyNetwork({
    [`GET /reports/${first.id}`]: () => first,
    [`GET /reports/${second.id}`]: () => second,
  });
  const { navigate } = await renderApp(`/reports/${first.id}`);
  await screen.findByText(messages.en.report.reading);
  const advance = (minutes: number) =>
    act(async () => {
      vi.advanceTimersByTime(minutes * 60_000);
    });
  await advance(10);
  queryClient.setQueryData(["reports", second.id], second);
  await navigate(`/reports/${second.id}`);
  await screen.findByRole("heading", { level: 1, name: second.header.title });
  await advance(10);
  expect(screen.getByText(messages.en.report.reading)).toBeTruthy();
  expect(screen.queryByText(messages.en.report.loadError)).toBeNull();
  await advance(5);
  expect(screen.getByText(messages.en.report.loadError)).toBeTruthy();
});

test("the report refreshes after a retry reaches the page limit", async () => {
  const title = "This report has more than 100 pages. Upload 100 pages or fewer.";
  let failed = false;
  familyNetwork({
    [`GET /reports/${report.id}`]: () => ({
      ...report,
      status: "failed",
      canRetry: !failed,
      error: failed ? title : "The sample read failed.",
    }),
    [`POST /reports/${report.id}/retry`]: () => {
      failed = true;
      return new Response(JSON.stringify({ title }), { status: 422 });
    },
  });
  await renderApp(`/reports/${report.id}`);
  const name = messages.en.report.readAgain;
  await userEvent.click(await screen.findByRole("button", { name }));
  await waitFor(() => expect(screen.queryByRole("button", { name })).toBeNull());
  expect(screen.getAllByText(title)).toHaveLength(1);
});

test.each(["unknown", "risk"] as const)(
  "a narrow marker row keeps the %s badge and the unread range warning",
  async (status) => {
    vi.stubGlobal("innerWidth", 320);
    const name = "Made-up marker with a long name for a narrow phone screen";
    familyNetwork({
      [`GET /reports/${report.id}`]: () => ({
        ...report,
        categories: [
          {
            key: "iron",
            label: "Iron",
            labNames: [],
            markers: [
              {
                markerKey: "ferritin",
                name,
                status,
                description: "A sample marker.",
                value: 5,
                unit: "ng/mL",
                precision: 1,
                labRange: null,
                calibratedRange: null,
                unreadLabRange: { printed: null },
              },
            ],
          },
        ],
      }),
      "GET /reports/siblings": () => ({ items: [] }),
    });
    await renderApp(`/reports/${report.id}`);
    await userEvent.click(await screen.findByRole("heading", { name: /^Iron/ }));
    const row = within(await screen.findByTestId("marker-row-ferritin"));
    expect(row.getByText(name)).toBeTruthy();
    expect(row.getByText(messages.en.common.status[status])).toBeTruthy();
    expect(row.getByText("MediWise could not read the lab range of this result.")).toBeTruthy();
  },
);
