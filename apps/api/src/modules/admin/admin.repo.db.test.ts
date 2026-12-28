import { eq, like } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { expect, onTestFinished, test } from "vitest";
import { db } from "../../db/client.js";
import {
  jobs,
  profiles,
  reportFiles,
  reportMarkers,
  reports,
  storageDeletions,
  userKeys,
} from "../../db/schema.js";
import { forgetUserKey } from "../../db/user-keys.js";
import { reportUsage } from "../extraction/index.js";
import { countRecentReads, listAbandonedReportIds, listFailedReports } from "./admin.repo.js";

const keyedMarker = (reportId: string) => ({ reportId, markerKey: "tsh", rawName: "TSH" });

test("only a failed report with a dropped original cannot be retried", async () => {
  const userId = randomUUID();
  const profileId = randomUUID();
  await db.insert(profiles).values({
    id: profileId,
    ownerUserId: userId,
    name: "Test profile",
    relation: "self",
    ancestry: "south_asian",
  });
  onTestFinished(async () => {
    await db.delete(profiles).where(eq(profiles.id, profileId));
    await db.delete(storageDeletions).where(like(storageDeletions.storagePath, `${userId}/%`));
    await db.delete(userKeys).where(eq(userKeys.userId, userId));
    forgetUserKey(userId);
  });
  const dropped = randomUUID();
  const retryable = randomUUID();
  const report = { profileId, sourceKind: "pdf", status: "failed" } as const;
  await db.insert(reports).values([
    { ...report, id: dropped },
    { ...report, id: retryable },
  ]);
  const file = { mime: "application/pdf", size: 100 };
  await db.insert(reportFiles).values([
    { ...file, reportId: dropped, storagePath: `${userId}/0.pdf`, skipReason: "identity" },
    { ...file, reportId: retryable, storagePath: `${userId}/1.pdf` },
    {
      ...file,
      reportId: retryable,
      storagePath: `${userId}/2.pdf`,
      pageIndex: 1,
      skipReason: "identity",
      pageClasses: ["identity_document"],
    },
  ]);

  const failed = await listFailedReports(50);
  expect(failed.find(({ id }) => id === dropped)?.canRetry).toBe(false);
  expect(failed.find(({ id }) => id === retryable)?.canRetry).toBe(true);
});

test("failed reads and failed steps have separate limits and share newest-first order", async () => {
  const userId = randomUUID();
  const profileId = randomUUID();
  await db.insert(profiles).values({
    id: profileId,
    ownerUserId: userId,
    name: "Test profile",
    relation: "self",
    ancestry: "south_asian",
  });
  onTestFinished(async () => {
    await db.delete(profiles).where(eq(profiles.id, profileId));
    await db.delete(userKeys).where(eq(userKeys.userId, userId));
    forgetUserKey(userId);
  });
  const report = (day: number, status: "done" | "failed") => ({
    id: randomUUID(),
    profileId,
    sourceKind: "pdf" as const,
    createdAt: new Date(Date.UTC(2031, 0, day)),
    status,
    narrativeStatus: status === "done" ? ("failed" as const) : null,
  });
  const empty = report(8, "done");
  const unmatched = report(7, "done");
  const newest = report(6, "done");
  const retryable = report(5, "failed");
  const step = report(4, "done");
  const olderStep = report(3, "done");
  const older = report(2, "failed");
  await db
    .insert(reports)
    .values([empty, unmatched, newest, retryable, step, olderStep, older, report(1, "failed")]);
  await db
    .insert(reportMarkers)
    .values([
      { reportId: unmatched.id, markerKey: null, rawName: "Unknown A" },
      { reportId: unmatched.id, markerKey: null, rawName: "Unknown B" },
      { reportId: newest.id, markerKey: null, rawName: "Unknown A" },
      keyedMarker(newest.id),
      keyedMarker(step.id),
      keyedMarker(olderStep.id),
    ]);

  const ids = (await listFailedReports(50)).map(({ id }) => id);
  expect(ids).not.toContain(empty.id);
  expect(ids).not.toContain(unmatched.id);
  expect(ids).toContain(newest.id);
  expect(await listFailedReports(2)).toMatchObject([
    { id: newest.id },
    { id: retryable.id, canRetry: true },
    { id: step.id },
    { id: older.id, canRetry: true },
  ]);
});

