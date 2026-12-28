import { eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { beforeAll, beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { env } from "../../config/env.js";
import { db } from "../../db/client.js";
import { denseHistoryReports, insertDenseHistory } from "../../db/dense-history.js";
import {
  creditsLedger,
  findings,
  jobs,
  profiles,
  readUsage,
  reportFiles,
  reportMarkers,
  reports,
  studies,
  userKeys,
} from "../../db/schema.js";
import { cipherFor, forgetUserKey } from "../../db/user-keys.js";
import { log } from "../../middleware/logger.js";
import { reportUsage, stepUsage, usageTotals } from "../extraction/index.js";
import { getSpendSummary, stepCostCents, userCostCentsLastDay } from "../spend/index.js";
import * as repo from "./reports.repo.js";
import {
  deleteReport,
  getMarkerDetail,
  getReportDetail,
  listReports,
  listReportSiblings,
  translateReport,
} from "./reports.service.js";

const create = vi.hoisted(() => vi.fn());
vi.mock("../../lib/anthropic.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/anthropic.js")>()),
  anthropic: { messages: { create } },
}));

const dense = denseHistoryReports("2026-10-13");
const moonLabs = dense.findIndex((report) => report.labName === "Moon Labs");
const userId = randomUUID();
let ids: string[];

beforeAll(async () => {
  ({ reportIds: ids } = await insertDenseHistory(userId, dense));
});

beforeEach(() => {
  create.mockReset();
});

async function savedPanel(verdict: string) {
  const owner = randomUUID();
  const panel = dense[0]!;
  const marker = panel.markers.find((row) => !row.derived && row.status === "optimal")!;
  const saved = { ...panel, verdict, markers: [marker] };
  const { reportIds } = await insertDenseHistory(owner, [saved]);
  return { owner, reportId: reportIds[0]! };
}

const clearPanel = "All 1 markers sit in your calibrated ranges. Nothing needs to move first.";

async function twoLabFiles() {
  const { owner, reportId } = await savedPanel(clearPanel);
  const file = { reportId, mime: "application/pdf", size: 1 };
  const first = randomUUID();
  const second = randomUUID();
  await db.insert(reportFiles).values([
    { ...file, id: first, storagePath: `${reportId}/1.pdf`, pageClasses: ["lab_panel"] },
    {
      ...file,
      id: second,
      storagePath: `${reportId}/2.pdf`,
      pageIndex: 1,
      pageClasses: ["lab_panel", "lab_panel"],
    },
  ]);
  await db
    .update(reportMarkers)
    .set({ reportFileId: first })
    .where(eq(reportMarkers.reportId, reportId));
  return { owner, reportId, second };
}

test("the report list and detail count every lab page in an uncited file", async () => {
  const { owner, reportId } = await twoLabFiles();
  const detail = await getReportDetail(owner, reportId);
  const list = await listReports(owner, detail.profileId);
  const verdict = "1 of 1 markers sit in your calibrated ranges. We could not check 2 pages.";
  expect(detail).toMatchObject({ unchecked: true, verdict });
  expect(list.items).toMatchObject([{ id: reportId, verdict }]);
});

test.each(["duplicate", "identity", "not lab", "study", "cited", "legacy", "repeat", "zero"])(
  "a second file adds no lab warning for %s",
  async (reason) => {
    const { owner, reportId, second } = await twoLabFiles();
    const target = eq(reportFiles.id, second);
    if (reason === "duplicate" || reason === "identity") {
      await db.update(reportFiles).set({ skipReason: reason }).where(target);
    } else if (reason === "not lab") {
      await db
        .update(reportFiles)
        .set({ pageClasses: ["imaging_report"] })
        .where(target);
    } else if (reason === "study") {
      await db
        .insert(studies)
        .values({ reportId, reportFileId: second, pageIndex: 0, kind: "xray" });
    } else if (reason === "cited") {
      await db.insert(reportMarkers).values({ reportId, reportFileId: second, rawName: "Sample" });
    } else {
      const change =
        reason === "legacy" ? { reportFileId: null } : { note: reason === "zero" ? "" : "5 %" };
      await db.update(reportMarkers).set(change).where(eq(reportMarkers.reportId, reportId));
    }
    const detail = await getReportDetail(owner, reportId);
    expect(detail).not.toHaveProperty("unchecked");
    expect(detail.verdict).toBe(clearPanel);
    expect((await listReports(owner, detail.profileId)).items[0]?.verdict).toBe(clearPanel);
  },
);

