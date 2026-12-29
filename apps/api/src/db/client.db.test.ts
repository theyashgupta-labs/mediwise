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
import { listLinkedPairs, loadSequences, proposeLinks } from "../modules/links/index.js";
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
    return response.json();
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
  expect(proxy.snapshot().peak).toBeGreaterThan(1);
  expect(proxy.stop()).toEqual({ queries: 4, pipelined: [] });
});

test("a visit batch in a transaction runs four queries without pipelining", async () => {
  await db.transaction(async (tx) => {
    proxy.start();
    await findVisits([randomUUID(), randomUUID()], tx);
    expect(proxy.stop()).toEqual({ queries: 4, pipelined: [] });
  });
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

async function seedStudies(reportIds: string[], impressions: string[] = []) {
  const files = reportIds.map((reportId) => ({
    id: randomUUID(),
    reportId,
    storagePath: `${reportId}.pdf`,
    mime: "application/pdf",
    size: 1000,
  }));
  const rows = files.map(({ id, reportId }, index) => ({
    id: randomUUID(),
    reportId,
    reportFileId: id,
    kind: "ecg" as const,
    bodyRegion: "Heart",
    impressionText: impressions[index] ?? null,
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

async function seedRepeats(earlierIds: string[], laterReportId: string) {
  const rows = await seedStudies(
    earlierIds,
    earlierIds.map(() => "ST elevation."),
  );
  await seedStudies([laterReportId], ["No ST elevation."]);
  await db.insert(reportLinks).values(
    earlierIds.map((earlierReportId) => ({
      earlierReportId,
      laterReportId,
      kind: "repeat" as const,
      state: "confirmed" as const,
      createdBy: "user" as const,
    })),
  );
  for (const study of rows) await seedAlert(study, "Review ST elevation");
}

async function seedAlert(study: { id: string; reportId: string }, title: string) {
  const cipher = await cipherFor(userId);
  await db.insert(findings).values({
    reportId: study.reportId,
    kind: "study_alert",
    severity: "watch",
    title: cipher.encrypt(title),
    body: cipher.encrypt("Ask about the ECG."),
    citedKeys: [],
    citedStudyIds: [study.id],
    rank: 0,
  });
}

test("GET /reports/:id reads a linked report with studies in 15 queries", async () => {
  const history = denseHistoryReports("2026-10-13").slice(-2);
  const { reportIds } = await insertDenseHistory(userId, history);
  const earlier = reportIds[0]!;
  const later = reportIds[1]!;
  await seedRepeats([earlier], later);

  expect(await checkQueries(`/reports/${earlier}`, 15)).toMatchObject({
    id: earlier,
    studies: [{ kind: "ecg", measurements: [{ key: "heart_rate", value: 72 }] }],
    links: [{ role: "earlier", kind: "repeat", state: "confirmed", other: { id: later } }],
    findings: [],
    settled: [
      {
        kind: "study_alert",
        title: "Review ST elevation",
        state: "settled",
        earlier: { reportId: earlier, date: "2026-10-06", text: "ST elevation." },
        later: { reportId: later, date: "2026-10-13", text: "No ST elevation." },
      },
    ],
  });
}, 30_000);

test("GET /dashboard shares visits across alerts and findings in 19 queries", async () => {
  const history = denseHistoryReports("2026-10-13");
  const { profileId, reportIds } = await insertDenseHistory(userId, history);
  const panel = reportIds.at(-6)!;
  const newest = reportIds.at(-1)!;
  await seedRepeats(reportIds.slice(-7, -2), reportIds.at(-2)!);
  const [study] = await seedStudies([newest], ["Atrial flutter."]);
  await seedAlert(study!, "Review atrial flutter");

  const body = await checkQueries(`/dashboard?profileId=${profileId}`, 19);
  const open = { reportId: newest, title: "Review atrial flutter" };
  expect(body).toMatchObject({
    latest: { id: panel },
    newSince: [
      { id: newest, date: "2026-10-13" },
      { id: reportIds.at(-2), date: "2026-10-06" },
      { id: reportIds.at(-3), date: "2026-09-29" },
    ],
    newestFinding: open,
    attention: expect.arrayContaining([expect.objectContaining({ kind: "alert", ...open })]),
  });
  expect(body).toMatchObject({
    attention: expect.not.arrayContaining([
      expect.objectContaining({ kind: "alert", title: "Review ST elevation" }),
    ]),
  });
}, 60_000);

test("report and assistant reads run without pipelining", async () => {
  const history = denseHistoryReports("2026-10-13").map(({ markers, ...report }) => {
    const ids = markers.map(() => randomUUID()).sort();
    return { ...report, markers: markers.map((marker, i) => ({ ...marker, id: ids[i]! })) };
  });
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

  const sequences = await measure("loadSequences", () => loadSequences(profileId, [reportId]));
  const sequence = sequences.get(reportId)!;
  expect(sequence.later.map(({ reportId, linked }) => [reportId, linked])).toEqual(
    reportIds.slice(panel + 1).map((id) => [id, false]),
  );
  const earlier = await measure("findEarlierVisits", () =>
    findEarlierVisits(profileId, newest, history.at(-1)!.collectedAt),
  );
  expect(earlier.length).toBeGreaterThan(1);

  const dashboard = () => getDashboard(userId, profileId);
  const empty = await measure("getDashboard (no findings)", dashboard);
  expect(empty.latest?.id).toBe(reportId);
  expect(empty.newestFinding).toEqual({
    reportId,
    title: "HDL cholesterol 36 mg/dL has risk status",
  });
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

  const current = sequence.current;
  const dated = { id: reportId, date: current.date, createdAt: history[panel]!.createdAt };
  await measure("proposeLinks", () => proposeLinks(userId, profileId, dated, current));
  expect((await listLinkedPairs(profileId)).length).toBeGreaterThan(1);
  const batch = await loadSequences(profileId, [reportId, newest]);
  expect(batch.get(reportId)).toMatchObject({
    current: { date: "2026-09-15", labName: "Moon Labs" },
    later: reportIds.slice(panel + 1).map((id, index) => ({
      reportId: id,
      date: history[panel + 1 + index]!.collectedAt,
      linked: true,
      studies: [{ kind: "ecg", measurements: [{ key: "heart_rate", value: 72 }] }],
    })),
    typicalGap: 7,
  });
  expect(batch.get(newest)).toMatchObject({
    current: { date: "2026-10-13", labName: "Lakeview Lab" },
    later: [],
    typicalGap: 7,
  });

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
