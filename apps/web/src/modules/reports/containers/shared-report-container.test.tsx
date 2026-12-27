/** @vitest-environment jsdom */
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { messages } from "@/config/messages";
import { queryClient } from "@/config/query-client";
import { fakeNetwork, problem, renderApp, resetApp } from "@/test/render-app";

vi.setConfig({ testTimeout: 15_000 });

afterEach(resetApp);

test("an ended share link has a page heading", async () => {
  fakeNetwork({ "GET /share/sample": () => problem(404) });
  await renderApp("/share/sample", { signedIn: false });
  expect(
    await screen.findByRole("heading", { level: 1, name: "This link has ended" }),
  ).toBeTruthy();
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
  earlier: [],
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

test("a share opened offline loads once when the reader reconnects and retries", async () => {
  const connection = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  try {
    const requests = fakeNetwork({ "GET /share/sample": () => shared });
    await renderApp("/share/sample", { signedIn: false });
    expect(
      await screen.findByText("Connect to the internet to see this shared report."),
    ).toBeTruthy();
    expect(screen.queryByText(messages.en.common.loading)).toBeNull();
    const retry = screen.getByRole("button", { name: messages.en.common.retry });
    await userEvent.click(retry);
    expect(requests.filter(({ path }) => path === "/share/sample")).toHaveLength(0);
    connection.mockReturnValue(true);
    window.dispatchEvent(new Event("online"));
    await userEvent.click(retry);
    expect(await screen.findByTestId("report-export")).toBeTruthy();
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

test("a failed print module download offers a fresh page load", async () => {
  fakeNetwork({ "GET /share/sample": () => shared });
  vi.doMock("../config/paginate", () => {
    throw new Error("Module unavailable");
  });
  try {
    await renderApp("/share/sample", { signedIn: false });
    expect(await screen.findByText(messages.en.reports.export.loadError)).toBeTruthy();
    const reload = vi.fn();
    vi.stubGlobal("location", { ...location, reload });
    await userEvent.click(screen.getByRole("button", { name: messages.en.common.retry }));
    expect(reload).toHaveBeenCalledTimes(1);
  } finally {
    vi.doUnmock("../config/paginate");
  }
});
