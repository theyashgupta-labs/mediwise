import { eq, inArray, sql } from "drizzle-orm";
import { Hono } from "hono";
import { randomUUID } from "node:crypto";
import { beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { handleError } from "../../common/problem.js";
import { env } from "../../config/env.js";
import { db } from "../../db/client.js";
import { episodes, jobs, profiles, reportMarkers, reports } from "../../db/schema.js";
import { cipherFor } from "../../db/user-keys.js";
import type { AuthEnv } from "../../middleware/auth.js";
import { runPaidCall } from "../spend/index.js";
import { yearReviewRoutes } from "../year-review/index.js";
import { listEpisodeReports } from "./episodes.repo.js";
import { episodesRoutes, profileEpisodesRoutes, reportEpisodeRoutes } from "./episodes.routes.js";

const create = vi.hoisted(() => vi.fn());
vi.mock("../../lib/anthropic.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/anthropic.js")>()),
  anthropic: { messages: { create } },
}));

const dates = ["2025-02-03", "2025-02-10", "2025-02-24", "2025-03-03", "2025-03-17"];
const tsh = [4.6, 3.9, 3.1, 2.8, 2.4];
const name = "Thyroid workup";
const note = "Made-up reason for the visit";
const paid = [
  "This episode has five reports over six weeks.",
  "TSH moved from risk status to optimal status.",
];
const four = "This episode has four reports.";

function reply(lines: string[], tool = "write_summary") {
  const sentences = lines.map((text) => ({ text, citedKeys: text.includes("TSH") ? ["tsh"] : [] }));
  return {
    content: [{ type: "tool_use", id: "toolu_1", name: tool, input: { sentences } }],
    stop_reason: "tool_use",
    usage: { input_tokens: 1200, output_tokens: 90 },
  };
}

const intro = reply(["This review covers six reports."], "write_intro");

beforeEach(() => {
  create.mockReset().mockResolvedValue(reply(paid));
  const cap = env.CLAUDE_MONTHLY_CAP_CENTS;
  env.CLAUDE_MONTHLY_CAP_CENTS = Number.MAX_SAFE_INTEGER;
  onTestFinished(() => {
    env.CLAUDE_MONTHLY_CAP_CENTS = cap;
  });
});

type Page = {
  timeline: { date: string; reportId: string; markerCount: number }[];
  summary: string[];
  repeated: object[];
};

async function family() {
  const userId = randomUUID();
  const profileId = randomUUID();
  const relative = randomUUID();
  const cipher = await cipherFor(userId);
  const fields = { ownerUserId: userId, ancestry: "unknown" as const };
  await db.insert(profiles).values([
    { ...fields, id: profileId, name: cipher.encrypt("Asha"), relation: "self", isSelf: true },
    { ...fields, id: relative, name: cipher.encrypt("Mira"), relation: "parent" },
  ]);
  const ids = dates.map(() => randomUUID());
  const yearly = randomUUID();
  const queued = randomUUID();
  const sibling = randomUUID();
  const report = { profileId, status: "done", sourceKind: "pdf" } as const;
  await db.insert(reports).values([
    { ...report, id: yearly, collectedAt: "2024-09-10" },
    ...ids
      .map((id, i) => ({
        ...report,
        id,
        collectedAt: dates[i],
        createdAt: new Date(Date.UTC(2025, 3, 10 - i)),
      }))
      .reverse(),
    { ...report, id: sibling, profileId: relative, collectedAt: "2025-03-01" },
    { ...report, id: queued, status: "queued", collectedAt: "2025-03-20" },
  ]);
  onTestFinished(async () => {
    await db.delete(jobs).where(eq(jobs.userId, userId));
  });

  const app = new Hono<AuthEnv>()
    .use(async (c, next) => {
      c.set("userId", userId);
      await next();
    })
    .route("/profiles", profileEpisodesRoutes)
    .route("/profiles", yearReviewRoutes)
    .route("/episodes", episodesRoutes)
    .route("/reports", reportEpisodeRoutes)
    .onError(handleError);

  async function call(method: string, path: string, body?: object) {
    return app.request(path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
    });
  }

  const path = `/profiles/${profileId}/episodes`;
  async function list() {
    const res = await call("GET", path);
    expect(res.status).toBe(200);
    return (await res.json()) as { episodes: { reportIds: string[] }[]; proposal: unknown };
  }

  async function group(reportIds: string[] = ids) {
    const res = await call("POST", path, { name, note, reportIds });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  return { call, list, group, userId, profileId, path, ids, yearly, queued, sibling, report };
}

