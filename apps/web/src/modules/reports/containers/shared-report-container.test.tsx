/** @vitest-environment jsdom */
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { messages } from "@/test/messages";
import { queryClient } from "@/config/query-client";
import { fakeNetwork, problem, renderApp, resetApp } from "@/test/render-app";

vi.setConfig({ testTimeout: 15_000 });

const pageWarning = "We could not check every page of this report.";

afterEach(resetApp);

test("an ended share link has a page heading", async () => {
  fakeNetwork({ "GET /share/sample": () => problem(404) });
  await renderApp("/share/sample", { signedIn: false });
  expect(
    await screen.findByRole("heading", { level: 1, name: "This link has ended" }),
  ).toBeTruthy();
  expect(screen.queryByText(pageWarning)).toBeNull();
});

test("a failed shared report request has a page heading", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    fakeNetwork({ "GET /share/sample": () => problem(500) });
    await renderApp("/share/sample", { signedIn: false });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8_000);
    });
    expect(
      await screen.findByRole("heading", { level: 1, name: "We could not load this report." }),
    ).toBeTruthy();
    expect(screen.queryByText(pageWarning)).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

test("a paused share offers retry and resumes when the connection returns", async () => {
  const requests = fakeNetwork({ "GET /share/sample": () => problem(404) });
  queryClient.mount();
  window.dispatchEvent(new Event("offline"));
  try {
    await renderApp("/share/sample", { signedIn: false });
    expect(
      await screen.findByRole("heading", { level: 1, name: messages.en.reports.export.loadError }),
    ).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: messages.en.common.retry }));
    expect(requests.some(({ path }) => path === "/share/sample")).toBe(false);
  } finally {
    window.dispatchEvent(new Event("online"));
    queryClient.unmount();
  }
  expect(await screen.findByText(messages.en.reports.share.endedTitle)).toBeTruthy();
});

const shared = {
  person: { firstName: "Asha", age: 35 },
  expiresAt: "2027-01-02T00:00:00Z",
  report: {
    header: { title: "Sample panel" },
    labs: [],
    moveFirst: [],
    patterns: [],
    findings: [],
    settled: [],
    doctorQuestions: [],
    categories: [],
    derived: [],
    unmapped: [],
    studies: [],
    files: { images: [] },
  },
};

test.each([
  ["en", pageWarning],
  ["hi", "हम इस रिपोर्ट का हर पेज नहीं जाँच सके।"],
] as const)(
  "a share warns once in %s on screen and in print only after the report loads",
  async (locale, warning) => {
    let release: () => void = () => {};
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    fakeNetwork({
      "GET /share/sample": async () => {
        await ready;
        return { ...shared, report: { ...shared.report, unchecked: true } };
      },
    });
    await renderApp("/share/sample", { signedIn: false, locale });
    expect(await screen.findByText(messages[locale].common.loading)).toBeTruthy();
    expect(screen.queryByText(warning)).toBeNull();
    release();
    const article = await screen.findByTestId("report-export");
    const pages = screen.getByTestId("export-pages");
    await waitFor(() => expect(pages.childElementCount).toBeGreaterThan(0));
    expect.soft(within(article).queryAllByText(warning)).toHaveLength(1);
    expect(within(pages).queryAllByText(warning)).toHaveLength(1);
  },
);

test.each(["en", "hi"] as const)("an offline share in %s opens once on retry", async (locale) => {
  const connection = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  try {
    const requests = fakeNetwork({ "GET /share/sample": () => shared });
    await renderApp("/share/sample", { signedIn: false, locale });
    const message =
      locale === "en"
        ? "Connect to the internet to see this shared report."
        : "यह साझा रिपोर्ट देखने के लिए इंटरनेट से जुड़ें।";
    expect(await screen.findByText(message)).toBeTruthy();
    expect(screen.queryByText(messages[locale].common.loading)).toBeNull();
    const retry = screen.getByRole("button", { name: messages[locale].common.retry });
    await userEvent.click(retry);
    expect(requests.filter(({ path }) => path === "/share/sample")).toHaveLength(0);
    connection.mockReturnValue(true);
    window.dispatchEvent(new Event("online"));
    await userEvent.click(retry);
    expect(await screen.findByTestId("report-export")).toBeTruthy();
    expect(screen.queryByText(pageWarning)).toBeNull();
    expect(requests.filter(({ path }) => path === "/share/sample")).toHaveLength(1);
  } finally {
    connection.mockRestore();
  }
});

test("a layout failure allows retry without another share open", async () => {
  const requests = fakeNetwork({ "GET /share/sample": () => shared });
  const measure = vi
    .spyOn(HTMLElement.prototype, "offsetHeight", "get")
    .mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute("data-page")) throw new Error("Layout unavailable");
      return 0;
    });
  try {
    await renderApp("/share/sample", { signedIn: false });
    expect(await screen.findByText(messages.en.reports.export.loadError)).toBeTruthy();
    expect(screen.getByTestId("report-export")).toBeTruthy();
  } finally {
    measure.mockRestore();
  }
  await userEvent.click(screen.getByRole("button", { name: messages.en.common.retry }));
  await waitFor(() =>
    expect(screen.getByTestId("export-pages").childElementCount).toBeGreaterThan(0),
  );
  expect(requests.filter(({ path }) => path === "/share/sample")).toHaveLength(1);
});

test("print retry keeps the report offline and reloads only after reconnect", async () => {
  fakeNetwork({ "GET /share/sample": () => shared });
  vi.doMock("../config/paginate", () => {
    throw new Error("Module unavailable");
  });
  try {
    await renderApp("/share/sample", { signedIn: false });
    expect(await screen.findByText(messages.en.reports.export.loadError)).toBeTruthy();
    const reload = vi.fn();
    vi.stubGlobal("location", { ...location, reload });
    const connection = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    try {
      const retry = screen.getByRole("button", { name: messages.en.common.retry });
      await userEvent.click(retry);
      expect(reload).not.toHaveBeenCalled();
      expect(screen.getByTestId("report-export")).toBeTruthy();
      expect(screen.getByText(messages.en.reports.export.loadError)).toBeTruthy();
      connection.mockReturnValue(true);
      await userEvent.click(retry);
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      connection.mockRestore();
    }
  } finally {
    vi.doUnmock("../config/paginate");
  }
});
