import {
  buildFindings,
  localizeSharedText,
  openFindingFallback,
  runEngine,
  type Visit,
  type VisitMarker,
} from "@mediwise/engine";
import { beforeEach, expect, test, vi } from "vitest";
import { settleReport } from "../links/index.js";
import { createShare, getSharedExport } from "../shares/index.js";
import { engineFindings, rewriteHistory } from "./reports.rewrite.js";
import { deleteReport, getReport, getReportDetail } from "./reports.service.js";

function visit(date: string, value: number, status: "watch" | "risk" | "optimal"): Visit {
  return {
    date,
    labName: "Sample Lab",
    studies: [],
    markers: [
      {
        markerKey: "tsh",
        value,
        status,
        unit: "µIU/mL",
        valueText: null,
        calibratedLow: 0.5,
        calibratedHigh: 2.5,
      },
    ],
  };
}

const a = { ...visit("2024-03-10", 5.41, "watch"), reportId: "A" };
const b = visit("2025-02-10", 10.23, "risk");
const comparison = buildFindings(b, [a], []);
const change = comparison.findings.find((finding) => finding.kind === "change")!;
const visits = new Map<string, Visit>();
const shares = new Map<string, { reportId: string; ownerUserId: string; expiresAt: Date }>();
let stored: Parameters<typeof rewriteHistory>[2];

function done(visit: Visit) {
  return { visit, createdAt: new Date(visit.date), patterns: [], status: "done" as const };
}

function report(owner: string, id: string) {
  const row = visits.get(id);
  if (!row || owner !== "owner") return;
  return {
    id,
    profileId: "p",
    status: "done",
    title: "Panel " + id,
    labName: row.labName,
    collectedAt: row.date,
    createdAt: new Date(row.date),
    markerCount: 1,
  };
}

function markers(id: string) {
  return visits.get(id)!.markers.map((marker) => ({
    ...marker,
    reportId: id,
    rawName: "TSH",
    labName: "Sample Lab",
    derived: false,
  }));
}

vi.mock("./reports.repo.js", () => ({
  findReportById: async (owner: string, id: string) => report(owner, id),
  findDetailById: async (owner: string, id: string) => {
    const row = report(owner, id);
    if (!row) return;
    return {
      report: row,
      date: row.collectedAt,
      insights: () => ({
        doctorQuestions: stored.find((item) => item.id === id)?.doctorQuestions ?? [],
      }),
    };
  },
  listReportFiles: async () => [],
  listStudies: async () => [],
  listReportMarkers: async (id: string) => markers(id),
  listFollowUps: async () => [],
  deleteReport: async (
    owner: string,
    id: string,
    _unfinished: unknown,
    { rewrite }: { rewrite: typeof rewriteHistory },
  ) => {
    if (!report(owner, id)) return { deletedCount: 0 };
    const removed = visits.get(id)!;
    visits.delete(id);
    const history = new Map([...visits].map(([key, visit]) => [key, done(visit)] as const));
    const changes = rewrite({ ...removed, reportId: id }, history, stored, []);
    stored = stored.map((row) => ({ ...row, ...changes.find((item) => item.id === row.id) }));
    return { deletedCount: 1 };
  },
}));

vi.mock("../findings/findings.repo.js", () => ({
  findVisit: async (id: string) => done(visits.get(id)!),
  listFindings: async (id: string) => stored.find((item) => item.id === id)?.findings ?? [],
  findVisits: async () => new Map(),
}));

vi.mock("../links/links.repo.js", () => ({
  listLinks: async () => [],
  listReportsAfter: async () => [],
  listVisitDates: async () => [...visits.values()].map((row) => row.date),
}));

vi.mock("../profiles/profiles.repo.js", () => ({
  findProfileById: async () => ({ id: "p", name: "Sample Person" }),
}));

vi.mock("../shares/shares.repo.js", () => ({
  insertShare: async (row: {
    tokenHash: string;
    reportId: string;
    ownerUserId: string;
    expiresAt: Date;
  }) => {
    shares.set(row.tokenHash, row);
    return { id: "link", expiresAt: row.expiresAt };
  },
  findOpenShare: async (hash: string) => shares.get(hash),
  insertShareOpen: async () => {},
}));

vi.mock("../storage-deletions/storage-deletions.repo.js", () => ({
  listRemovablePaths: async () => [],
}));