async function workup(withMarkers = true) {
  const owner = await family();
  const { ids, call, profileId } = owner;
  if (withMarkers) {
    await db.insert(reportMarkers).values(
      ids.map((reportId, i) => ({
        reportId,
        markerKey: "tsh",
        rawName: "TSH",
        value: tsh[i],
        unit: "µIU/mL",
        calibratedLow: 0.5,
        calibratedHigh: 2.5,
        status: i < 2 ? ("risk" as const) : ("watch" as const),
      })),
    );
  }
  const id = await owner.group();
  const url = `/episodes/${id}`;
  async function open() {
    const res = await call("GET", url);
    expect(res.status).toBe(200);
    return (await res.json()) as Page;
  }
  async function move(reportId: string, episodeId: string | null) {
    const res = await call("PUT", `/reports/${reportId}/episode`, { episodeId });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ episodeId });
  }
  async function stored() {
    const [row] = await db.select().from(episodes).where(eq(episodes.id, id));
    return row;
  }
  return {
    ...owner,
    id,
    url,
    open,
    move,
    stored,
    review: () => call("POST", `/profiles/${profileId}/year-review/intro`),
    remove: () => call("DELETE", url),
  };
}

type Workup = Awaited<ReturnType<typeof workup>>;

async function memberships(ids: string[], episodeId: string | null) {
  const rows = await db
    .select({ id: reports.id, episodeId: reports.episodeId })
    .from(reports)
    .where(inArray(reports.id, ids))
    .orderBy(reports.id);
  expect(rows).toEqual(ids.toSorted().map((id) => ({ id, episodeId })));
}

test("only five completed visits for one person form the six week proposal", async () => {
  const { list, ids, group } = await family();
  expect(await list()).toEqual({
    episodes: [],
    proposal: { reportIds: ids, from: dates[0], to: dates[4] },
  });
  await group([ids[2]!]);
  expect((await list()).proposal).toEqual({
    reportIds: ids.filter((_, i) => i !== 2),
    from: dates[0],
    to: dates[4],
  });
});

test("accepting a proposal groups every visit and opens on the oldest date", async () => {
  const { list, ids, id, open } = await workup();
  const result = await list();
  expect(result.proposal).toBeNull();
  expect(result.episodes).toHaveLength(1);
  const [episode] = result.episodes;
  expect({ ...episode, reportIds: episode!.reportIds.toSorted() }).toEqual({
    id,
    name,
    note,
    startedOn: dates[0],
    endedOn: null,
    reportIds: ids.toSorted(),
  });
  await memberships(ids, id);
  expect((await open()).timeline.map((row) => row.reportId)).toEqual(ids);
});

test("a dismissal survives a fresh request until a later visit joins the run", async () => {
  const { list, call, path, report, profileId } = await family();
  expect((await list()).proposal).toMatchObject({ to: dates[4] });
  const res = await call("POST", `${path}/dismiss`);
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ proposal: null });
  expect((await list()).proposal).toBeNull();
  const [row] = await db.select().from(profiles).where(eq(profiles.id, profileId));
  expect(row?.episodeProposalDismissedOn).toBe(dates[4]);
  await db.insert(reports).values({ ...report, collectedAt: "2025-03-30" });
  expect((await list()).proposal).toMatchObject({ to: "2025-03-30" });
});