test.each(["raw_image", "other"] as const)(
  "report detail replaces a saved all-clear for a %s page without rewriting the verdict",
  async (pageClass) => {
    const verdict = "All 1 markers sit in your calibrated ranges. Nothing needs to move first.";
    const { owner, reportId } = await savedPanel(verdict);
    await db.insert(reportFiles).values({
      reportId,
      storagePath: `${reportId}.pdf`,
      mime: "application/pdf",
      size: 1,
      pageClasses: ["lab_panel", pageClass],
    });
    const cipher = await cipherFor(owner);
    const sentences = [
      { text: "All 1 markers sit in your calibrated ranges.", markerKeys: [] },
      { text: "Nothing needs to move first.", markerKeys: [] },
    ];
    const narrative = { sections: [{ heading: "The headline", sentences }] };
    await db
      .update(reports)
      .set({ narrative: cipher.encryptJson(narrative) })
      .where(eq(reports.id, reportId));
    const detail = await getReportDetail(owner, reportId);
    expect
      .soft(detail.verdict)
      .toBe("1 of 1 markers sit in your calibrated ranges. We could not check 1 page.");
    const headline = detail.narrative?.sections.find(
      (section) => section.heading === "The headline",
    );
    const text = headline?.sentences.map((sentence) => sentence.text);
    expect.soft(text ?? []).not.toContain("Nothing needs to move first.");
    const [stored] = await db
      .select({ verdict: reports.verdict })
      .from(reports)
      .where(eq(reports.id, reportId));
    expect(stored?.verdict).toBe(verdict);
  },
);

test("report detail warns when a failed re-read dropped a file", async () => {
  const verdict = "All 1 markers sit in your calibrated ranges. Nothing needs to move first.";
  const { owner, reportId } = await savedPanel(verdict);
  const file = { reportId, mime: "application/pdf", size: 1 };
  await db.insert(reportFiles).values([
    { ...file, storagePath: `${reportId}/lab.pdf`, pageClasses: ["lab_panel"] },
    {
      ...file,
      storagePath: `${reportId}/dropped.pdf`,
      pageIndex: 1,
      pageClasses: null,
      skipReason: "identity",
    },
  ]);
  expect((await getReportDetail(owner, reportId)).verdict).toBe(
    "1 of 1 markers sit in your calibrated ranges. We could not check 1 page.",
  );
});

test.each([
  { saved: "1 study page", films: 1, expected: "1 page" },
  { saved: "2 study pages", films: 1, expected: "2 pages" },
  { saved: "1 study page", films: 2, expected: "2 pages" },
])("the larger count wins for $saved and $films films", async ({ saved, films, expected }) => {
  const summary = "1 of 1 markers sit in your calibrated ranges.";
  const verdict = `${summary} We could not check ${saved}.`;
  const { owner, reportId } = await savedPanel(verdict);
  await db.insert(reportFiles).values({
    reportId,
    storagePath: `${reportId}.pdf`,
    mime: "application/pdf",
    size: 1,
    pageClasses: ["lab_panel", ...Array.from({ length: films }, () => "raw_image" as const)],
  });
  expect((await getReportDetail(owner, reportId)).verdict).toBe(
    `${summary} We could not check ${expected}.`,
  );
});

test("the picker gets the newest 100 non-draft reports in descending creation order", async () => {
  const ownerUserId = randomUUID();
  const profileId = randomUUID();
  await db.insert(profiles).values({
    id: profileId,
    ownerUserId,
    name: (await cipherFor(ownerUserId)).encrypt("Sam"),
    relation: "self",
    ancestry: "unknown",
  });
  const rows = Array.from({ length: 101 }, (_, index) => ({
    id: randomUUID(),
    profileId,
    sourceKind: "pdf" as const,
    status: "done" as const,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, index)),
  }));
  await db
    .insert(reports)
    .values([
      ...rows,
      { profileId, sourceKind: "pdf", status: "draft", createdAt: new Date("2026-02-01") },
    ]);

  const { items } = await listReportSiblings(ownerUserId, profileId);
  const expected = rows.slice(1).reverse();
  expect(items.map((item) => item.id)).toEqual(expected.map((row) => row.id));
});