test("done reports show failed steps only from the current read", async () => {
  const userId = randomUUID();
  const profileId = randomUUID();
  await db.insert(profiles).values({
    id: profileId,
    ownerUserId: userId,
    name: "Test profile",
    relation: "self",
    ancestry: "south_asian",
  });
  onTestFinished(async () => {
    await db.delete(jobs).where(eq(jobs.userId, userId));
    await db.delete(profiles).where(eq(profiles.id, profileId));
    await db.delete(userKeys).where(eq(userKeys.userId, userId));
    forgetUserKey(userId);
  });
  const narrative = randomUUID();
  const findings = randomUUID();
  const both = randomUUID();
  const recovered = randomUUID();
  const pending = randomUUID();
  const unmatched = randomUUID();
  const report = { profileId, sourceKind: "pdf", status: "done" } as const;
  const at = (day: number) => new Date(Date.UTC(2030, 0, day));
  await db.insert(reports).values([
    { ...report, id: narrative, narrativeStatus: "failed", createdAt: at(1) },
    { ...report, id: findings, createdAt: at(2) },
    { ...report, id: both, narrativeStatus: "failed", createdAt: at(3) },
    { ...report, id: recovered, createdAt: at(4) },
    { ...report, id: pending, status: "processing", narrativeStatus: "failed", createdAt: at(5) },
    { ...report, id: unmatched, narrativeStatus: "failed", createdAt: at(6) },
  ]);
  await db
    .insert(reportMarkers)
    .values([
      keyedMarker(narrative),
      keyedMarker(both),
      keyedMarker(pending),
      { reportId: unmatched, markerKey: null, rawName: "Unknown" },
    ]);
  const usage = reportUsage();
  Object.assign(usage.findings, { failed: 1 });
  const read = (reportId: string) => ({
    kind: "process_report",
    userId,
    payload: { reportId },
    status: "done" as const,
    createdAt: at(1),
    usage,
  });
  await db
    .insert(jobs)
    .values([
      read(findings),
      read(both),
      read(pending),
      read(unmatched),
      { ...read(recovered), updatedAt: at(4) },
      { ...read(recovered), createdAt: at(2), usage: reportUsage() },
      { ...read(recovered), kind: "other", createdAt: at(3) },
      { ...read(findings), kind: "other", createdAt: at(3), usage: null },
    ]);

  const done = (await listFailedReports(4)).filter((row) => row.status === "done");
  expect(done).toMatchObject([
    { id: unmatched, findingsFailed: true, narrativeFailed: false },
    { id: both, findingsFailed: true, narrativeFailed: true },
    { id: findings, findingsFailed: true, narrativeFailed: false },
    { id: narrative, narrativeFailed: true },
  ]);
  await db.delete(jobs).where(eq(jobs.userId, userId));
  const ids = (await listFailedReports(50)).map(({ id }) => id);
  expect(ids).not.toContain(findings);
  expect(ids).not.toContain(unmatched);
  expect(ids).toContain(both);
});

test("only finished report reads updated at or after the cutoff count", async () => {
  const userId = randomUUID();
  onTestFinished(async () => {
    await db.delete(jobs).where(eq(jobs.userId, userId));
  });
  const since = new Date("2099-01-01T12:00:00Z");
  const before = new Date(since.getTime() - 1);
  const inside = new Date(since.getTime() + 1);
  const read = {
    userId,
    kind: "process_report",
    payload: {},
    createdAt: before,
    updatedAt: inside,
  };
  await db.insert(jobs).values([
    { ...read, status: "failed", updatedAt: before },
    { ...read, status: "done", updatedAt: before },
    { ...read, status: "failed", updatedAt: since },
    { ...read, status: "failed" },
    { ...read, status: "done" },
    { ...read, status: "queued" },
    { ...read, status: "running" },
    { ...read, status: "paused_budget" },
    { ...read, kind: "reconcile_payment", status: "failed" },
    { ...read, kind: "other", status: "done" },
  ]);

  expect(await countRecentReads(since)).toEqual({ failed: 2, total: 3 });
  expect(await countRecentReads(new Date(inside.getTime() + 1))).toEqual({ failed: 0, total: 0 });
});

test("only unfinished reports whose newest read job failed are abandoned", async () => {
  const userId = randomUUID();
  const profileId = randomUUID();
  await db.insert(profiles).values({
    id: profileId,
    ownerUserId: userId,
    name: "Test profile",
    relation: "self",
    ancestry: "south_asian",
  });
  onTestFinished(async () => {
    await db.delete(jobs).where(eq(jobs.userId, userId));
    await db.delete(profiles).where(eq(profiles.id, profileId));
  });

  const report = (status: typeof reports.$inferSelect.status) => ({
    id: randomUUID(),
    profileId,
    sourceKind: "pdf" as const,
    status,
  });
  const queued = report("queued");
  const unfinished = [queued, report("processing"), report("paused")];
  const retried = report("queued");
  const withFailedRead = [
    ...unfinished,
    report("done"),
    report("failed"),
    report("draft"),
    retried,
  ];
  const unrelated = report("processing");
  const fixtures = [...withFailedRead, unrelated];
  await db.insert(reports).values(fixtures);
  const ids = new Set<string>(fixtures.map(({ id }) => id));
  const read = (reportId: string) => ({ kind: "process_report", userId, payload: { reportId } });
  await db.insert(jobs).values([
    ...withFailedRead.map(({ id }) => ({
      ...read(id),
      status: "failed" as const,
      createdAt: new Date("2026-01-01"),
      updatedAt: new Date("2026-01-04"),
    })),
    {
      ...read(retried.id),
      status: "queued",
      createdAt: new Date("2026-01-02"),
      updatedAt: new Date("2026-01-03"),
    },
    { ...read(queued.id), status: "failed", createdAt: new Date("2026-01-02") },
    { ...read(unrelated.id), kind: "other", status: "failed" },
  ]);

  const abandoned = await listAbandonedReportIds();
  expect(abandoned.filter((id) => ids.has(id))).toEqual(unfinished.map(({ id }) => id).sort());
});
