import { and, desc, eq, gte, inArray, isNotNull, notExists, or, sql } from "drizzle-orm";
import { parseArgs } from "node:util";
import { errorMessage, log } from "../middleware/logger.js";
import { reportUsage } from "../modules/extraction/index.js";
import type { FindingsUsage } from "../modules/findings/index.js";
import { processReport } from "../modules/reports/index.js";
import {
  isOverBudget,
  recordUsage,
  userCostCentsLastDay,
  userDailyCostCapCents,
} from "../modules/spend/index.js";
import { db } from "./client.js";
import { unfinishedJobsOf } from "./fragments.js";
import { jobs, profiles, reports } from "./schema.js";

async function reachedCap(ownerUserId: string) {
  if (await isOverBudget()) return "monthly";
  if ((await userCostCentsLastDay(ownerUserId)) >= userDailyCostCapCents) return "daily";
}

async function saveFindingsResult(reportId: string, findings: FindingsUsage) {
  const latest = db
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(eq(jobs.kind, "process_report"), sql`${jobs.payload}->>'reportId' = ${reportId}`))
    .orderBy(desc(jobs.createdAt), desc(jobs.id))
    .limit(1);
  const usage = findings.failed
    ? sql`jsonb_set(${jobs.usage}, '{findings,failed}', '1')`
    : sql`${jobs.usage} #- '{findings,failed}'`;
  await db
    .update(jobs)
    .set({ usage })
    .where(and(inArray(jobs.id, latest), isNotNull(jobs.usage)));
}

/** Atomic replacement lets a failed re-read return to done with its old rows. */
async function rereadReports(reclassify: boolean, from?: string) {
  const selected = await db
    .select({ id: reports.id, ownerUserId: profiles.ownerUserId })
    .from(reports)
    .innerJoin(profiles, eq(profiles.id, reports.profileId))
    .where(
      and(
        or(
          eq(reports.status, "done"),
          and(eq(reports.status, "processing"), isNotNull(reports.patterns)),
        ),
        from === undefined ? undefined : gte(reports.id, from),
      ),
    )
    .orderBy(reports.id);
  let done = 0;
  let failed = 0;
  let skipped = 0;
  let stoppedByBudget = 0;
  for (const [index, { id, ownerUserId }] of selected.entries()) {
    const cap = await reachedCap(ownerUserId);
    if (cap) {
      stoppedByBudget = selected.length - index;
      log.warn(
        `reread stopped at ${cap} cap report=${id}, ${stoppedByBudget} reports not read, run again with --from=${id}`,
      );
      break;
    }
    const usage = reportUsage();
    try {
      if (await processReport(id, usage, reclassify)) {
        await saveFindingsResult(id, usage.findings);
        done++;
      } else skipped++;
    } catch (error) {
      failed++;
      log.error(`reread report=${id} error=${errorMessage(error)}`);
      const unfinished = db
        .select({ id: jobs.id })
        .from(jobs)
        .where(unfinishedJobsOf([id]));
      await db
        .update(reports)
        .set({ status: "done" })
        .where(and(eq(reports.id, id), notExists(unfinished)));
    } finally {
      await recordUsage(ownerUserId, usage);
    }
  }
  log.info(
    `reread done=${done} failed=${failed} skipped=${skipped} stopped_by_budget=${stoppedByBudget}`,
  );
  if (failed > 0 || stoppedByBudget > 0) process.exitCode = 1;
}

const { values } = parseArgs({
  args: process.argv.slice(2),
  strict: true,
  allowPositionals: false,
  options: {
    from: { type: "string" },
    reclassify: { type: "boolean", default: false },
    "keep-classes": { type: "boolean" },
  },
});
await rereadReports(values.reclassify, values.from);
await db.$client.end();