test("audit row 16: on a date with two reports, the marker page history keeps the point of the open report", async () => {
  const pointOn15Sep = async (reportId: string) => {
    const { history } = await getMarkerDetail(userId, reportId, "glucose_fasting");
    expect(history).toHaveLength(11);
    return history.find(({ collectedAt }) => collectedAt === "2026-09-15");
  };

  expect(await pointOn15Sep(ids[moonLabs]!)).toMatchObject({ reportId: ids[moonLabs], value: 95 });
  expect(await pointOn15Sep(ids[moonLabs + 1]!)).toMatchObject({
    reportId: ids[moonLabs + 1],
    value: 98,
  });
});

test("the monthly cap blocks new Hindi text without caching a failure and keeps cached Hindi available", async () => {
  const id = ids[0]!;
  const cipher = await cipherFor(userId);
  await db
    .update(reports)
    .set({ doctorQuestions: cipher.encryptJson(["When should I repeat the test?"]) })
    .where(eq(reports.id, id));
  const previous = env.CLAUDE_MONTHLY_CAP_CENTS;
  env.CLAUDE_MONTHLY_CAP_CENTS = 0;
  onTestFinished(() => {
    env.CLAUDE_MONTHLY_CAP_CENTS = previous;
  });

  await expect(translateReport(userId, id)).rejects.toMatchObject({
    status: 503,
    message: "We cannot write the Hindi text at the moment. Try again later.",
  });
  const [row] = await db.select().from(reports).where(eq(reports.id, id));
  expect(row?.translations).toBeNull();

  const text = { "When should I repeat the test?": "मुझे दोबारा जाँच कब करानी चाहिए?" };
  await db
    .update(reports)
    .set({ translations: cipher.encryptJson({ hi: { status: "done", text } }) })
    .where(eq(reports.id, id));
  await expect(translateReport(userId, id)).resolves.toEqual({ status: "done" });
  expect(create).not.toHaveBeenCalled();
});

async function prepareTranslation(id: string, owner = userId) {
  const cipher = await cipherFor(owner);
  await db
    .update(reports)
    .set({ doctorQuestions: cipher.encryptJson(["When should I repeat the test?"]) })
    .where(eq(reports.id, id));
  const before = await getSpendSummary();
  env.CLAUDE_MONTHLY_CAP_CENTS = before.costCents + 100;
  onTestFinished(() => {
    env.CLAUDE_MONTHLY_CAP_CENTS = before.capCents;
  });
  create.mockResolvedValue(hindiAnswer("मुझे दोबारा जाँच कब करानी चाहिए?"));
  return before;
}

function hindiAnswer(...texts: string[]) {
  const input = { items: texts.map((text, i) => ({ n: i + 1, text })) };
  return {
    stop_reason: "tool_use",
    content: [{ type: "tool_use", name: "write_hindi", input }],
    usage: { input_tokens: 10_000, output_tokens: 0 },
  };
}

test.each([
  [6, "doctor questions", false],
  [7, "narrative", false],
  [8, "findings", false],
  [9, "doctor questions", true],
] as const)(
  "Report %i rejects stale Hindi after a change to the %s (invalid answer = %s)",
  async (index, field, invalid) => {
    const id = ids[index]!;
    const cipher = await cipherFor(userId);
    await prepareTranslation(id);
    await db.insert(readUsage).values({ id: randomUUID(), reportId: id, usage: reportUsage() });
    const replace = async (text: string) => {
      if (field === "findings") {
        await db.delete(findings).where(eq(findings.reportId, id));
        await db.insert(findings).values({
          reportId: id,
          kind: "change",
          severity: "watch",
          title: cipher.encrypt("Your results"),
          body: cipher.encrypt(text),
          citedKeys: [],
          citedStudyIds: [],
          rank: 1,
        });
        return;
      }
      const sections = [{ heading: "The headline", sentences: [{ text, markerKeys: [] }] }];
      await db
        .update(reports)
        .set(
          field === "narrative"
            ? { narrative: cipher.encryptJson({ sections }) }
            : { doctorQuestions: cipher.encryptJson([text]) },
        )
        .where(eq(reports.id, id));
    };
    const next = "What do my results mean?";
    const answer = (text: string) =>
      hindiAnswer(
        ...(field === "findings" ? ["आपके नतीजे"] : []),
        text,
        ...(field === "doctor questions" ? [] : ["मुझे दोबारा जाँच कब करानी चाहिए?"]),
      );
    await replace("Do I need another test?");
    create.mockImplementationOnce(async () => {
      await replace(next);
      return invalid ? hindiAnswer("एक", "दो") : answer("क्या मुझे एक और टेस्ट चाहिए?");
    });
    const saved = async () => {
      const [row] = await db.select().from(reports).where(eq(reports.id, id));
      return row!.translations;
    };
    await expect(translateReport(userId, id)).rejects.toMatchObject({
      status: 409,
      message: "The report changed. Try again.",
    });
    expect(await saved()).toBeNull();
    const [cost] = await db.select().from(readUsage).where(eq(readUsage.reportId, id));
    expect(cost?.usage.translate?.inputTokens).toBe(10_000);

    const hindi = "मेरे नतीजों का क्या मतलब है?";
    create.mockResolvedValue(answer(hindi));
    await expect(translateReport(userId, id)).resolves.toEqual({ status: "done" });
    expect(cipher.decryptJson(await saved())).toMatchObject({
      hi: { status: "done", text: { [next]: hindi } },
    });
  },
);