beforeEach(() => {
  visits.clear();
  visits.set("A", a);
  visits.set("B", b);
  shares.clear();
  stored = [
    {
      id: "B",
      findings: [{ ...change, body: "Review this change." }],
      doctorQuestions: comparison.doctorQuestions,
    },
  ];
});

test("deleting A removes its TSH value from B's findings and questions in both views", async () => {
  expect(change.title).toContain("5.41");
  expect(comparison.doctorQuestions.join(" ")).toContain("5.41");
  const { token } = await createShare("owner", "B", 1);
  expect((await getReportDetail("owner", "A")).id).toBe("A");
  await deleteReport("owner", "A");
  await expect(getReport("owner", "A")).rejects.toMatchObject({ status: 404 });
  const detail = await getReportDetail("owner", "B");
  const shared = await getSharedExport(token);
  expect(detail.id).toBe("B");
  expect(shared.report.header.title).toBe("Panel B");
  expect(shared).not.toHaveProperty("earlier");
  for (const [view, row] of Object.entries({ detail, shared: shared.report })) {
    expect(row.findings).toContainEqual(expect.objectContaining({ kind: "risk" }));
    expect.soft(row.findings.map((item) => item.title).join(" "), view).not.toContain("5.41");
    expect.soft(row.doctorQuestions.join(" "), view).not.toContain("5.41");
  }
});

test("deleting a later confirmation replaces its value even when the risk title stays", async () => {
  visits.delete("A");
  const later = visit("2025-02-11", 12.87, "risk");
  visits.set("C", later);
  const risk = buildFindings(b, [], [], [{ ...later, reportId: "C", linked: false }]).findings[0]!;
  expect(risk.settlement?.state).toBe("confirmed");
  stored[0]!.findings = [{ ...risk, body: "TSH measured 12.87 µIU/mL." }];
  await deleteReport("owner", "C");
  expect(stored[0]!.findings).toMatchObject([{ title: risk.title, body: openFindingFallback }]);
});

test("a dropped change body leaves only its doctor questions to rewrite", () => {
  const history = new Map([["B", done(b)]]);
  const risk = buildFindings(b, [], []);
  const findings = [{ ...risk.findings[0]!, body: "Keep the original explanation." }];
  const report = { id: "B", findings, doctorQuestions: comparison.doctorQuestions };
  expect(report.doctorQuestions.join(" ")).toContain("5.41");
  expect(rewriteHistory(a, history, [report], [])).toStrictEqual([
    { id: "B", doctorQuestions: risk.doctorQuestions },
  ]);
  report.doctorQuestions = risk.doctorQuestions;
  expect(rewriteHistory(a, history, [report], [])).toEqual([]);
});

test("a later panel keeps matching risk and change bodies even for shared markers", async () => {
  const risk = { ...b.markers[0]!, markerKey: "hba1c", unit: "%", value: 9 };
  const ldl = { ...a.markers[0]!, markerKey: "ldl_cholesterol", unit: "mg/dL", value: 135 };
  const removed = { ...a, markers: [...a.markers, risk, ldl] };
  const middle = { ...a, date: "2024-08-10", markers: [{ ...ldl, value: 124 }] };
  const current = {
    ...b,
    markers: [...b.markers, risk, { ...ldl, value: 178, status: "risk" as const }],
  };
  visits.set("A", removed);
  visits.set("middle", middle);
  visits.set("B", current);
  const before = buildFindings(current, [middle, removed], []);
  const bodies = new Map([
    ["tsh", "TSH rose from 5.41."],
    ["hba1c", "Ask about HbA1c."],
    ["ldl_cholesterol", "LDL rose from 124."],
  ]);
  stored[0] = {
    id: "B",
    findings: before.findings.map((row) => ({ ...row, body: bodies.get(row.citedKeys[0]!)! })),
    doctorQuestions: before.doctorQuestions,
  };
  expect(JSON.stringify(stored)).toContain("5.41");
  await deleteReport("owner", "A");
  expect(JSON.stringify(stored)).not.toContain("5.41");
  expect(stored[0]!.findings).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "risk", body: "Ask about HbA1c." }),
      expect.objectContaining({ kind: "change", body: "LDL rose from 124." }),
      expect.objectContaining({ kind: "risk", citedKeys: ["tsh"], body: openFindingFallback }),
    ]),
  );
});

