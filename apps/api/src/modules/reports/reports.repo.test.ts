import { getTableName, type SQL, type Table } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { expect, onTestFinished, test, vi } from "vitest";
import { db } from "../../db/client.js";
import type { Tx } from "../../db/deleted-accounts.js";
import { reportColumns } from "../../db/fragments.js";
import { episodes, jobs, profiles, reportFiles, reports } from "../../db/schema.js";
import { deleteReport, saveReportResult } from "./reports.repo.js";

vi.mock("../../db/user-keys.js", () => ({
  cipherFor: async () => ({}),
  cipherForReport: async () => ({ encrypt: () => undefined, encryptJson: () => undefined }),
}));

test("the marker count matches markers to the outer report, not to its own id", () => {
  const { sql } = db.select(reportColumns).from(reports).toSQL();
  expect(sql).toContain(`"report_markers"."report_id" = "reports"."id"`);
});

function recordRead() {
  const dialect = new PgDialect();
  const writes: { table: string; values: unknown; ids: unknown[] }[] = [];
  const tx = {
    execute: async () => undefined,
    select: (columns: Record<string, unknown>) => ({
      from: (table: Table) => ({
        innerJoin: () => ({
          where: async () => [{ userId: "owner", profileId: "profile" }],
        }),
        where: () => {
          if (table === jobs) return [{ id: "job" }];
          if (columns.id === reports.id) return { for: async () => [] };
          const episodeId = columns.episodeId === reports.episodeId ? "episode" : undefined;
          return { limit: async () => [], for: async () => [{ status: "done", episodeId }] };
        },
      }),
    }),
    delete: vi.fn(() => ({ where: async () => undefined })),
    update: (table: Table) => ({
      set: (values: unknown) => ({
        where: (condition: SQL) => {
          if (table === reportFiles) return { returning: async () => [{ id: "file" }] };
          const ids = dialect.sqlToQuery(condition).params;
          writes.push({ table: getTableName(table), values, ids });
        },
      }),
    }),
  };
  const transaction = vi.spyOn(db, "transaction");
  transaction.mockImplementation((run) => run(tx as unknown as Tx));
  onTestFinished(() => transaction.mockRestore());
  return { transaction, writes, remove: tx.delete };
}

test("a report skipped by the rewrite lock cannot be deleted if its job finishes next", async () => {
  const { remove } = recordRead();
  const history = { findVisits: vi.fn(), rewrite: vi.fn() };
  expect(await deleteReport("owner", "report", () => false, history)).toEqual({ deletedCount: 0 });
  expect(remove).not.toHaveBeenCalled();
});

test("a saved read clears both texts in the report transaction", async () => {
  const { remainingEpisodeStart } = await import("../../db/fragments.js");
  const { transaction, writes } = recordRead();
  expect(await saveReportResult("report", { score: 80 }, [], [], [])).toBe(true);
  expect(transaction).toHaveBeenCalledOnce();
  expect(writes).toHaveLength(4);
  expect(writes).toEqual(
    expect.arrayContaining([
      { table: getTableName(profiles), values: { yearReviewIntro: null }, ids: ["profile"] },
      { table: getTableName(episodes), values: { summary: null }, ids: ["episode"] },
      {
        table: getTableName(reports),
        values: expect.objectContaining({ status: "done" }),
        ids: ["report"],
      },
      {
        table: getTableName(episodes),
        values: { startedOn: remainingEpisodeStart },
        ids: ["episode"],
      },
    ]),
  );
});

test.each(["skipped", "duplicate"])("a %s read leaves both texts untouched", async (result) => {
  const { transaction, writes } = recordRead();
  const skip = () => result === "skipped";
  expect(await saveReportResult("report", {}, [], [], [], [], [], [], skip, "job")).toBe(result);
  expect(transaction).toHaveBeenCalledOnce();
  expect(writes).toEqual([]);
});