test("Hindi rejects a change just after the paid call reads the report text", async () => {
  const id = ids[10]!;
  await prepareTranslation(id);
  const cipher = await cipherFor(userId);
  const read = repo.findReportInsights;
  const spy = vi
    .spyOn(repo, "findReportInsights")
    .mockImplementationOnce(read)
    .mockImplementationOnce(async (reportId) => {
      const insights = await read(reportId);
      await db
        .update(reports)
        .set({ doctorQuestions: cipher.encryptJson(["What do my results mean?"]) })
        .where(eq(reports.id, id));
      return insights;
    });
  onTestFinished(() => spy.mockRestore());

  await expect(translateReport(userId, id)).rejects.toMatchObject({
    status: 409,
    message: "The report changed. Try again.",
  });
  const [row] = await db.select().from(reports).where(eq(reports.id, id));
  expect(row?.translations).toBeNull();
});

test("Hindi waits for a report change to commit before it checks the text", async () => {
  const id = ids[11]!;
  await prepareTranslation(id);
  const cipher = await cipherFor(userId);
  let releaseAnswer!: () => void;
  const answer = new Promise<void>((resolve) => {
    releaseAnswer = resolve;
  });
  create.mockImplementationOnce(async () => {
    await answer;
    return hindiAnswer("मुझे दोबारा जाँच कब करानी चाहिए?");
  });
  const result = Promise.allSettled([translateReport(userId, id)]);
  try {
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce(), { timeout: 4_000 });
    await db.transaction(async (tx) => {
      const [writer] = await tx
        .update(reports)
        .set({ doctorQuestions: cipher.encryptJson(["What do my results mean?"]) })
        .where(eq(reports.id, id))
        .returning({ pid: sql<number>`pg_backend_pid()` });
      releaseAnswer();
      await vi.waitFor(
        async () => {
          const waiting = await db.select({ pid: sql<number>`pid` }).from(sql`pg_stat_activity`)
            .where(sql`datname = current_database() and wait_event_type = 'Lock'
            and ${writer!.pid} = any(pg_blocking_pids(pid))`);
          expect(waiting.length).toBeGreaterThan(0);
        },
        { timeout: 4_000 },
      );
    });
  } finally {
    releaseAnswer();
    await result;
  }
  expect(await result).toMatchObject([
    { status: "rejected", reason: { status: 409, message: "The report changed. Try again." } },
  ]);
  const [row] = await db.select().from(reports).where(eq(reports.id, id));
  expect(row?.translations).toBeNull();
}, 15_000);

test("five stale Hindi saves do not count toward the Claude failure limit", async () => {
  const owner = randomUUID();
  const { profileId, reportIds } = await insertDenseHistory(owner, dense.slice(0, 1));
  const id = reportIds[0]!;
  onTestFinished(async () => {
    create.mockReset();
    forgetUserKey(owner);
    await db.delete(jobs).where(eq(jobs.userId, owner));
    await db.delete(profiles).where(eq(profiles.id, profileId));
    await db.delete(userKeys).where(eq(userKeys.userId, owner));
  });
  const cipher = await cipherFor(owner);
  await prepareTranslation(id, owner);

  for (let i = 0; i < 5; i++) {
    create.mockImplementationOnce(async () => {
      await db
        .update(reports)
        .set({ doctorQuestions: cipher.encryptJson(["When should I repeat the test?"]) })
        .where(eq(reports.id, id));
      return hindiAnswer("मुझे दोबारा जाँच कब करानी चाहिए?");
    });
    await expect(translateReport(owner, id)).rejects.toMatchObject({
      status: 409,
      message: "The report changed. Try again.",
    });
  }
  await expect(translateReport(owner, id)).resolves.toEqual({ status: "done" });
});

