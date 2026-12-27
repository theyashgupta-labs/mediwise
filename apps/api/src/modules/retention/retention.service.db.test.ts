import { eq, inArray, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { db } from "../../db/client.js";
import {
  creditsLedger,
  profiles,
  reportFiles,
  reports,
  storageDeletions,
} from "../../db/schema.js";
import { cipherFor } from "../../db/user-keys.js";
import { sweepIfDue } from "./retention.service.js";

const removed = vi.hoisted(() => new Set<string>());
vi.mock("../../lib/storage.js", () => ({
  remove: async (paths: string[]) => paths.forEach((path) => removed.add(path)),
}));

test("the sweep fails and refunds paused reports and protects completed reports", async () => {
  const ownerUserId = randomUUID();
  const profileId = randomUUID();
  const cipher = await cipherFor(ownerUserId);
  await db.insert(profiles).values({
    id: profileId,
    ownerUserId,
    name: cipher.encrypt("Test"),
    relation: "self",
    ancestry: "unknown",
  });
  const paused = randomUUID();
  const done = randomUUID();
  const queued = randomUUID();
  const processing = randomUUID();
  const ids = [paused, done, queued, processing];
  const report = { profileId, sourceKind: "pdf" as const };
  await db.insert(reports).values([
    { ...report, id: paused, status: "paused" },
    { ...report, id: done, status: "done" },
    { ...report, id: queued, status: "queued" },
    { ...report, id: processing, status: "processing" },
  ]);
  await db.insert(creditsLedger).values({
    userId: ownerUserId,
    reportId: paused,
    delta: -1,
    reason: "upload",
  });
  const path = (id: string) => `${ownerUserId}/${id}/0.pdf`;
  await db.insert(reportFiles).values(
    ids.map((reportId) => ({
      reportId,
      storagePath: path(reportId),
      size: 1,
      mime: "application/pdf",
    })),
  );
  await db.insert(storageDeletions).values(
    ids.map((id) => ({
      storagePath: path(id),
      verifyAfter: sql`now() + interval '129 minutes'`,
    })),
  );

  await sweepIfDue();

  const rows = await db.select().from(reports).where(inArray(reports.id, ids));
  const failed = rows.find((row) => row.id === paused);
  expect(failed?.status).toBe("failed");
  expect(cipher.decrypt(failed?.error)).toBe(
    "We could not remove the ID page, so we deleted every file of this report. Upload the report again.",
  );
  const ledger = await db.select().from(creditsLedger).where(eq(creditsLedger.reportId, paused));
  expect(ledger.map((row) => row.delta).sort()).toEqual([-1, 1]);
  expect(rows.find((row) => row.id === queued)?.status).toBe("queued");
  expect(rows.find((row) => row.id === processing)?.status).toBe("processing");
  const files = await db.select().from(reportFiles).where(inArray(reportFiles.reportId, ids));
  expect(files).toHaveLength(4);
  for (const file of files) {
    expect(file.skipReason).toBe(file.reportId === done ? null : "identity");
    expect(removed.has(file.storagePath)).toBe(file.reportId !== done);
  }
});
