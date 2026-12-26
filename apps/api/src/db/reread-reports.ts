import { and, eq, gte, isNotNull, notExists, or } from "drizzle-orm";
import { parseArgs } from "node:util";
import { errorMessage, log } from "../middleware/logger.js";
import { reportUsage } from "../modules/extraction/index.js";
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
  let tried = 0;
  let failed = 0;
  for (const { id, ownerUserId } of selected) {
    const cap = await reachedCap(ownerUserId);
    if (cap) {
      log.warn(
        `reread stopped at ${cap} cap report=${id}, ${selected.length - tried} reports not read, run again with --from=${id}`,
      );
      break;
    }
    tried++;
    const usage = reportUsage();
    try {
      await processReport(id, usage, reclassify);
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
  log.info(`reread ${tried - failed} of ${tried} reports, ${failed} failed`);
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