test("Monthly spend includes a refused Hindi translation.", async () => {
  const id = ids[1]!;
  const before = await prepareTranslation(id);
  create.mockResolvedValue({
    stop_reason: "refusal",
    content: [],
    usage: { input_tokens: 10_000, output_tokens: 1 },
  });

  await expect(translateReport(userId, id)).rejects.toThrow("Claude declined");

  expect(create).toHaveBeenCalledOnce();
  expect((await getSpendSummary()).costCents).toBeGreaterThan(before.costCents);
});

test.each([true, false])(
  "Hindi counts once this month and in the admin report cost (prior month read = %s)",
  async (priorMonth) => {
    const id = ids[priorMonth ? 2 : 3]!;
    const usage = reportUsage();
    usage.extract.inputTokens = 100_000;
    const legacy = { ...usage.narrative, outputTokens: 20_000 };
    if (priorMonth) usage.translate = legacy;
    const timestamp = priorMonth ? sql`now() - interval '1 month'` : sql`now()`;
    await db.insert(jobs).values({
      kind: "process_report",
      status: "done",
      userId,
      payload: { userId, reportId: id },
      usage,
      ...usageTotals(usage),
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    const before = await prepareTranslation(id);
    const admin = env.ADMIN_USER_ID;
    env.ADMIN_USER_ID = userId;
    onTestFinished(() => {
      env.ADMIN_USER_ID = admin;
    });

    await expect(translateReport(userId, id)).resolves.toEqual({ status: "done" });

    const cost = stepCostCents({
      ...stepUsage(env.ANTHROPIC_NARRATIVE_MODEL),
      inputTokens: 10_000,
    });
    const after = await getSpendSummary();
    expect(after.costCents).toBeCloseTo(before.costCents + cost);
    expect(after.reads).toBe(before.reads);
    const readCost = stepCostCents(usage.extract) + (priorMonth ? stepCostCents(legacy) : 0);
    expect(await getReportDetail(userId, id)).toMatchObject({
      costCents: readCost + cost,
    });
    const rows = await db
      .select()
      .from(jobs)
      .where(sql`${jobs.payload}->>'translationOf' = ${id}`);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "lost_usage", status: "failed", userId });
    expect(rows[0]?.usage?.translate).not.toHaveProperty("rejections");
    expect(rows[0]?.payload).toEqual({ userId, translationOf: id });
  },
);

test("the admin report cost is null when only Hindi usage remains", async () => {
  const id = ids[5]!;
  await prepareTranslation(id);
  const admin = env.ADMIN_USER_ID;
  env.ADMIN_USER_ID = userId;
  onTestFinished(() => {
    env.ADMIN_USER_ID = admin;
  });

  await expect(translateReport(userId, id)).resolves.toEqual({ status: "done" });
  expect(await getReportDetail(userId, id)).toMatchObject({ costCents: null });
});

test("a failed cost insert leaves the Hindi translation available", async () => {
  const id = ids[4]!;
  await prepareTranslation(id);
  const errors = vi.spyOn(log, "error").mockImplementation(() => {});
  onTestFinished(() => errors.mockRestore());
  await db.execute(sql`
    CREATE FUNCTION test_reject_lost_usage() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION 'Offline';
    END;
    $$
  `);
  onTestFinished(async () => {
    await db.execute(sql`DROP TRIGGER IF EXISTS test_reject_lost_usage ON jobs`);
    await db.execute(sql`DROP FUNCTION test_reject_lost_usage()`);
  });
  await db.execute(sql`
    CREATE TRIGGER test_reject_lost_usage BEFORE INSERT ON jobs
    FOR EACH ROW WHEN (NEW.kind = 'lost_usage')
    EXECUTE FUNCTION test_reject_lost_usage()
  `);

  await expect(translateReport(userId, id)).resolves.toEqual({ status: "done" });
  await expect(translateReport(userId, id)).resolves.toEqual({ status: "done" });
  expect(errors).toHaveBeenCalledOnce();
  expect(errors).toHaveBeenCalledWith(
    expect.stringMatching(
      /^spend step=lost_usage input_tokens=10000 output_tokens=0 unrecorded_calls=0 error=.*: Offline$/s,
    ),
  );
  expect(create).toHaveBeenCalledOnce();
});

