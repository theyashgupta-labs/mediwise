import { patterns } from "@mediwise/engine";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { db } from "../../db/client.js";
import {
  findings,
  profiles,
  reportFiles,
  reportLinks,
  reportMarkers,
  reports,
  studies,
} from "../../db/schema.js";
import { cipherFor } from "../../db/user-keys.js";
import { getReportDetail } from "../reports/index.js";
import { exportMe } from "./me.service.js";

async function savedReport() {
  const ownerUserId = randomUUID();
  const profileId = randomUUID();
  const reportId = randomUUID();
  const reportFileId = randomUUID();
  await db.insert(profiles).values({
    id: profileId,
    ownerUserId,
    name: "Mira Sample",
    relation: "self",
    ancestry: "unknown",
  });
  await db.insert(reports).values({
    id: reportId,
    profileId,
    status: "done",
    sourceKind: "pdf",
    verdict: "All 1 markers sit in your calibrated ranges. Nothing needs to move first.",
  });
  await db.insert(reportFiles).values({
    id: reportFileId,
    reportId,
    storagePath: `${reportId}.pdf`,
    mime: "application/pdf",
    size: 1,
    pageClasses: ["lab_panel", "raw_image"],
  });
  await db.insert(reportMarkers).values({
    reportId,
    reportFileId,
    markerKey: "ferritin",
    rawName: "Ferritin",
    value: 65,
    unit: "ng/mL",
    status: "optimal",
  });

  return { ownerUserId, profileId, reportId, reportFileId };
}

test("the account download warns about a film even without file links", async () => {
  const { ownerUserId, reportId } = await savedReport();
  const download = await exportMe(ownerUserId);
  expect(download.reports).toMatchObject([
    {
      id: reportId,
      verdict: "1 of 1 markers sit in your calibrated ranges. We could not check 1 page.",
    },
  ]);
});

test("a repeat note keeps only the film warning in the account download", async () => {
  const { ownerUserId, reportId } = await savedReport();
  await db.insert(reportFiles).values({
    reportId,
    storagePath: `${reportId}/second.pdf`,
    mime: "application/pdf",
    pageIndex: 1,
    size: 1,
    pageClasses: ["lab_panel"],
  });
  const before = await exportMe(ownerUserId);
  expect(before.reports[0]?.verdict).toContain("We could not check 2 pages.");
  await db
    .update(reportMarkers)
    .set({ note: "65 ng/mL" })
    .where(eq(reportMarkers.reportId, reportId));
  const after = await exportMe(ownerUserId);
  expect(after.reports[0]?.verdict).toContain("We could not check 1 page.");
});

async function savedRisk() {
  const report = await savedReport();
  const { ownerUserId, reportId } = report;
  await db.update(reports).set({ collectedAt: "2025-03-01" }).where(eq(reports.id, reportId));
  await db
    .update(reportMarkers)
    .set({ value: 5, status: "risk" })
    .where(eq(reportMarkers.reportId, reportId));
  const cipher = await cipherFor(ownerUserId);
  const finding = {
    id: randomUUID(),
    reportId,
    kind: "risk" as const,
    severity: "risk" as const,
    title: "Ferritin 5 ng/mL has risk status",
    body: "A later report settles this finding.",
    citedKeys: ["ferritin"],
    citedStudyIds: [],
    rank: 4,
  };
  await db.insert(findings).values({
    ...finding,
    title: cipher.encrypt(finding.title),
    body: cipher.encrypt(finding.body),
  });
  return { ...report, finding };
}

test("the download reopens a risk when no later report settles it", async () => {
  const { ownerUserId, reportId, finding } = await savedRisk();
  const detail = await getReportDetail(ownerUserId, reportId);
  const { body } = detail.findings[0]!;
  expect(body).not.toBe(finding.body);
  const download = await exportMe(ownerUserId);
  expect(download.findings).toEqual([{ ...finding, body }]);
});

test("the download hedges an old scan link as the report page does", async () => {
  const { ownerUserId, reportId } = await savedReport();
  const cipher = await cipherFor(ownerUserId);
  const oldTitle = "Fatty liver on the scan";
  const oldBody = "The scan shows a fatty liver.";
  await db.insert(findings).values({
    reportId,
    kind: "link",
    severity: "watch",
    title: cipher.encrypt(oldTitle),
    body: cipher.encrypt(oldBody),
    citedKeys: [],
    citedStudyIds: [],
    rank: 2,
  });
  const detail = await getReportDetail(ownerUserId, reportId);
  const { title, body } = detail.findings[0]!;
  expect(title).not.toBe(oldTitle);
  expect(body).not.toBe(oldBody);
  const download = await exportMe(ownerUserId);
  expect(download.findings).toMatchObject([{ title, body, rank: 2 }]);
});

