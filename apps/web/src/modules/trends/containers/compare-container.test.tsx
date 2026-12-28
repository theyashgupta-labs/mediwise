/** @vitest-environment jsdom */
import { act, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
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

test("the report comparison stays visible when a background refresh fails", async () => {
  let requests = 0;
  const a = report("a", "2024-03-09");
  const b = report("b", "2025-03-29");
  const rows = [row("Creatinine", "optimal", "risk", "worsened")];
  const comparison = {
    reports: [b, a],
    a,
    b,
    summary: { improved: 0, worsened: 1, same: 0, new: 0, gone: 0 },
    groups: [{ key: "kidney", label: "Kidney", rows }],
  };
  familyNetwork({ "GET /compare": () => (++requests === 1 ? comparison : problem(500)) });
  await renderApp("/compare");
  expect(await screen.findByRole("link", { name: "Creatinine" })).toBeTruthy();

  const queryKey = ["trends", "compare", { profileId: selfProfile.id }];
  await act(async () => {
    await queryClient.refetchQueries({ queryKey, exact: true });
    await new Promise((resolve) => setTimeout(resolve));
  });

  expect(requests).toBe(2);
  expect(queryClient.getQueryState(queryKey)?.status).toBe("error");
  expect(screen.queryByText(messages.en.trends.compare.loadError)).toBeNull();
  expect(screen.getByRole("link", { name: "Creatinine" })).toBeTruthy();
});
