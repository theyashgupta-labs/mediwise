import { and, eq, isNull, lt, lte, or, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { jobs, reportFiles, reports } from "../db/schema.js";

export type Job = typeof jobs.$inferSelect;

const retryDelay = sql`now() + interval '30 seconds'`;
const staleBefore = sql`now() - interval '10 minutes'`;

function readyToRead() {
  return sql`(${jobs}.kind <> 'process_report' or not exists (
    select 1
    from ${reports} candidate
    join ${reports} sibling on sibling.profile_id = candidate.profile_id
    join ${jobs} prior on prior.payload->>'reportId' = sibling.id::text
    join ${reportFiles} incoming on incoming.report_id = candidate.id
    join ${reportFiles} existing on existing.report_id = sibling.id
    where candidate.id::text = ${jobs}.payload->>'reportId'
      and sibling.id <> candidate.id
      and sibling.status in ('queued', 'processing', 'paused')
      and prior.kind = 'process_report'
      and prior.user_id is not distinct from ${jobs}.user_id
      and prior.status in ('queued', 'running')
      and (
        (prior.status = 'running' and ${jobs}.status = 'queued')
        or (prior.status = ${jobs}.status and
          (prior.created_at, prior.id) < (${jobs}.created_at, ${jobs}.id))
      )
      and incoming.skip_reason is null and existing.skip_reason is null
      and (incoming.sha256 is null or existing.sha256 is null or incoming.sha256 = existing.sha256)
  ))`;
}

/** SKIP LOCKED separates workers and the 10-minute timeout recovers abandoned jobs. Claims lock the job row first, so their advisory lock needs a separate key space to avoid deadlock with credit writers that lock the user first. */
export async function claimJob() {
  return db.transaction(async (tx) => {
    const [due] = await tx
      .select({ id: jobs.id, userId: jobs.userId })
      .from(jobs)
      .where(
        and(
          or(
            and(eq(jobs.status, "queued"), lte(jobs.runAfter, sql`now()`)),
            and(eq(jobs.status, "running"), lt(jobs.updatedAt, staleBefore)),
          ),
          readyToRead(),
        ),
      )
      .orderBy(eq(jobs.kind, "reconcile_payment"), jobs.runAfter)
      .limit(1)
      .for("update", { skipLocked: true });
    if (!due) return undefined;
    await tx.execute(sql`select pg_advisory_xact_lock(1, hashtext(${due.userId}))`);
    const [job] = await tx
      .update(jobs)
      .set({ status: "running", attempts: sql`${jobs.attempts} + 1`, updatedAt: sql`now()` })
      .where(and(eq(jobs.id, due.id), readyToRead()))
      .returning();
    return job;
  });
}

export type JobClaim = Pick<Job, "id" | "attempts">;

export async function renewClaim(job: JobClaim) {
  const claim = and(eq(jobs.id, job.id), eq(jobs.attempts, job.attempts));
  const result = await db
    .update(jobs)
    .set({ updatedAt: sql`now()` })
    .where(and(claim, eq(jobs.status, "running")));
  return result.count > 0;
}

export async function saveJobUsage(
  job: JobClaim,
  totals: Pick<Job, "usage" | "inputTokens" | "outputTokens">,
) {
  const claim = and(eq(jobs.id, job.id), eq(jobs.attempts, job.attempts));
  const rows = await db
    .update(jobs)
    .set(totals)
    .where(and(claim, eq(jobs.status, "running")));
  return rows.count;
}

export async function updateJob(
  job: JobClaim,
  result: Pick<Job, "status" | "error"> &
    Partial<Pick<Job, "attempts" | "usage" | "inputTokens" | "outputTokens">>,
  retry: boolean,
) {
  const claim = and(eq(jobs.id, job.id), eq(jobs.attempts, job.attempts));
  const resultRows = await db
    .update(jobs)
    .set({ ...result, updatedAt: sql`now()`, ...(retry && { runAfter: retryDelay }) })
    .where(and(claim, eq(jobs.status, "running")));
  if (resultRows.count) return true;
  const usage = result.usage ? eq(jobs.usage, result.usage) : isNull(jobs.usage);
  const [committed] = await db
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        claim,
        eq(jobs.status, "done"),
        eq(jobs.status, result.status),
        eq(jobs.inputTokens, result.inputTokens ?? 0),
        eq(jobs.outputTokens, result.outputTokens ?? 0),
        "usage" in result ? usage : undefined,
      ),
    );
  return Boolean(committed);
}

export async function finishPausedJob(id: string) {
  await db
    .update(jobs)
    .set({ status: "done", error: null, updatedAt: sql`now()` })
    .where(and(eq(jobs.id, id), eq(jobs.status, "paused_budget")));
}
