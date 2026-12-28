import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { db } from "../../db/client.js";
import { profiles, reportFiles, reports, storageDeletions } from "../../db/schema.js";
import { deleteProfile } from "./profiles.service.js";

const objects = vi.hoisted(() => new Set<string>());
vi.mock("../../lib/storage.js", () => ({
  remove: async (paths: string[]) => {
    for (const path of paths) objects.delete(path);
  },
}));

test("removing a profile queues and removes only its report files", async () => {
  const ownerUserId = randomUUID();
  const removed = randomUUID();
  const kept = randomUUID();
  await db.insert(profiles).values([
    { id: removed, ownerUserId, name: "Mira", relation: "parent", ancestry: "unknown" },
    { id: kept, ownerUserId, name: "Asha", relation: "self", isSelf: true, ancestry: "unknown" },
  ]);
  const first = randomUUID();
  const second = randomUUID();
  const other = randomUUID();
  await db.insert(reports).values([
    { id: first, profileId: removed, sourceKind: "pdf", status: "done" },
    { id: second, profileId: removed, sourceKind: "pdf", status: "done" },
    { id: other, profileId: kept, sourceKind: "pdf", status: "done" },
  ]);
  const files = [first, first, second, other].map((reportId, index) => ({
    reportId,
    storagePath: `${ownerUserId}/${reportId}/${index}.pdf`,
    pageIndex: index,
    mime: "application/pdf",
    size: 123,
  }));
  await db.insert(reportFiles).values(files);
  const paths = files.map(({ storagePath }) => storagePath);
  onTestFinished(async () => {
    await db.delete(storageDeletions).where(inArray(storageDeletions.storagePath, paths));
    objects.clear();
  });
  for (const path of paths) objects.add(path);

  await deleteProfile(ownerUserId, removed);

  expect([...objects]).toEqual([paths[3]]);
  const queued = await db
    .select({ path: storageDeletions.storagePath })
    .from(storageDeletions)
    .where(inArray(storageDeletions.storagePath, paths));
  expect(queued.map(({ path }) => path).sort()).toEqual(paths.slice(0, 3).sort());
  const family = await db.select().from(profiles).where(eq(profiles.ownerUserId, ownerUserId));
  const remaining = await db
    .select()
    .from(reports)
    .where(inArray(reports.id, [first, second, other]));
  const uploads = await db
    .select()
    .from(reportFiles)
    .where(inArray(reportFiles.storagePath, paths));
  expect(family).toMatchObject([{ id: kept }]);
  expect(remaining).toMatchObject([{ id: other, profileId: kept }]);
  expect(uploads).toMatchObject([{ reportId: other, storagePath: paths[3] }]);
});