async function repeatedRisk(status: "optimal" | "watch") {
  const report = await savedRisk();
  const { profileId, reportId } = report;
  const laterReportId = randomUUID();
  await db.insert(reports).values({
    id: laterReportId,
    profileId,
    status: "done",
    sourceKind: "pdf",
    collectedAt: "2025-03-08",
  });
  await db.insert(reportMarkers).values({
    reportId: laterReportId,
    markerKey: "ferritin",
    rawName: "Ferritin",
    value: status === "optimal" ? 65 : 25,
    unit: "ng/mL",
    status,
  });
  await db.insert(reportLinks).values({
    earlierReportId: reportId,
    laterReportId,
    kind: "repeat",
    createdBy: "user",
    state: "confirmed",
  });
  return { ...report, laterReportId };
}

test("the download keeps a risk that a linked later report settles", async () => {
  const { ownerUserId, reportId, finding, laterReportId } = await repeatedRisk("optimal");
  const detail = await getReportDetail(ownerUserId, reportId);
  expect(detail.settled).toMatchObject([
    { title: finding.title, later: { reportId: laterReportId } },
  ]);
  const download = await exportMe(ownerUserId);
  const { state, earlier, later } = detail.settled[0]!;
  expect(download.findings).toEqual([
    { ...finding, body: "", sequence: { state, earlier, later } },
  ]);
});

test("the download uses the severity and sequence of the repeat on the report page", async () => {
  const { ownerUserId, reportId, finding } = await repeatedRisk("watch");
  const detail = await getReportDetail(ownerUserId, reportId);
  const { title, body, severity, sequence } = detail.findings[0]!;
  expect(severity).toBe("watch");
  expect(sequence?.state).toBe("confirmed");
  const download = await exportMe(ownerUserId);
  expect(download.findings).toEqual([{ ...finding, title, body, severity, sequence }]);
});

test("the download hedges, restores and removes questions as the report page does", async () => {
  const { ownerUserId, reportId, reportFileId } = await repeatedRisk("optimal");
  await db.insert(reportMarkers).values({
    reportId,
    reportFileId,
    markerKey: "tsh",
    rawName: "TSH",
    value: 12,
    unit: "mIU/L",
    status: "risk",
  });
  const cipher = await cipherFor(ownerUserId);
  const questions = [
    "My scan shows a fatty liver. Which tests should I repeat, and when?",
    "Should I repeat Ferritin?",
  ];
  await db
    .update(reports)
    .set({ doctorQuestions: cipher.encryptJson(questions) })
    .where(eq(reports.id, reportId));
  const detail = await getReportDetail(ownerUserId, reportId);
  expect(detail.doctorQuestions).toEqual([
    expect.stringContaining("Should we retest or investigate?"),
    expect.stringContaining("My scan report mentions a fatty liver"),
  ]);
  const download = await exportMe(ownerUserId);
  expect(download.reports.find(({ id }) => id === reportId)?.doctorQuestions).toEqual(
    detail.doctorQuestions,
  );
});

test("the download removes a stale alert headline and uses the report page verdict", async () => {
  const { ownerUserId, reportId } = await savedReport();
  const cipher = await cipherFor(ownerUserId);
  const stale = "Ask your doctor about a line in your ultrasound report.";
  const sentences = [{ text: stale, markerKeys: [] }];
  const verdict = "Ask your doctor about each other value outside its calibrated range.";
  await db
    .update(reports)
    .set({
      verdict,
      narrative: cipher.encryptJson({ sections: [{ heading: "The headline", sentences }] }),
    })
    .where(eq(reports.id, reportId));
  const detail = await getReportDetail(ownerUserId, reportId);
  expect(detail.narrative?.sections[0]?.sentences).toEqual([
    { text: detail.verdict, markerKeys: [] },
  ]);
  const download = await exportMe(ownerUserId);
  expect(download.reports[0]?.narrative).toEqual(detail.narrative);
  expect(download.reports[0]?.verdict).toBe(detail.verdict);
});

test("the download maps only the current English text to what the Hindi page shows", async () => {
  const { ownerUserId, reportId, finding } = await savedRisk();
  const cipher = await cipherFor(ownerUserId);
  const title = "फेरिटिन का स्तर कम है।";
  const text = { [finding.title]: title, [finding.body]: "पुराना विवरण" };
  await db
    .update(reports)
    .set({ translations: cipher.encryptJson({ hi: { status: "done", text } }) })
    .where(eq(reports.id, reportId));
  const en = await getReportDetail(ownerUserId, reportId, "en");
  const hi = await getReportDetail(ownerUserId, reportId, "hi");
  expect(hi.findings[0]?.title).toBe(title);
  expect(en.findings[0]?.body).not.toBe(finding.body);
  const shown = {
    [en.findings[0]!.title]: hi.findings[0]!.title,
    [en.findings[0]!.body]: hi.findings[0]!.body,
    ...Object.fromEntries(
      en.doctorQuestions.map((question, i) => [question, hi.doctorQuestions[i]]),
    ),
  };
  const download = await exportMe(ownerUserId);
  expect(download.reports[0]?.translations).toEqual({ hi: { status: "done", text: shown } });
});

