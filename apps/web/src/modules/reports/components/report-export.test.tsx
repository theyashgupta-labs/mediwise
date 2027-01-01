/** @vitest-environment jsdom */
import { cleanup, render as renderDom, screen as dom, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { EarlierValue, ExportReport, MarkerRow } from "../types";
import { ReportExport } from "./report-export";

const report: ExportReport = {
  header: {
    title: "14 Feb 2025 · blood panel (2 markers), ultrasound",
    labName: "Made-up Labs",
    collectedAt: "2025-02-14",
    reportedAt: "2025-02-15",
    markerCount: 2,
  },
  labs: ["Made-up Labs", "Made-up Imaging"],
  note: "Tired for two weeks.\nStarted walking daily.",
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

function render(exported: ExportReport, earlier?: EarlierValue[]) {
  return renderToStaticMarkup(
    <TooltipProvider>
      <ReportExport
        report={exported}
        earlier={earlier}
        person={[]}
        generatedOn="1 Mar 2025"
        onPrint={() => {}}
      />
    </TooltipProvider>,
  );
}

afterEach(cleanup);

const marker = (markerKey: string, name: string, value: number): MarkerRow => ({
  markerKey,
  name,
  shortName: null,
  description: "",
  value,
  valueText: null,
  printed: null,
  equation: null,
  unit: "mg/dL",
  precision: 0,
  status: "optimal",
  deviation: null,
  labRange: null,
  unreadLabRange: null,
  calibratedRange: null,
  labName: "Made-up Labs",
});

const earlierValue = (markerKey: string, value: number, reportId: string, collectedAt: string) => ({
  markerKey,
  value,
  reportId,
  labName: "Made-up Labs",
  collectedAt,
  createdAt: `${collectedAt}T09:00:00Z`,
});

const withMarkers: ExportReport = {
  ...report,
  categories: [
    {
      key: "metabolic",
      label: "Metabolic",
      labNames: ["Made-up Labs"],
      markers: [marker("glucose_fasting", "Glucose", 96), marker("ldl_cholesterol", "LDL", 120)],
    },
  ],
};

test("the export shows both risk values for the same white cell marker", () => {
  const markers = [0.8, 12].map((value) => ({
    ...marker("neutrophils_abs", "Absolute neutrophil count", value),
    status: "risk" as const,
    unit: "10^3/µL",
    precision: 2,
  }));
  const html = render({ ...report, categories: [{ ...withMarkers.categories[0]!, markers }] });
  const page = new DOMParser().parseFromString(html, "text/html");
  for (const id of ["report-export", "export-source"]) {
    const rows = page.querySelectorAll<HTMLTableRowElement>(`[data-testid="${id}"] tbody tr`);
    const counts = Array.from(rows)
      .filter((row) => row.cells[0]?.textContent === "Absolute neutrophil count")
      .map((row) => Number(row.cells[1]?.textContent).toFixed(2));
    expect(counts).toEqual(["0.80", "12.00"]);
  }
});

const rowOf = (html: string, name: string) => {
  const start = html.indexOf(`>${name}</th>`);
  return html.slice(start, html.indexOf("</tr>", start));
};

test("the export header names the report by its title and lists every lab under it", () => {
  const html = render(report);
  expect(html).toContain("14 Feb 2025 · blood panel (2 markers), ultrasound");
  expect(html).toContain("Made-up Labs, Made-up Imaging");
});

test("the export prints the visit note under the visit dates, before the results", () => {
  const html = render(report);
  expect(html).toContain("Notes for this visit, written by the patient");
  expect(html).toContain("Tired for two weeks.\nStarted walking daily.");
  expect(html.indexOf("Collected on")).toBeLessThan(html.indexOf("Tired for two weeks"));
  expect(html.indexOf("Tired for two weeks")).toBeLessThan(html.indexOf("export-markers"));
});

test("an export without a note prints no note heading", () => {
  expect(render({ ...report, note: null })).not.toContain("Notes for this visit");
});

test("the export shows a settled alert and the later report as one block, in date order", () => {
  const line = "A 4.2 x 3.1 cm complex mass in the right adnexa.";
  const html = render({
    ...report,
    settled: [
      {
        kind: "study_alert",
        title: `Your ultrasound report says: "${line}"`,
        state: "settled",
        earlier: { reportId: "a", date: "2025-02-10", labName: null, text: line },
        later: {
          reportId: "b",
          date: "2025-03-24",
          labName: null,
          text: "No adnexal mass is seen.",
        },
      },
    ],
  });
  expect(html).toContain("Repeat studies");
  const block = html.slice(html.indexOf("export-sequences"), html.indexOf("export-markers"));
  expect(block).toContain("Your ultrasound report says:");
  expect(block.indexOf("10 Feb 2025")).toBeLessThan(block.indexOf("24 Mar 2025"));
  expect(block).toContain("No adnexal mass is seen.");
  expect(block).toContain("The report of 24 Mar 2025 settles this result.");
  expect(html).not.toContain("export-findings");
});

test("an export without a repeat study prints no repeat studies heading", () => {
  expect(render(report)).not.toContain("Repeat studies");
});

test("earlier values from two reports print each date in its row, with the change mark", () => {
  const html = render(withMarkers, [
    earlierValue("glucose_fasting", 92, "glucose-only", "2025-01-20"),
    earlierValue("ldl_cholesterol", 140, "full-panel", "2024-11-02"),
  ]);
  expect(html).not.toContain("Previous values are from");
  expect(rowOf(html, "Glucose")).toContain("92");
  expect(rowOf(html, "Glucose")).toContain("20 Jan 2025");
  expect(rowOf(html, "Glucose")).toContain("Higher now");
  expect(rowOf(html, "LDL")).toContain("140");
  expect(rowOf(html, "LDL")).toContain("2 Nov 2024");
  expect(rowOf(html, "LDL")).toContain("Lower now");
});

test("earlier values from one report print one line and no date in the rows", () => {
  const html = render(withMarkers, [
    earlierValue("glucose_fasting", 92, "full-panel", "2024-11-02"),
    earlierValue("ldl_cholesterol", 140, "full-panel", "2024-11-02"),
  ]);
  expect(html).toContain("Previous values are from Made-up Labs, 2 Nov 2024.");
  expect(rowOf(html, "LDL")).not.toContain("2024");
});

test.each(["one report", "two reports"])(
  "the export keeps the earlier value and date but replaces the unchecked direction mark from %s",
  (source) => {
    const html = render(withMarkers, [
      {
        ...earlierValue("glucose_fasting", 92, "full-panel", "2024-11-02"),
        comparisonUnchecked: true,
      },
      earlierValue(
        "ldl_cholesterol",
        140,
        source === "one report" ? "full-panel" : "other",
        "2024-11-02",
      ),
    ]);
    const page = new DOMParser().parseFromString(html, "text/html");
    for (const id of ["report-export", "export-source"]) {
      const body = page.querySelector(`[data-testid="${id}"]`);
      const rows = Array.from(body?.querySelectorAll<HTMLTableRowElement>("tbody tr") ?? []);
      const glucose = rows.find((row) => row.cells[0]?.textContent === "Glucose");
      const ldl = rows.find((row) => row.cells[0]?.textContent === "LDL");
      expect(glucose?.cells[2]?.textContent).toContain("92");
      expect(source === "one report" ? body?.textContent : glucose?.textContent).toContain(
        "2 Nov 2024",
      );
      expect(glucose?.cells[2]?.textContent).toContain(
        "MediWise could not check one of these results against a range, so this change may not be real. Ask your doctor to check both results.",
      );
      expect(glucose?.textContent).not.toMatch(/↑|Higher now/);
      expect(ldl?.textContent).toContain("Lower now");
    }
  },
);

test("an export without earlier values prints no previous column", () => {
  expect(render(withMarkers, [])).not.toContain("Previous");
});

test("the export has one Download PDF button and no second print button", () => {
  const html = render(report);
  expect(html).toContain('data-testid="export-download-pdf"');
  expect(html).not.toContain("export-print");
});

test("an undated export identifies the UTC upload day", () => {
  const html = render({
    ...report,
    createdAt: "2026-06-01T20:00:00Z",
    header: { ...report.header, collectedAt: null },
  });

  expect(html).toContain("Uploaded on");
  expect(html).toContain("1 Jun 2026");
  expect(html).not.toContain("Collected on");
});

test("an export without a reported date prints no Reported on field", () => {
  expect(render(report)).toContain("Reported on");
  expect(render({ ...report, header: { ...report.header, reportedAt: null } })).not.toContain(
    "Reported on",
  );
});

test("a finding prints its status once and drops the body sentence that repeats its title", () => {
  const html = render({
    ...report,
    findings: [
      {
        kind: "risk",
        severity: "risk",
        title: "Vitamin D (25-OH) 13 ng/mL has risk status",
        body: "Vitamin D is 13 ng/mL at this visit. Ask your doctor about it.",
      },
    ] as ExportReport["findings"],
  });
  expect(html).toContain("Vitamin D (25-OH) 13 ng/mL has risk status</p>");
  expect(html).not.toContain("(Risk)");
  expect(html).not.toContain("at this visit");
  expect(html).toContain("Ask your doctor about it.");
});

test("on screen the markers table shows 10 rows and a Show all button, and the paged copy keeps every row", () => {
  const categories = (["metabolic", "lipids", "kidney"] as const).map((key) => ({
    key,
    label: `Category ${key}`,
    labNames: ["Made-up Labs"],
    markers: Array.from({ length: 4 }, (_, index) =>
      marker(`${key}_${index}`, `Marker ${key} ${index}`, 1),
    ),
  }));
  const html = render({ ...report, header: { ...report.header, markerCount: 12 }, categories });
  const screen = html.slice(0, html.indexOf("</article>"));
  const paged = html.slice(html.indexOf("</article>"));
  expect(screen).toContain("Marker kidney 1</th>");
  expect(screen).not.toContain("Marker kidney 2</th>");
  expect(screen).toContain("Show all 12 markers");
  expect(paged).toContain("Marker kidney 3</th>");
  expect(paged).not.toContain("Show all");
});

test("Show all counts every marker of the report title, the unread names of the appendix too", () => {
  const markers = Array.from({ length: 12 }, (_, index) =>
    marker(`m_${index}`, `Marker ${index}`, 1),
  );
  const html = render({
    ...report,
    header: { ...report.header, markerCount: 13 },
    categories: [{ key: "metabolic", label: "Metabolic", labNames: [], markers }],
    unmapped: [{ rawName: "Unread test", value: 1, valueText: null, unit: null }],
  });
  expect(html).toContain("Show all 13 markers");
});

test("on screen Findings shows 3 entries and a Show all button, and the paged copy keeps every finding", () => {
  const findings = Array.from({ length: 5 }, (_, index) => ({
    kind: "risk",
    severity: "risk",
    title: `Finding ${index} has risk status`,
    body: "",
  })) as ExportReport["findings"];
  const html = render({ ...report, findings });
  const screen = html.slice(0, html.indexOf("</article>"));
  const paged = html.slice(html.indexOf("</article>"));
  expect(screen).toContain("Finding 2 has risk status");
  expect(screen).not.toContain("Finding 3 has risk status");
  expect(screen).toContain("Show all 5");
  for (const index of [0, 1, 2, 3, 4]) expect(paged).toContain(`Finding ${index} has risk status`);
});

test("Show all on screen moves focus to the first revealed marker row and finding", async () => {
  const markers = Array.from({ length: 12 }, (_, index) =>
    marker(`marker_${index}`, `Marker ${index}`, 1),
  );
  const findings = Array.from({ length: 5 }, (_, index) => ({
    kind: "risk",
    severity: "risk",
    title: `Finding ${index} has risk status`,
    body: "",
  })) as ExportReport["findings"];
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: { ready: new Promise(() => {}) },
  });
  renderDom(
    <TooltipProvider>
      <ReportExport
        report={{
          ...report,
          header: { ...report.header, markerCount: 12 },
          findings,
          categories: [{ key: "metabolic", label: "Metabolic", labNames: [], markers }],
        }}
        person={[]}
        generatedOn="1 Mar 2025"
        onPrint={() => {}}
      />
    </TooltipProvider>,
  );
  const article = dom.getAllByRole("article")[0]!;

  await userEvent.click(within(article).getByRole("button", { name: "Show all 12 markers" }));
  expect(document.activeElement?.textContent).toContain("Marker 10");
  expect(document.activeElement?.tagName).toBe("TR");

  await userEvent.click(within(article).getByRole("button", { name: "Show all 5" }));
  expect(document.activeElement?.textContent).toBe("Finding 3 has risk status");
});

test("a share notice sits in the document header next to the actions", () => {
  const html = renderToStaticMarkup(
    <TooltipProvider>
      <ReportExport
        report={report}
        person={[]}
        generatedOn="1 Mar 2025"
        onPrint={() => {}}
        notice="This link ends on 8 Mar 2025."
      />
    </TooltipProvider>,
  );
  const header = html.slice(0, html.indexOf("</header>"));
  expect(header).toContain("This link ends on 8 Mar 2025.");
});

test.each(["range", "both"] as const)("the export warns about %s", (uncheckedCause) => {
  const html = render({ ...report, unchecked: true, uncheckedCause });
  expect(html).toContain("We could not read every lab range in this report.");
  expect(html.includes("We could not check every page of this report.")).toBe(
    uncheckedCause === "both",
  );
});

test("the export distinguishes unread values from pages and ranges", () => {
  const html = render({ ...report, unchecked: true, uncheckedCause: "value" });
  expect(html).toContain("We could not check every value on this report.");
  expect(html).not.toMatch(/every page|every lab range/);
});