test("foreign profiles, episodes and reports return 404 and remain unchanged", async () => {
  const { call, path, id, url, stored, ids } = await workup();
  const other = await family();
  const before = await stored();
  expect((await other.call("GET", path)).status).toBe(404);
  expect((await other.call("GET", url)).status).toBe(404);
  expect((await other.call("PATCH", url, { name: "Mine" })).status).toBe(404);
  expect((await other.call("DELETE", url)).status).toBe(404);
  const reportId = other.ids[0]!;
  const join = await call("PUT", `/reports/${reportId}/episode`, { episodeId: id });
  expect(join.status).toBe(404);
  expect((await call("POST", path, { name, reportIds: [reportId] })).status).toBe(404);
  expect(await stored()).toEqual(before);
  await memberships(ids, id);
  await memberships([reportId], null);
});

test("rejected sibling and queued reports stay outside the episode", async () => {
  const { sibling, queued, call, id, ids } = await workup();
  for (const reportId of [sibling, queued]) {
    const res = await call("PUT", `/reports/${reportId}/episode`, { episodeId: id });
    expect(res.status).toBe(422);
  }
  await memberships([sibling, queued], null);
  await memberships(ids, id);
});

function engine(count = 5, days = 42) {
  return [
    `This episode has ${count} reports over ${days} days.`,
    "1 marker has more than one value.",
    "1 of them is improving.",
  ];
}

async function useNineteenSlots(userId: string) {
  await db.insert(jobs).values(
    Array.from({ length: 19 }, () => ({
      userId,
      kind: "lost_usage",
      status: "failed" as const,
      payload: { userId, draft: true },
    })),
  );
}

async function expectDrafts(userId: string, count: number) {
  const rows = await db.select().from(jobs).where(eq(jobs.userId, userId));
  expect(rows).toHaveLength(count);
  for (const row of rows) {
    expect(row).toMatchObject({ kind: "lost_usage", payload: { userId, draft: true } });
  }
}

test("cycling membership stops at twenty drafts and preserves the last cache", async () => {
  const { open, move, stored, id, ids, userId } = await workup();
  for (let i = 0; i < 10; i++) {
    expect((await open()).summary).toEqual(paid);
    await move(ids[4]!, null);
    expect((await open()).summary).toEqual(paid);
    await move(ids[4]!, id);
  }
  expect(create).toHaveBeenCalledTimes(20);
  await expectDrafts(userId, 20);
  const saved = (await stored())!.summary;
  expect(saved).not.toBeNull();
  expect((await open()).summary).toEqual(engine());
  expect((await stored())?.summary).toBe(saved);
  await move(ids[4]!, null);
  expect((await open()).summary).toEqual(engine(4, 28));
  expect((await stored())?.summary).toBeNull();
  expect(create).toHaveBeenCalledTimes(20);
  await expectDrafts(userId, 20);
}, 30_000);

test("an intro spends the last draft only for its own family", async () => {
  const owner = await workup();
  await useNineteenSlots(owner.userId);
  create.mockResolvedValueOnce(intro);
  expect((await owner.review()).status).toBe(200);
  expect((await owner.open()).summary).toEqual(engine());
  expect((await owner.stored())?.summary).toBeNull();
  expect(create).toHaveBeenCalledOnce();
  await expectDrafts(owner.userId, 20);

  const other = await family();
  const id = await other.group([other.ids[0]!]);
  create.mockResolvedValueOnce(reply(["One visit."]));
  const res = await other.call("GET", `/episodes/${id}`);
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ summary: ["One visit."] });
  expect(create).toHaveBeenCalledTimes(2);
  await expectDrafts(other.userId, 1);
});

test.each(["refusal", "max_tokens"])(
  "a %s spends the last draft without caching a summary",
  async (reason) => {
    const { userId, open, stored } = await workup();
    await useNineteenSlots(userId);
    create.mockResolvedValueOnce({
      stop_reason: reason,
      content: [],
      usage: { input_tokens: 500, output_tokens: 10 },
    });
    expect((await open()).summary).toEqual(engine());
    expect((await open()).summary).toEqual(engine());
    expect(create).toHaveBeenCalledOnce();
    expect((await stored())?.summary).toBeNull();
    await expectDrafts(userId, 20);
  },
);