test("the download translates the narrative and settled title as the Hindi page does", async () => {
  const { ownerUserId, reportId, finding } = await repeatedRisk("optimal");
  const cipher = await cipherFor(ownerUserId);
  const sentence = "The report includes a Ferritin result.";
  const sentences = [{ text: sentence, markerKeys: ["ferritin"] }];
  const text = {
    [sentence]: "रिपोर्ट में फेरिटिन का नतीजा है।",
    [finding.title]: "फेरिटिन 5 ng/mL जोखिम की श्रेणी में है।",
    [finding.body]: "पुराना विवरण",
  };
  await db
    .update(reports)
    .set({
      narrative: cipher.encryptJson({ sections: [{ heading: "What stands out", sentences }] }),
      translations: cipher.encryptJson({ hi: { status: "done", text } }),
    })
    .where(eq(reports.id, reportId));
  const en = await getReportDetail(ownerUserId, reportId, "en");
  const hi = await getReportDetail(ownerUserId, reportId, "hi");
  const english = en.narrative!.sections[0]!.sentences[0]!.text;
  const hindi = hi.narrative!.sections[0]!.sentences[0]!.text;
  expect(hindi).toBe(text[sentence]);
  expect(hi.settled[0]!.title).toBe(text[finding.title]);
  const download = await exportMe(ownerUserId);
  const report = download.reports.find(({ id }) => id === reportId);
  expect(report?.translations).toEqual({
    hi: {
      status: "done",
      text: { [english]: hindi, [en.settled[0]!.title]: hi.settled[0]!.title },
    },
  });
});

test("the download blanks a stored alert when the quoted study now reads as clear", async () => {
  const { ownerUserId, reportId, reportFileId } = await savedReport();
  const studyId = randomUUID();
  const quote = "The mass has resolved.";
  await db.insert(studies).values({
    id: studyId,
    reportId,
    reportFileId,
    kind: "ultrasound",
    bodyRegion: "Pelvis",
    pageIndex: 0,
    resultText: quote,
  });
  const cipher = await cipherFor(ownerUserId);
  const finding = {
    id: randomUUID(),
    reportId,
    kind: "study_alert" as const,
    severity: "risk" as const,
    citedKeys: [],
    citedStudyIds: [studyId],
    rank: 0,
  };
  await db.insert(findings).values({
    ...finding,
    title: cipher.encrypt(`Your ultrasound report says: "${quote}"`),
    body: cipher.encrypt(quote),
  });
  const detail = await getReportDetail(ownerUserId, reportId);
  expect(detail.findings).toEqual([]);
  expect(detail.settled).toEqual([]);
  const download = await exportMe(ownerUserId);
  expect(download.findings).toEqual([{ ...finding, title: "", body: "" }]);
});

test("the download includes a risk the report page restores without a stored row", async () => {
  const { ownerUserId, reportId } = await savedReport();
  await db
    .update(reportMarkers)
    .set({ value: 5, status: "risk" })
    .where(eq(reportMarkers.reportId, reportId));
  const detail = await getReportDetail(ownerUserId, reportId);
  const { kind, severity, title, body, citedKeys, citedStudyIds } = detail.findings[0]!;
  const download = await exportMe(ownerUserId);
  expect(download.findings).toEqual([
    { reportId, kind, severity, title, body, citedKeys, citedStudyIds },
  ]);
});

test("the download hides saved text while a report is queued", async () => {
  const { ownerUserId, reportId, finding } = await savedRisk();
  const cipher = await cipherFor(ownerUserId);
  const verdict = "Ask your doctor about each other value outside its calibrated range.";
  const question = "Should I repeat Ferritin?";
  const sentences = [{ text: finding.body, markerKeys: ["ferritin"] }];
  const text = { [question]: "क्या मुझे फेरिटिन की दोबारा जाँच करानी चाहिए?" };
  await db
    .update(reports)
    .set({
      status: "queued",
      verdict,
      patterns: [{ ...patterns[0]!, matched: [] }],
      doctorQuestions: cipher.encryptJson([question]),
      narrative: cipher.encryptJson({ sections: [{ heading: "The headline", sentences }] }),
      translations: cipher.encryptJson({ hi: { status: "done", text } }),
    })
    .where(eq(reports.id, reportId));
  const detail = await getReportDetail(ownerUserId, reportId);
  expect(detail.findings).toEqual([]);
  expect(detail.verdict).not.toBe(verdict);
  const download = await exportMe(ownerUserId);
  expect(download.reports).toMatchObject([
    {
      id: reportId,
      verdict: detail.verdict,
      patterns: null,
      narrative: null,
      doctorQuestions: null,
      translations: null,
    },
  ]);
  expect(download.findings).toEqual([{ ...finding, title: "", body: "" }]);
});