test("deleting a report paused by the monthly cap preserves its daily cost", async () => {
  const owner = randomUUID();
  const { profileId } = await insertDenseHistory(owner, []);
  const reportId = randomUUID();
  onTestFinished(async () => {
    forgetUserKey(owner);
    await db.delete(jobs).where(eq(jobs.userId, owner));
    await db.delete(profiles).where(eq(profiles.id, profileId));
    await db.delete(userKeys).where(eq(userKeys.userId, owner));
  });
  await db.insert(reports).values({
    id: reportId,
    profileId,
    sourceKind: "pdf",
    status: "paused",
  });
  const usage = reportUsage();
  usage.extract.inputTokens = 100_000;
  await db.insert(jobs).values({
    userId: owner,
    kind: "process_report",
    status: "paused_budget",
    payload: { userId: owner, reportId },
    usage,
    ...usageTotals(usage),
  });
  const cost = stepCostCents(usage.extract);
  expect(await userCostCentsLastDay(owner)).toBeCloseTo(cost, 8);

  await deleteReport(owner, reportId);

  expect(await db.$count(reports, eq(reports.id, reportId))).toBe(0);
  expect(await userCostCentsLastDay(owner)).toBeCloseTo(cost, 8);
});

test.each([
  { history: [], blocked: false, refund: false },
  { history: ["failed", "done"], blocked: false, refund: false },
  { history: ["done", "failed"], blocked: false, refund: true },
  { history: ["queued"], blocked: true, refund: false },
  { history: ["running"], blocked: true, refund: false },
  { history: ["paused_budget"], blocked: true, refund: false },
  { history: ["running", "done"], blocked: true, refund: false },
] as const)("jobs $history set deletion and refund eligibility", async (scenario) => {
  const { history, blocked, refund } = scenario;
  const owner = randomUUID();
  const { profileId } = await insertDenseHistory(owner, []);
  const reportId = randomUUID();
  onTestFinished(async () => {
    forgetUserKey(owner);
    await db.delete(creditsLedger).where(eq(creditsLedger.userId, owner));
    await db.delete(jobs).where(eq(jobs.userId, owner));
    await db.delete(profiles).where(eq(profiles.id, profileId));
    await db.delete(userKeys).where(eq(userKeys.userId, owner));
  });
  await db.insert(reports).values({
    id: reportId,
    profileId,
    sourceKind: "pdf",
    status: "processing",
  });
  await db.insert(creditsLedger).values({ userId: owner, reportId, delta: -1, reason: "upload" });
  for (const [index, status] of history.entries()) {
    await db.insert(jobs).values({
      userId: owner,
      kind: "process_report",
      payload: { userId: owner, reportId },
      status,
      createdAt: new Date(Date.UTC(2025, 0, 1, 0, index)),
    });
  }

  const otherId = randomUUID();
  await db.insert(reports).values({ id: otherId, profileId, sourceKind: "pdf", status: "done" });
  await db.insert(jobs).values({
    userId: owner,
    kind: "process_report",
    payload: { userId: owner, reportId: otherId },
    status: refund ? "done" : "failed",
    createdAt: new Date("2025-01-02"),
  });

  if (blocked) await expect(deleteReport(owner, reportId)).rejects.toMatchObject({ status: 409 });
  else await deleteReport(owner, reportId);

  expect(await db.$count(reports, eq(reports.id, reportId))).toBe(blocked ? 1 : 0);
  const ledger = await db
    .select({ reason: creditsLedger.reason, delta: creditsLedger.delta })
    .from(creditsLedger)
    .where(eq(creditsLedger.reportId, reportId));
  expect(ledger.filter((row) => row.reason === "refund")).toEqual(
    refund ? [{ reason: "refund", delta: 1 }] : [],
  );
});

test("hemoglobin history adds assessed printed spellings and skips unchecked fluid in gm%", async () => {
  const owner = randomUUID();
  const readings = [
    { value: 1, unit: "gm%", status: null },
    { value: 14, unit: "gm%", status: "optimal" },
    { value: 12, unit: "g/dL", status: "watch" },
  ] as const;
  const history = readings.map((reading, index) => ({
    ...dense[index]!,
    collectedAt: `2026-0${index + 1}-01`,
    markers: [
      {
        ...reading,
        markerKey: "hemoglobin",
        rawName: "Hemoglobin",
        valueText: null,
        labRangeLow: null,
        labRangeHigh: null,
        calibratedLow: reading.status ? 13 : null,
        calibratedHigh: reading.status ? 17 : null,
        derived: false,
      },
    ],
  }));
  const { reportIds } = await insertDenseHistory(owner, history);
  const detail = await getMarkerDetail(owner, reportIds[2]!, "hemoglobin");
  expect(detail.history.map(({ value }) => value)).toEqual([14, 12]);
});
