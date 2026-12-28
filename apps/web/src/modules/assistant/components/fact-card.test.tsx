import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import type { MarkerDetail } from "@/modules/markers";
import { messages } from "@/test/messages";
import { FactCard } from "./fact-card";

const header = messages.en.markers.header;

test.each([
  {
    printed: { low: 1.00009, high: 1.00001, unit: "mIU/L" },
    warning: header.unreadLabRange("1.00009", "1.00001 mIU/L"),
  },
  {
    printed: { low: 3, high: 1, unit: "ratio" },
    warning: header.unreadLabRange("3", "1"),
  },
  { printed: null, warning: header.unreadLabRangeWithoutBounds },
])("the fact card shows the unread lab range warning for $printed", ({ printed, warning }) => {
  const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
  const detail: MarkerDetail = {
    scoredUnknown: false,
    urgent: false,
    report: {
      id: "r1",
      title: "Thyroid panel",
      labName: null,
      collectedAt: "2026-01-01",
      createdAt: "2026-01-02T00:00:00.000Z",
    },
    profile: { id: "p1", sex: "male", ancestry: "unknown" },
    marker: {
      markerKey: "tsh",
      name: "TSH",
      shortName: null,
      description: "",
      value: 2,
      valueText: null,
      printed: null,
      equation: null,
      unit: "µIU/mL",
      precision: 2,
      status: "unknown",
      deviation: null,
      labRange: null,
      unreadLabRange: { printed },
      calibratedRange: null,
      labName: null,
    },
    watchRange: null,
    calibratedSource: null,
    history: [],
    knowledge: { whatItIs: "", whyItMatters: "", whatMovesIt: "" },
    southAsianNote: null,
    sources: [],
    followUps: [],
    previous: null,
    next: null,
  };
  const html = renderToStaticMarkup(
    <RouterContextProvider router={router}>
      <FactCard detail={detail} pending={false} />
    </RouterContextProvider>,
  );
  expect(html).toContain(warning);
  expect(html.split(messages.en.assistant.fact.none)).toHaveLength(2);
});