async function linkedScans(resultText: string, impressionText: string, laterText: string) {
  const { ownerUserId, profileId, reportId, reportFileId } = await savedReport();
  const laterReportId = randomUUID();
  const laterFileId = randomUUID();
  const studyId = randomUUID();
  await db.update(reports).set({ collectedAt: "2025-03-01" }).where(eq(reports.id, reportId));
  await db.insert(reports).values({
    id: laterReportId,
    profileId,
    status: "done",
    sourceKind: "pdf",
    collectedAt: "2025-04-12",
  });
  await db.insert(reportFiles).values({
    id: laterFileId,
    reportId: laterReportId,
    storagePath: `${laterReportId}.pdf`,
    mime: "application/pdf",
    size: 1,
  });
  const scan = { kind: "ultrasound" as const, bodyRegion: "Pelvis", pageIndex: 0 };
  await db.insert(studies).values([
    {
      ...scan,
      id: studyId,
      reportId,
      reportFileId,
      impressionText,
      resultText,
    },
    {
      ...scan,
      reportId: laterReportId,
      reportFileId: laterFileId,
      impressionText: laterText,
    },
  ]);
  await db.insert(reportLinks).values({
    earlierReportId: reportId,
    laterReportId,
    kind: "repeat",
    createdBy: "user",
    state: "confirmed",
  });
  return { ownerUserId, reportId, studyId, laterReportId };
}

test("the download corrects an ultrasound alert even when a later scan settles it", async () => {
  const { ownerUserId, reportId, studyId } = await linkedScans(
    "The mass has resolved.",
    "Left adnexal mass.",
    "Normal study.",
  );
  const cipher = await cipherFor(ownerUserId);
  const oldTitle = 'Your ultrasound report says: "The mass has resolved."';
  const oldBody = "The mass has resolved.";
  await db.insert(findings).values({
    reportId,
    kind: "study_alert",
    severity: "risk",
    title: cipher.encrypt(oldTitle),
    body: cipher.encrypt(oldBody),
    citedKeys: [],
    citedStudyIds: [studyId],
    rank: 0,
  });
  const detail = await getReportDetail(ownerUserId, reportId);
  const download = await exportMe(ownerUserId);
  const { title, body } = download.findings[0]!;
  expect(title).toBe(detail.settled[0]!.title);
  expect(title).not.toBe(oldTitle);
  expect(body).not.toContain(oldBody);
});

test("the download and report page give the same warning for a withheld free T4", async () => {
  const { ownerUserId, reportId, reportFileId } = await savedReport();
  const thyroid = patterns.find(({ key }) => key === "subclinical_hypothyroidism")!;
  const cipher = await cipherFor(ownerUserId);
  await db.insert(reportMarkers).values({
    reportId,
    reportFileId,
    markerKey: "free_t4",
    rawName: "Free T4",
    value: 1.2,
    unit: "ng/dL",
    status: null,
    calibratedLow: 0.9,
    calibratedHigh: 1.7,
  });
  await db
    .update(reports)
    .set({
      patterns: [{ ...thyroid, matched: [] }],
      doctorQuestions: cipher.encryptJson(thyroid.askDoctor),
    })
    .where(eq(reports.id, reportId));
  const detail = await getReportDetail(ownerUserId, reportId);
  const download = await exportMe(ownerUserId);
  expect(download.reports[0]?.patterns).toEqual(detail.patterns);
  expect(download.reports[0]?.doctorQuestions).toEqual(detail.doctorQuestions);
  expect(download.reports[0]?.patterns?.[0]?.whatItSuggests).toContain(
    "MediWise could not check free T4.",
  );
});

test("the download and report page give the same warning for withheld ferritin", async () => {
  const { ownerUserId, reportId } = await savedReport();
  const pattern = patterns.find(({ key }) => key === "anaemia_of_inflammation")!;
  await db
    .update(reportMarkers)
    .set({ status: null, calibratedLow: 30, calibratedHigh: 150 })
    .where(eq(reportMarkers.reportId, reportId));
  await db
    .update(reports)
    .set({ patterns: [{ ...pattern, matched: [] }] })
    .where(eq(reports.id, reportId));
  const detail = await getReportDetail(ownerUserId, reportId);
  const download = await exportMe(ownerUserId);
  expect(download.reports[0]?.patterns).toEqual(detail.patterns);
  expect(download.reports[0]?.patterns?.[0]?.description).toContain(
    "MediWise could not check ferritin.",
  );
});