test("deleting a visit compares against the next most recent value that remains", async () => {
  const previous = visit("2023-03-10", 3.12, "optimal");
  visits.set("previous", previous);
  await deleteReport("owner", "A");
  const expected = buildFindings(b, [previous], []);
  expect(stored[0]!.findings).toMatchObject([
    {
      title: expected.findings[0]!.title,
      body: "Thyroid stimulating hormone got worse. Ask your doctor what could explain this change.",
    },
  ]);
  expect(stored[0]!.doctorQuestions).toEqual(expected.doctorQuestions);
});

const uncheckedNote =
  "MediWise could not check one of these results against a range, so this change may not be real. Ask your doctor to check both results.";
const methodNote =
  "Different labs measured these values, so the method may differ. Compare them with care.";

function bloodCount(
  date: string,
  markerKey: "hemoglobin" | "esr",
  value: number,
  status: VisitMarker["status"],
  labName = "Sample Lab",
): Visit {
  return {
    date,
    labName,
    studies: [],
    markers: [
      {
        markerKey,
        value,
        status,
        unit: markerKey === "hemoglobin" ? "g/dL" : "mm/hr",
        valueText: null,
        calibratedLow: status ? (markerKey === "hemoglobin" ? 13 : 0) : null,
        calibratedHigh: status ? (markerKey === "hemoglobin" ? 17 : 15) : null,
      },
    ],
  };
}

test.each([
  ["tied uploads", false, true],
  ["tied uploads", true, false],
  ["late backdated upload", false, true],
  ["late backdated upload", true, false],
  ["operator reread", false, true],
  ["operator reread", true, false],
  ["unchanged comparison", true, true],
  ["unchanged comparison", false, false],
] as const)("preserves the explanation for %s (%s to %s)", (scenario, before, after) => {
  const current = bloodCount("2026-02-01", "hemoglobin", 8, "risk");
  const removed = {
    ...bloodCount("2026-01-15", "hemoglobin", 21, before ? null : "risk"),
    reportId: "removed",
    status: scenario === "operator reread" ? "processing" : "done",
    createdAt: new Date("2026-01-15"),
  };
  const late = scenario === "late backdated upload";
  const date = late ? "2026-01-20" : scenario === "tied uploads" ? removed.date : "2026-01-01";
  const previous = bloodCount(date, "hemoglobin", 21, after ? null : "risk");
  const original = buildFindings(current, late ? [removed] : [removed, previous], []);
  const old = engineFindings(original.findings).find((row) => row.kind === "change")!;
  const explanation = " Keep the original explanation.  Keep both spaces. ";
  const body = before ? `${explanation} ${uncheckedNote}` : explanation;
  const history = new Map([
    ["previous", { ...done(previous), createdAt: late ? new Date("2026-02-05") : new Date(date) }],
    ["B", done(current)],
  ]);
  const [update] = rewriteHistory(
    removed,
    history,
    [{ id: "B", findings: [{ ...old, body }], doctorQuestions: original.doctorQuestions }],
    [],
  );
  expect(update?.findings?.find((row) => row.kind === "change")).toMatchObject({
    title: old.title,
    body: after ? `${explanation} ${uncheckedNote}` : explanation,
  });
});

test.each([false, true])(
  "deleting an ESR report keeps the legacy Hb explanation (unchecked %s)",
  (unchecked) => {
    const hbBefore = bloodCount("2026-01-01", "hemoglobin", 21, unchecked ? null : "risk");
    const removed = { ...bloodCount("2026-01-15", "esr", 18, "watch"), reportId: "removed" };
    const current = bloodCount("2026-02-01", "hemoglobin", 8, "risk");
    current.markers.push(...bloodCount(current.date, "esr", 40, "risk").markers);
    const history = new Map([
      ["previous", done(hbBefore)],
      ["B", done(current)],
    ]);
    const original = buildFindings(current, [removed, hbBefore], []);
    const body = "Keep the original hemoglobin explanation.";
    const findings = engineFindings(original.findings).map((row) =>
      row.citedKeys.includes("hemoglobin") ? { ...row, body } : row,
    );
    const [update] = rewriteHistory(
      removed,
      history,
      [{ id: "B", findings, doctorQuestions: original.doctorQuestions }],
      [],
    );
    expect(update?.findings?.find((row) => row.citedKeys.includes("hemoglobin"))?.body).toBe(
      unchecked ? `${body} ${uncheckedNote}` : body,
    );
  },
);