test("the timeline orders visits by date and same day reports by upload time", async () => {
  const { open, ids, move, id, report } = await workup();
  const page = await open();
  expect(page.timeline.map((row) => row.date)).toEqual(dates);
  expect(page.repeated).toMatchObject([
    { markerKey: "tsh", direction: "improving", points: tsh.map((value) => ({ value })) },
  ]);
  expect(page.summary).toEqual(paid);
  const earlier = randomUUID();
  await db.insert(reports).values({
    ...report,
    id: earlier,
    collectedAt: dates[0],
    createdAt: new Date("2025-04-01"),
  });
  await move(earlier, id);
  expect((await listEpisodeReports(id)).map((row) => row.id)).toEqual([earlier, ...ids]);
  expect((await open()).timeline.map((row) => row.reportId)).toEqual([earlier, ...ids]);
});

test("duplicate printed markers count once in the timeline", async () => {
  const { open, ids } = await workup(false);
  await db.insert(reportMarkers).values(
    ["tsh", "tsh", "hba1c", "ldl_cholesterol"].map((markerKey) => ({
      reportId: ids[0]!,
      rawName: markerKey,
      markerKey,
      value: 3,
    })),
  );
  expect((await open()).timeline.map((row) => row.markerCount)).toEqual([3, 0, 0, 0, 0]);
});

async function queueBehindIntro(owner: Workup) {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  create.mockReturnValueOnce(pending.then(() => intro));
  const review = owner.review();
  onTestFinished(async () => {
    release();
    await review;
  });
  await vi.waitFor(() => expect(create).toHaveBeenCalledOnce(), { timeout: 3000 });

  const clock = vi.spyOn(globalThis, "setTimeout");
  const page = owner.call("GET", owner.url);
  try {
    await vi.waitFor(() => expect(clock).toHaveBeenCalledWith(expect.any(Function), 10_000), {
      timeout: 3000,
    });
    const index = clock.mock.calls.findIndex(([, delay]) => delay === 10_000);
    const expire = clock.mock.calls[index]![0] as () => void;
    const timer = clock.mock.results[index]!.value as ReturnType<typeof setTimeout>;
    return {
      page,
      timeout() {
        clearTimeout(timer);
        expire();
      },
      async finish() {
        release();
        expect((await review).status).toBe(200);
      },
    };
  } finally {
    clock.mockRestore();
  }
}

async function readPage(page: Promise<Response>) {
  const res = await page;
  expect(res.status).toBe(200);
  return (await res.json()) as Page;
}

test("a timeout returns the summary saved while the page waited", async () => {
  const owner = await workup();
  expect((await owner.open()).summary).toEqual(paid);
  const summary = (await owner.stored())!.summary;
  expect(summary).not.toBeNull();
  const target = eq(episodes.id, owner.id);
  await db.update(episodes).set({ summary: null }).where(target);
  create.mockClear();

  const queue = await queueBehindIntro(owner);
  await db.update(episodes).set({ summary }).where(target);
  queue.timeout();
  expect((await readPage(queue.page)).summary).toEqual(paid);
  await queue.finish();
  expect(create).toHaveBeenCalledOnce();
});

test("a timeout uses current visits and leaves the engine summary uncached", async () => {
  const owner = await workup();
  const queue = await queueBehindIntro(owner);
  await owner.move(owner.ids[2]!, null);
  const cipher = await cipherFor(owner.userId);
  const summary = cipher.encryptJson({ hash: "old", sentences: ["Old."] });
  await db.update(episodes).set({ summary }).where(eq(episodes.id, owner.id));
  queue.timeout();
  const page = await readPage(queue.page);
  expect(page.timeline.map((row) => row.date)).toEqual(dates.filter((_, i) => i !== 2));
  expect(page.summary).toEqual(engine(4));
  await queue.finish();
  await runPaidCall(owner.userId, async () => {});
  expect(create).toHaveBeenCalledOnce();
  expect((await owner.stored())?.summary).toBe(summary);
  create.mockResolvedValueOnce(reply([four]));
  expect((await owner.open()).summary).toEqual([four]);
  expect(create).toHaveBeenCalledTimes(2);
});

