import { randomUUID } from "node:crypto";
import type { Socket } from "node:net";
import { eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { env } from "../config/env.js";
import type { AuthEnv } from "../middleware/auth.js";
import { askQuestion } from "../modules/assistant/assistant.service.js";
import { getDashboard } from "../modules/dashboard/dashboard.service.js";
import { dashboardRoutes } from "../modules/dashboard/index.js";
import { findEarlierVisits, findVisits } from "../modules/findings/index.js";
import {
  listLinkedPairs,
  loadSequence,
  loadSequences,
  proposeLinks,
} from "../modules/links/index.js";
import { meRoutes } from "../modules/me/index.js";
import { getReportDetail, reportsRoutes } from "../modules/reports/index.js";
import {
  findPurchasesThisMonth,
  listJobsThisMonth,
  listQuestionsThisMonth,
} from "../modules/spend/spend.repo.js";
import { db } from "./client.js";
import { denseHistoryReports, insertDenseHistory } from "./dense-history.js";
import {
  assistantQuestions,
  creditsLedger,
  findings,
  profiles,
  reportFiles,
  reportLinks,
  studies,
  studyMeasurements,
  userKeys,
} from "./schema.js";
import { cipherFor } from "./user-keys.js";

const proxy = await vi.hoisted(async () => {
  const { createConnection, createServer } = await import("node:net");
  const target = new URL(process.env.DATABASE_URL!);
  const delay = Number(process.env.ROUND_TRIP_MS ?? 20);
  let connections = 0;
  let initialConnections = 0;
  let started = 0;
  let queries = 0;
  let flushes = 0;
  let peak = 0;
  const outstanding = new Set<number>();
  const pipelined = new Set<number>();

  function frames(startup: boolean, visit: (type: string) => void) {
    let pending: Buffer = Buffer.alloc(0);
    return (chunk: Buffer) => {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      while (pending.length >= (startup ? 4 : 5)) {
        const offset = startup ? 0 : 1;
        const size = offset + pending.readUInt32BE(offset);
        if (size < offset + 4) throw new Error("Invalid PostgreSQL frame length");
        if (pending.length < size) break;
        if (!startup) visit(String.fromCharCode(pending[0]!));
        startup = false;
        pending = pending.subarray(size);
      }
    };
  }

  function forward(client: Socket, startup: Buffer) {
    const id = ++connections;
    const upstream = createConnection({
      host: target.hostname.replace(/^\[|\]$/g, ""),
      port: Number(target.port || 5432),
    });
    const request = frames(true, (type) => {
      if (!started) return;
      if (type === "H") flushes++;
      if (type !== "P" && type !== "Q") return;
      if (outstanding.has(id)) pipelined.add(id);
      outstanding.add(id);
      peak = Math.max(peak, outstanding.size);
    });
    let ready = false;
    const response = frames(false, (type) => {
      if (type !== "Z") return;
      if (!ready) {
        ready = true;
        return;
      }
      if (!started) return;
      queries++;
      outstanding.delete(id);
    });
    function send(chunk: Buffer) {
      request(chunk);
      upstream.write(chunk);
    }
    client.on("data", send);
    upstream.on("data", (chunk: Buffer) => {
      setTimeout(() => {
        response(chunk);
        client.write(chunk);
      }, delay);
    });
    upstream.on("error", () => client.destroy());
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
    send(startup);
  }

  const server = createServer((client) => {
    client.on("error", () => client.destroy());
    client.once("data", (chunk: Buffer) => {
      if (chunk.length < 8 || chunk.readUInt32BE(4) !== 196608) {
        client.destroy();
        return;
      }
      forward(client, chunk);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
  const local = new URL(target);
  local.hostname = "127.0.0.1";
  local.port = String(address.port);
  vi.stubEnv("DATABASE_URL", local.href);
  vi.stubEnv("CLAUDE_MONTHLY_CAP_CENTS", "1000000000");

  return {
    server,
    start() {
      initialConnections = connections;
      queries = 0;
      flushes = 0;
      peak = 0;
      pipelined.clear();
      outstanding.clear();
      started = performance.now();
    },
    get flushes() {
      return flushes;
    },
    snapshot() {
      return { queries, depth: Math.round((performance.now() - started) / delay), peak };
    },
    stop(newConnections = 0) {
      started = 0;
      expect([...outstanding]).toEqual([]);
      expect(connections).toBe(initialConnections + newConnections);
      return { queries, pipelined: [...pipelined] };
    },
  };
});

let beforeClaude: ReturnType<typeof proxy.snapshot> | undefined;

vi.mock("../modules/extraction/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../modules/extraction/index.js")>()),
  callTool: async () => {
    beforeClaude ??= proxy.snapshot();
    return { kind: "refuse", refuseKind: "not_in_data", sentences: [] };
  },
}));

const userId = randomUUID();
const poolSize = 10;

beforeAll(async () => {
  await db.$client`select 'done'::job_status`;
  await Promise.all(Array.from({ length: poolSize }, () => db.$client`select 1`));
}, 15_000);

afterAll(async () => {
  try {
    await db.delete(assistantQuestions).where(eq(assistantQuestions.userId, userId));
    await db.delete(creditsLedger).where(eq(creditsLedger.userId, userId));
    await db.delete(profiles).where(eq(profiles.ownerUserId, userId));
    await db.delete(userKeys).where(eq(userKeys.userId, userId));
  } finally {
    await db.$client.end({ timeout: 2 });
    await new Promise<void>((resolve) => proxy.server.close(() => resolve()));
    vi.unstubAllEnvs();
  }
}, 15_000);

const app = new Hono<AuthEnv>()
  .use(async (c, next) => {
    c.set("userId", userId);
    c.set("email", "sample@example.com");
    await next();
  })
  .route("/me", meRoutes)
  .route("/reports", reportsRoutes)
  .route("/dashboard", dashboardRoutes);

async function checkQueries(path: string, queries: number) {
  proxy.start();
  try {
    const response = await app.request(path);
    const { queries: count, depth, peak } = proxy.snapshot();
    process.stdout.write(`${path} queries=${count} depth=${depth} peak=${peak}\n`);
    expect(response.status).toBe(200);
    expect(proxy.flushes).toBe(0);
  } finally {
    expect(proxy.stop()).toEqual({ queries, pipelined: [] });
  }
}

test("GET /me reads an existing account with no questions in three queries", async () => {
  const enabled = env.ASSISTANT_ENABLED;
  const review = env.ASSISTANT_REVIEW;
  try {
    env.ASSISTANT_ENABLED = true;
    env.ASSISTANT_REVIEW = false;
    expect((await app.request("/me")).status).toBe(200);
    await checkQueries("/me", 3);
  } finally {
    env.ASSISTANT_ENABLED = enabled;
    env.ASSISTANT_REVIEW = review;
  }
}, 15_000);

function parameterizedQueries(count: number) {
  return Array.from({ length: count }, (_, i) => db.$client`select ${i}::int`);
}

test("parameterized Drizzle queries take one round trip even inside savepoints", async () => {
  async function checkSelect(client: Pick<typeof db, "execute">) {
    const [row] = await client.execute(sql`
      select ${"sample"}::text as label, ${false}::boolean as enabled,
             ${42}::int as amount, ${null}::text as missing
    `);
    expect(row).toEqual({ label: "sample", enabled: false, amount: 42, missing: null });
  }

  const id = randomUUID();
  const values = {
    rules: ["first", "second, quoted"],
    usage: {
      model: "test",
      inputTokens: 10,
      cachedInputTokens: 2,
      cacheWriteTokens: 1,
      outputTokens: 4,
    },
    createdAt: new Date("2026-01-02T03:04:05.123Z"),
  };

  proxy.start();
  try {
    await checkSelect(db);
    await db.insert(assistantQuestions).values({ id, userId, ...values });
    const [question] = await db
      .select()
      .from(assistantQuestions)
      .where(eq(assistantQuestions.id, id));
    expect(question).toMatchObject(values);
    await db.transaction(async (tx) => {
      await checkSelect(tx);
      await tx.transaction(async (nested) => {
        await checkSelect(nested);
        await nested.transaction(checkSelect);
      });
    });
    expect(proxy.flushes).toBe(0);
  } finally {
    proxy.stop();
  }
});

test("the database client never pipelines queries in a full pool", async () => {
  proxy.start();
  await Promise.all([db.$client`select 1`, ...parameterizedQueries(poolSize)]);
  expect(proxy.stop()).toEqual({ queries: poolSize + 1, pipelined: [] });

  proxy.start();
  await Promise.all(parameterizedQueries(poolSize + 1));
  expect(proxy.stop()).toEqual({ queries: poolSize + 1, pipelined: [] });

  proxy.start();
  await Promise.all(Array.from({ length: poolSize + 1 }, () => db.$client`select ${"x"}::text`));
  expect(proxy.stop()).toEqual({ queries: poolSize + 1, pipelined: [] });
}, 15_000);

test("monthly spend reads run without pipelining in a full pool", async () => {
  proxy.start();
  const spend = Array.from({ length: 4 }, () => [
    listJobsThisMonth(),
    listQuestionsThisMonth(),
    findPurchasesThisMonth(),
  ]).flat();
  await Promise.resolve();
  await Promise.all([...spend, ...parameterizedQueries(poolSize)]);
  expect(proxy.stop()).toEqual({ queries: spend.length + poolSize, pipelined: [] });
}, 15_000);

test("visit batches skip empty input and use four queries for multiple IDs", async () => {
  proxy.start();
  await findVisits([]);
  expect(proxy.stop()).toEqual({ queries: 0, pipelined: [] });

  proxy.start();
  await findVisits([randomUUID(), randomUUID()]);
  expect(proxy.stop()).toEqual({ queries: 4, pipelined: [] });
});

async function measure<T>(path: string, run: () => Promise<T>, minPeak = 1) {
  beforeClaude = undefined;
  proxy.start();
  try {
    const result = await run();
    const { queries, depth, peak } = beforeClaude ?? proxy.snapshot();
    process.stdout.write(`${path} queries=${queries} depth=${depth} peak=${peak}\n`);
    expect(queries).toBeGreaterThan(0);
    expect(peak).toBeGreaterThanOrEqual(minPeak);
    return result;
  } finally {
    expect(proxy.stop().pipelined).toEqual([]);
  }
}

async function seedStudies(reportIds: string[]) {
  const files = reportIds.map((reportId) => ({
    id: randomUUID(),
    reportId,
    storagePath: `${reportId}.pdf`,
    mime: "application/pdf",
    size: 1000,
  }));
  const rows = files.map(({ id, reportId }) => ({
    id: randomUUID(),
    reportId,
    reportFileId: id,
    kind: "ecg" as const,
    bodyRegion: "Heart",
    pageIndex: 0,
  }));
  await db.insert(reportFiles).values(files);
  await db.insert(studies).values(rows);
  const measurements = rows.map(({ id }) => ({
    studyId: id,
    key: "heart_rate",
    value: 72,
    unit: "bpm",
  }));
  await db.insert(studyMeasurements).values(measurements);
  return rows;
}

test("GET /reports/:id reads a linked report with studies in 15 queries", async () => {
  const history = denseHistoryReports("2026-10-13").slice(-2);
  const { reportIds } = await insertDenseHistory(userId, history);
  await seedStudies(reportIds);
  await db.insert(reportLinks).values({
    earlierReportId: reportIds[0]!,
    laterReportId: reportIds[1]!,
    kind: "repeat",
    state: "confirmed",
    createdBy: "user",
  });
  await checkQueries(`/reports/${reportIds[0]}`, 15);
}, 30_000);

test("GET /dashboard shares visits across alerts and findings in 19 queries", async () => {
  const history = denseHistoryReports("2026-10-13");
  const { profileId, reportIds } = await insertDenseHistory(userId, history);
  const rows = await seedStudies(reportIds.slice(-6));
  const cipher = await cipherFor(userId);
  await db.insert(findings).values(
    rows.map(({ id, reportId }) => ({
      reportId,
      kind: "study_alert" as const,
      severity: "watch" as const,
      title: cipher.encrypt("Review the ECG"),
      body: cipher.encrypt("Ask about the ECG."),
      citedKeys: [],
      citedStudyIds: [id],
      rank: 0,
    })),
  );
  await checkQueries(`/dashboard?profileId=${profileId}`, 19);
}, 60_000);

test("report and assistant reads run without pipelining", async () => {
  const history = denseHistoryReports("2026-10-13");
  const { profileId, reportIds } = await insertDenseHistory(userId, history);
  const panel = history.findIndex(({ collectedAt }) => collectedAt === "2026-09-15");
  const reportId = reportIds[panel]!;
  const newest = reportIds.at(-1)!;
  const cipher = await cipherFor(userId);
  await seedStudies(reportIds);
  await db.insert(creditsLedger).values([
    { userId, delta: 1, reason: "grant" },
    { userId, delta: -1, reason: "questions", note: "20 questions" },
  ]);

  const detail = () => getReportDetail(userId, reportId);
  const report = await measure("getReportDetail", detail, 2);
  expect(report.studies[0]?.measurements[0]?.key).toBe("heart_rate");
  await measure("getReportDetail x3", () => Promise.all([detail(), detail(), detail()]));

  const sequence = await measure("loadSequence", () => loadSequence(reportId));
  expect(sequence!.later.length).toBeGreaterThan(1);
  const earlier = await measure("findEarlierVisits", () =>
    findEarlierVisits(profileId, newest, history.at(-1)!.collectedAt),
  );
  expect(earlier.length).toBeGreaterThan(1);

  const dashboard = () => getDashboard(userId, profileId);
  const empty = await measure("getDashboard (no findings)", dashboard);
  expect(empty.latest?.id).toBe(reportId);
  expect(empty.newestFinding).toBeNull();
  await db.insert(findings).values({
    reportId: newest,
    kind: "risk",
    severity: "watch",
    title: cipher.encrypt("Review HbA1c"),
    body: cipher.encrypt("Ask about the latest result."),
    citedKeys: ["hba1c"],
    citedStudyIds: [],
    rank: 0,
  });
  const open = await measure("getDashboard (open finding)", dashboard);
  expect(open.newestFinding?.reportId).toBe(newest);

  const ask = () =>
    askQuestion(userId, profileId, { question: "What was my HbA1c?", reportId: newest });
  await measure("askQuestion (before Claude)", ask);
  expect(beforeClaude).toBeDefined();

  const current = sequence!.current;
  const dated = { id: reportId, date: current.date, createdAt: history[panel]!.createdAt };
  await measure("proposeLinks", () => proposeLinks(userId, profileId, dated, current));
  expect((await listLinkedPairs(profileId)).length).toBeGreaterThan(1);
  const batch = await loadSequences(profileId, [reportId, newest]);
  for (const id of [reportId, newest]) {
    expect(batch.get(id)).toEqual(await loadSequence(id));
  }

  proxy.start();
  await Promise.all([ask(), detail(), detail(), detail()]);
  expect(proxy.stop().pipelined).toEqual([]);
}, 120_000);

test("the first parameterized Drizzle query skips the type lookup", async () => {
  vi.resetModules();
  const { db: fresh } = await import("./client.js");
  proxy.start();
  try {
    const [row] = await fresh.execute(sql`select ${"sample"}::text as label`);
    expect(row).toEqual({ label: "sample" });
    expect(proxy.flushes).toBe(0);
  } finally {
    await fresh.$client.end({ timeout: 2 });
    expect(proxy.stop(1).queries).toBe(1);
  }
});