test.each([false, true])(
  "the unchecked note changes before the stored method note (%s)",
  (unchecked) => {
    const current = bloodCount("2026-02-01", "hemoglobin", 8, "risk");
    const removed = {
      ...bloodCount("2026-01-15", "hemoglobin", 21, unchecked ? "risk" : null, "Other Lab"),
      reportId: "removed",
    };
    const previous = bloodCount("2026-01-01", "hemoglobin", 21, unchecked ? null : "risk");
    const history = new Map([
      ["previous", done(previous)],
      ["B", done(current)],
    ]);
    const original = buildFindings(current, [removed, previous], []);
    const old = engineFindings(original.findings).find((row) => row.kind === "change")!;
    const text = "Hemoglobin got worse. Ask your doctor what could explain this change.";
    const body = old.body.replace(openFindingFallback, text);
    const [update] = rewriteHistory(
      removed,
      history,
      [{ id: "B", findings: [{ ...old, body }], doctorQuestions: original.doctorQuestions }],
      [],
    );
    const next = update?.findings?.find((row) => row.kind === "change");
    expect(next?.body).toBe(
      unchecked ? `${text} ${uncheckedNote} ${methodNote}` : `${text} ${methodNote}`,
    );
    const hindi =
      "Hemoglobin का नतीजा पहले से ज़्यादा खराब है। अपने डॉक्टर से पूछें कि इस बदलाव की वजह क्या हो सकती है।";
    const hindiUnchecked =
      "MediWise इनमें से एक नतीजे को रेंज से नहीं जाँच सका, इसलिए यह बदलाव असली न भी हो। अपने डॉक्टर से दोनों नतीजे जाँचने को कहें।";
    const hindiMethod = "अलग-अलग लैब ने ये वैल्यू मापी हैं। जाँच का तरीका अलग हो सकता है। ध्यान से तुलना करें।";
    expect(localizeSharedText(next!.body)).toBe(
      unchecked ? `${hindi} ${hindiUnchecked} ${hindiMethod}` : `${hindi} ${hindiMethod}`,
    );
  },
);

test.each([
  ["hemoglobin", 21, 8, 14, 12],
  ["esr", 20, 40, 10, 15],
] as const)("a settled %s comparison shows its warning only when reopened", (key, a, b, c, d) => {
  const previous = bloodCount("2026-01-01", key, a, null, "Other Lab");
  const current = bloodCount("2026-02-01", key, b, "risk");
  const repeat = {
    ...bloodCount("2026-02-05", key, c, "optimal"),
    reportId: "repeat",
    linked: false,
  };
  const unchecked = {
    ...bloodCount("2026-02-07", key, d, null),
    reportId: "unchecked",
    linked: false,
  };
  const built = buildFindings(current, [previous], [], [repeat]);
  const findings = engineFindings(built.findings);
  const saved = findings.find((row) => row.kind === "change")!;
  const persisted = { findings, doctorQuestions: built.doctorQuestions, narrative: null };
  const sequence = { current, later: [repeat], typicalGap: null };
  const settled = settleReport("B", sequence, persisted);
  expect(settled.findings.some((row) => row.kind === "change")).toBe(false);
  expect(settled.settled).toMatchObject([{ kind: "change", state: "settled" }]);
  expect(settled.settled[0]).not.toHaveProperty("body");
  const reopened = settleReport("B", { ...sequence, later: [repeat, unchecked] }, persisted);
  expect(reopened.findings.find((row) => row.kind === "change")?.body).toBe(
    `${openFindingFallback} ${uncheckedNote} ${methodNote}`,
  );
  expect(saved.body).toBe(`Settled by the report of 5 Feb 2026. ${uncheckedNote} ${methodNote}`);
});

