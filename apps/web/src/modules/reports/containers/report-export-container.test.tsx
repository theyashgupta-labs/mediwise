/** @vitest-environment jsdom */
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { signInUnavailable } from "@/common/hooks/use-sign-in-unavailable";
import { messages } from "@/test/messages";
import { queryClient } from "@/config/query-client";
import { familyNetwork, problem, renderApp, resetApp, selfProfile } from "@/test/render-app";

const report = {
  status: "done",
  profileId: selfProfile.id,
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
};

beforeEach(() => {
  vi.spyOn(window, "print").mockImplementation(() => undefined);
});

afterEach(() => {
  resetApp();
  signInUnavailable.set(undefined);
  vi.restoreAllMocks();
  Reflect.deleteProperty(document, "fonts");
});

test("the standalone export opens the share tooltip on hover", async () => {
  familyNetwork({
    "GET /reports/r1": () => report,
    "GET /compare/earlier": () => [],
  });
  await renderApp("/reports/r1/export");
  const trigger = await screen.findByTestId("report-share");
  await userEvent.hover(trigger);
  expect(await screen.findByRole("tooltip")).toBeTruthy();
  expect(trigger.getAttribute("data-state")).toBe("delayed-open");
});

test("an unavailable export has a page heading", async () => {
  familyNetwork({ "GET /reports/r1": () => ({ status: "failed", profileId: selfProfile.id }) });
  await renderApp("/reports/r1/export");
  expect(
    await screen.findByRole("heading", { level: 1, name: "This report is not ready" }),
  ).toBeTruthy();
});

test.each([
  ["GET /reports/r1", "We could not load this report."],
  ["GET /profiles", "We could not load the profile."],
  ["GET /compare/earlier", "We could not load the previous values."],
])("a failed %s request gives the export a page heading", async (request, name) => {
  familyNetwork({
    "GET /reports/r1": () => report,
    "GET /compare/earlier": () => [],
    [request]: () => problem(500),
  });
  await renderApp("/reports/r1/export");
  expect(await screen.findByRole("heading", { level: 1, name })).toBeTruthy();
});

test("the standalone export explains when sign-in cannot be checked", async () => {
  const detail = messages.en.common.signInUnavailable;
  const body = { title: "Service unavailable", code: "sign_in_unavailable", detail };
  const outage = () => new Response(JSON.stringify(body), { status: 503 });
  familyNetwork({ "GET /reports/r1": outage, "GET /profiles": outage });
  await renderApp("/reports/r1/export");
  expect(await screen.findByRole("heading", { level: 1, name: detail })).toBeTruthy();
  expect(screen.queryByText(messages.en.reports.export.loadError)).toBeNull();
  expect(screen.getByRole("button", { name: messages.en.common.retry })).toBeTruthy();
});

test("the export warns when translation fails", async () => {
  familyNetwork({
    "GET /reports/r1": () => ({
      ...report,
      translation: "missing",
    }),
    "GET /compare/earlier": () => [],
    "POST /reports/r1/translation": () => new Response(null, { status: 500 }),
  });
  await renderApp("/reports/r1/export", { locale: "hi" });
  expect(await screen.findByText(messages.hi.report.translation.failed)).toBeTruthy();
});

test.each(["initial", "earlier"])("a paused %s export read offers retry", async (stage) => {
  familyNetwork({
    "GET /reports/r1": () => {
      if (stage === "earlier") window.dispatchEvent(new Event("offline"));
      return report;
    },
    "GET /compare/earlier": () => [],
  });
  queryClient.mount();
  if (stage === "initial") window.dispatchEvent(new Event("offline"));
  try {
    await renderApp("/reports/r1/export");
    expect(
      await screen.findByRole("heading", { level: 1, name: messages.en.reports.export.loadError }),
    ).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: messages.en.common.retry }));
  } finally {
    window.dispatchEvent(new Event("online"));
    queryClient.unmount();
  }
  expect(await screen.findByTestId("report-share")).toBeTruthy();
});

test("a failed font wait offers retry before the export prints", async () => {
  familyNetwork({
    "GET /reports/r1": () => report,
    "GET /compare/earlier": () => [],
  });
  let failing = true;
  Object.defineProperty(document, "fonts", {
    configurable: true,
    get: () => ({
      ready: failing ? Promise.reject(new Error("Fonts unavailable")) : Promise.resolve(),
    }),
  });
  await renderApp("/reports/r1/export");
  expect(await screen.findByText(messages.en.reports.export.loadError)).toBeTruthy();
  expect(window.print).not.toHaveBeenCalled();
  failing = false;
  await userEvent.click(screen.getByRole("button", { name: messages.en.common.retry }));
  await waitFor(() => expect(window.print).toHaveBeenCalledTimes(1));
  expect(screen.getByTestId("export-pages").childElementCount).toBeGreaterThan(0);
  expect(screen.queryByText(messages.en.reports.export.loadError)).toBeNull();
});