test("a detached visit leaves the queued prompt and the cached page", async () => {
  const owner = await workup();
  const queue = await queueBehindIntro(owner);
  await owner.move(owner.ids[0]!, null);
  create.mockResolvedValueOnce(reply([four]));
  await queue.finish();
  const page = await readPage(queue.page);
  expect(create).toHaveBeenCalledTimes(2);
  const facts = create.mock.calls[1]![0].messages[0].content[0].text as string;
  expect(facts).toContain("3.9");
  expect(facts).not.toContain("4.6");
  expect(page.summary).toEqual([four]);
  expect(page.timeline.map((row) => row.date)).toEqual(dates.slice(1));
  expect(page.repeated).toMatchObject([
    { markerKey: "tsh", points: tsh.slice(1).map((value) => ({ value })) },
  ]);
  expect((await owner.open()).summary).toEqual([four]);
  expect(create).toHaveBeenCalledTimes(2);
});

test("emptying a queued episode prevents a summary call", async () => {
  const owner = await workup();
  const queue = await queueBehindIntro(owner);
  for (const id of owner.ids) await owner.move(id, null);
  await queue.finish();
  const page = await readPage(queue.page);
  expect(page.timeline).toEqual([]);
  expect(page.summary).toEqual(["This episode has no reports yet."]);
  expect(create).toHaveBeenCalledOnce();
});

test("deleting a queued episode returns 404 before generation", async () => {
  const owner = await workup();
  const queue = await queueBehindIntro(owner);
  expect((await owner.remove()).status).toBe(204);
  expect((await owner.list()).episodes).toEqual([]);
  await queue.finish();
  expect((await queue.page).status).toBe(404);
  expect(create).toHaveBeenCalledOnce();
});

test("deletion removes the episode and discards a failed summary save", async () => {
  const { id, ids, open, remove, stored, call, url } = await workup();
  const row = (await stored())!;
  const constraint = sql.identifier(`reject_summary_${id}`);
  const rejectSave = sql`alter table episodes add constraint ${constraint}
    check (id <> ${id} or summary is null) not valid`;
  await db.execute(rejectSave.inlineParams());
  try {
    expect((await open()).summary).toEqual(paid);
    expect(create).toHaveBeenCalledOnce();
    expect((await stored())?.summary).toBeNull();
  } finally {
    await db.execute(sql`alter table episodes drop constraint ${constraint}`);
  }
  expect((await remove()).status).toBe(204);
  expect((await call("GET", url)).status).toBe(404);
  expect(await stored()).toBeUndefined();

  await db.insert(episodes).values(row);
  await db.update(reports).set({ episodeId: id }).where(inArray(reports.id, ids));
  const fresh = ["This episode covers five visits."];
  create.mockResolvedValueOnce(reply(fresh));
  expect((await open()).summary).toEqual(fresh);
  expect(create).toHaveBeenCalledTimes(2);
  expect((await stored())!.summary).not.toBeNull();
});

test("moving reports in and out tracks the oldest remaining visit", async () => {
  const { move, stored, ids, id, yearly } = await workup();
  await move(ids[0]!, null);
  await memberships([ids[0]!], null);
  expect((await stored())?.startedOn).toBe(dates[1]);
  await move(ids[0]!, id);
  await memberships(ids, id);
  expect((await stored())?.startedOn).toBe(dates[0]);
  await move(yearly, id);
  expect((await stored())?.startedOn).toBe("2024-09-10");
  await move(yearly, null);
  expect((await stored())?.startedOn).toBe(dates[0]);
});

test("reassigning a member preserves an earlier episode start", async () => {
  const { move, stored, ids, id } = await workup();
  const startedOn = "2025-01-01";
  await db.update(episodes).set({ startedOn }).where(eq(episodes.id, id));
  await move(ids[0]!, id);
  expect((await stored())?.startedOn).toBe(startedOn);
  await memberships(ids, id);
});

test("deleting an episode frees every report for regrouping", async () => {
  const { remove, call, url, list, ids, group, yearly, queued, sibling } = await workup();
  expect((await remove()).status).toBe(204);
  await memberships([...ids, yearly, queued, sibling], null);
  expect((await call("GET", url)).status).toBe(404);
  expect((await list()).proposal).toEqual({ reportIds: ids, from: dates[0], to: dates[4] });
  await memberships(ids, await group());
});