test.each([
  ["before", "2025-02-09", null, false],
  ["same day", "2025-02-10", null, true],
  ["after, inside the window", "2025-02-11", null, true],
  ["last day of the window", "2025-03-12", null, true],
  ["after, outside the window", "2025-03-13", null, false],
  ["linked before", "2025-02-09", "confirmed", true],
  ["proposed outside the window", "2025-03-13", "proposed", true],
  ["dismissed before", "2025-02-09", "dismissed", true],
] as const)("a removed visit %s affects marker and study bodies", (_, date, state, replace) => {
  const study = {
    id: "scan",
    kind: "ecg",
    bodyRegion: null,
    impression: "ST elevation.",
    measurements: [],
  };
  const current = { ...b, studies: [study] };
  const removed = { ...a, date, studies: [{ ...study, id: "repeat" }] };
  const clear = { ...study, id: "clear", impression: "Normal ECG." };
  const history = new Map([
    ["B", done(current)],
    ["C", done({ ...b, date: "2025-04-10", markers: [], studies: [clear] })],
  ]);
  const links = [{ earlierReportId: "B", laterReportId: "C", state: "dismissed" }];
  if (state) links.push({ earlierReportId: "B", laterReportId: "A", state });
  const { findings, doctorQuestions } = buildFindings(current, [], []);
  const original = findings.map((draft) => ({ ...draft, body: "Original explanation." }));
  const stored = [{ id: "B", findings: original, doctorQuestions }];
  const [update] = rewriteHistory(removed, history, stored, links);
  if (!replace) {
    expect(update).toBeUndefined();
    return;
  }
  const alert = findings.find((row) => row.kind === "study_alert")!;
  expect(update?.findings).toMatchObject([
    { kind: "study_alert", body: `${alert.fallback} ${alert.note}` },
    { kind: "risk", body: openFindingFallback },
  ]);
});

test.each([
  ["stored risk change", "risk", null, true, null],
  ["watch after confirmation", "risk", "watch", true, null],
  ["question without a finding", "risk", null, false, null],
  ["current watch despite a risk confirmation", "watch", "risk", true, null],
  ["TSH without a stored finding", "risk", null, false, "alone"],
  ["TSH with an older visit remaining", "risk", null, false, "older"],
  ["TSH settled by a later report", "risk", null, false, "settled"],
] as const)(
  "deleting a comparison uses the current marker status for %s",
  async (_, status, confirmation, keepBody, tsh) => {
    const pressure = (date: string, value: number, status: "watch" | "risk"): Visit => ({
      date,
      labName: "Sample Lab",
      markers: [
        {
          markerKey: "systolic_bp",
          unit: "mmHg",
          value,
          valueText: null,
          status,
          calibratedLow: null,
          calibratedHigh: 119,
        },
      ],
      studies: [],
    });
    const previous = tsh ? a : pressure(a.date, 132, "watch");
    const current = tsh ? b : pressure(b.date, status === "risk" ? 165 : 138, status);
    visits.set("A", previous);
    visits.set("B", current);
    const later = confirmation
      ? [pressure("2025-02-11", confirmation === "watch" ? 135 : 161, confirmation)]
      : [];
    for (const repeat of later) visits.set("C", repeat);
    const { findings, doctorQuestions } = buildFindings(
      current,
      [previous],
      [],
      later.map((repeat) => ({ ...repeat, reportId: "C", linked: false })),
    );
    expect(findings[0]).toMatchObject({ kind: "change", severity: confirmation ?? status });
    expect(doctorQuestions.join(" ")).toContain(tsh ? "went from 5.41" : "went from 132 mmHg");
    stored[0] = {
      id: "B",
      findings: keepBody ? [{ ...findings[0]!, body: "It rose from 132." }] : [],
      doctorQuestions,
    };
    if (tsh === "older") visits.set("older", visit("2023-03-10", 3.12, "optimal"));
    if (tsh === "settled") visits.set("C", visit("2025-02-11", 1.8, "optimal"));
    await deleteReport("owner", "A");
    expect(JSON.stringify(stored)).not.toMatch(/132|5\.41|2024/);
    if (tsh) {
      expect(stored[0]!.findings).toMatchObject([
        {
          kind: tsh === "older" ? "change" : "risk",
          citedKeys: ["tsh"],
          title: expect.stringContaining(tsh === "older" ? "3.12" : "10.23"),
          body: tsh === "settled" ? "Settled by the report of 11 Feb 2025." : openFindingFallback,
        },
      ]);
      const question = tsh === "older" ? "went from 3.12" : "is 10.23";
      expect(stored[0]!.doctorQuestions).toEqual(
        tsh === "settled" ? [] : [expect.stringContaining(question)],
      );
      return;
    }
    if (status === "watch") {
      expect(stored[0]).toEqual({ id: "B", findings: [], doctorQuestions: [] });
      return;
    }
    expect(stored[0]!.findings).toMatchObject([
      { kind: "risk", title: expect.stringContaining("165 mmHg"), body: openFindingFallback },
    ]);
    expect(stored[0]!.doctorQuestions).toEqual([
      "My Systolic blood pressure is 165 mmHg. Should we retest or investigate?",
    ]);
  },
);

test.each([true, false])(
  "a stable TSH value with worse status keeps its risk question after deletion (change stored: %s)",
  async (saved) => {
    const older = visit("2023-03-10", 10.23, "watch");
    older.markers[0]!.calibratedHigh = 5;
    visits.set("A0", older);
    if (!saved) stored[0]!.findings = [];
    expect(stored[0]!.doctorQuestions.join(" ")).toContain("went from 5.41");
    await deleteReport("owner", "A");
    expect(JSON.stringify(stored)).not.toMatch(/5\.41|2024/);
    expect(stored[0]!.findings).toMatchObject([{ kind: "change", citedKeys: ["tsh"] }]);
    expect(stored[0]!.doctorQuestions).toEqual([
      "My Thyroid stimulating hormone is 10.23 µIU/mL. Should we retest or investigate?",
    ]);
  },
);

test.each(["none", "change", "link"])(
  "a scan link preserves the ALT risk question after deletion (stored finding: %s)",
  async (saved) => {
    const alt = {
      markerKey: "alt",
      unit: "U/L",
      valueText: null,
      calibratedLow: null,
      calibratedHigh: 33,
    };
    const previous: Visit = { ...a, markers: [{ ...alt, value: 23, status: "optimal" }] };
    const current: Visit = {
      ...b,
      markers: [{ ...alt, value: 80, status: "risk" }],
      studies: [
        {
          id: "scan",
          kind: "ultrasound",
          bodyRegion: null,
          impression: "Grade I fatty liver.",
          measurements: [],
        },
      ],
    };
    visits.set("A", previous);
    visits.set("B", current);
    const { findings, doctorQuestions } = buildFindings(current, [previous], []);
    expect(findings.find((row) => row.kind === "link")?.citedKeys).toContain("alt");
    expect(doctorQuestions.join(" ")).toContain("My ALT (SGPT) went from 23 U/L");
    stored[0] = {
      id: "B",
      findings: findings
        .filter((row) => row.kind === saved)
        .map((row) => ({ ...row, body: saved === "link" ? "Review scan." : "It rose from 23." })),
      doctorQuestions,
    };
    await deleteReport("owner", "A");
    expect(stored[0]!.doctorQuestions.join(" ")).not.toMatch(/23|2024|went from/);
    expect(stored[0]!.doctorQuestions).toContain(
      "My ALT (SGPT) is 80 U/L. Should we retest or investigate?",
    );
  },
);

test("a change past the finding cap still leaves its current risk and question", async () => {
  const studies = Array.from({ length: 12 }, (_, index) => ({
    id: String(index),
    kind: "ecg",
    bodyRegion: null,
    impression: "ST elevation.",
    measurements: [],
  }));
  const current = { ...b, studies };
  visits.set("B", current);
  expect(buildFindings(current, [], []).findings).toHaveLength(12);
  await deleteReport("owner", "A");
  expect(stored[0]!.findings).toContainEqual(
    expect.objectContaining({ kind: "risk", citedKeys: ["tsh"], rank: 12 }),
  );
  expect(stored[0]!.doctorQuestions).toContainEqual(expect.stringContaining("10.23"));
});

test("a stale save rejects changed facts or settlement even with the same title", () => {
  const later = { ...visit("2025-02-11", 12.87, "risk"), reportId: "C", linked: false };
  const draft = buildFindings(b, [], [], [later]).findings[0]!;
  const first = { drafts: [draft], findings: [{ ...draft, body: "The repeat was 12.87." }] };
  const settlement = { ...draft.settlement!, reportId: "other" };
  for (const changed of [
    { ...draft, settlement },
    { ...draft, facts: ["Different facts."] },
  ]) {
    expect(engineFindings([changed], first)).toMatchObject([{ body: openFindingFallback }]);
  }
  expect(engineFindings([{ ...draft, rank: 3 }], first)).toMatchObject([
    { rank: 3, body: "The repeat was 12.87." },
  ]);
});

const repeats = [
  { value: 164, severity: "risk" },
  { value: 132, severity: "watch" },
] as const;

function savedRepeat(value: number, severity: "risk" | "watch") {
  const marker = { ...a.markers[0]!, markerKey: "systolic_bp", unit: "mmHg" };
  visits.set("A", { ...a, markers: [{ ...marker, value: 115, status: "optimal" }] });
  visits.set("B", { ...b, date: "2024-03-11", markers: [{ ...marker, value: 118 }] });
  const title = `Systolic blood pressure ${value} mmHg has ${severity} status`;
  const questions =
    severity === "risk"
      ? [`My Systolic blood pressure is ${value} mmHg. Should we retest or investigate?`]
      : [];
  stored = [
    {
      id: "A",
      findings: [
        {
          kind: "risk",
          severity,
          title,
          body: "Private comparison with B.",
          citedKeys: ["systolic_bp"],
          citedStudyIds: [],
          rank: 0,
        },
      ],
      doctorQuestions: questions,
    },
  ];
  return { title, questions };
}

test.each(repeats)("deletion keeps a printed $severity repeat", async ({ value, severity }) => {
  const { title, questions } = savedRepeat(value, severity);
  await deleteReport("owner", "B");
  expect(stored[0]?.findings).toMatchObject([{ title, severity, body: openFindingFallback }]);
  expect(stored[0]?.doctorQuestions).toEqual(questions);
});

test.each(repeats)(
  "shares show the $severity repeat without history",
  async ({ value, severity }) => {
    const { title, questions } = savedRepeat(value, severity);
    const { token } = await createShare("owner", "A", 1);
    const { report } = await getSharedExport(token);
    expect(report.findings).toMatchObject([{ title, severity }]);
    expect(report.doctorQuestions).toEqual(questions);
    expect(JSON.stringify(report)).not.toContain("Private comparison");
  },
);

test("a rewrite preserves the risk question when a held count follows a normal repeat", () => {
  const low = {
    ...b.markers[0]!,
    markerKey: "neutrophils_abs",
    unit: "10^3/µL",
    value: 0.6,
    calibratedLow: 2,
    calibratedHigh: 7,
  };
  const current = { ...b, markers: [low] };
  const normal = { ...low, value: 4, status: "optimal" as const };
  const held = { ...normal, status: null, calibratedLow: null, calibratedHigh: null };
  const history = new Map([
    ["B", done(current)],
    ["C", done({ ...b, date: "2025-02-11", markers: [normal] })],
    ["D", done({ ...b, date: "2025-04-10", markers: [held] })],
  ]);
  const risk = buildFindings(current, [], []);
  const findings = engineFindings(risk.findings);
  const removed = { ...current, date: "2025-02-12", reportId: "A" };
  const report = { id: "B", findings, doctorQuestions: [] };
  expect(risk.doctorQuestions.length).toBeGreaterThan(0);
  expect(rewriteHistory(removed, history, [report], [])[0]?.doctorQuestions).toEqual(
    risk.doctorQuestions,
  );
});

test("a wording change alone does not rewrite stored questions on deletion", () => {
  const { patterns } = runEngine({
    profile: { ageYears: 40, sex: "male", ancestry: "unknown" },
    values: [{ markerKey: "hba1c", rawName: "HbA1c", value: 6, unit: "%" }],
  });
  const current = visit("2025-01-01", 6, "watch");
  current.markers.push({
    markerKey: "glucose_fasting",
    value: 50,
    status: "risk",
    valueText: null,
    unit: "mg/dL",
    calibratedLow: 70,
    calibratedHigh: 99,
  });
  const built = buildFindings(current, [], patterns);
  const doctorQuestions = built.doctorQuestions.map((text) =>
    text.startsWith("A blood sugar value")
      ? "My blood sugar is in the prediabetes range. How often should I retest it?"
      : text,
  );
  expect(doctorQuestions).toContain(patterns[0]!.askDoctor[0]);
  const history = new Map([["B", { ...done(current), patterns }]]);
  const saved = [{ id: "B", findings: engineFindings(built.findings), doctorQuestions }];
  expect(rewriteHistory(a, history, saved, [])).toEqual([]);
});
