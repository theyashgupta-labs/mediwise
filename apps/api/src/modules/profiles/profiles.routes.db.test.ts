import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { handleError } from "../../common/problem.js";
import { db } from "../../db/client.js";
import { profiles, reportFiles, reportMarkers, reports, studies } from "../../db/schema.js";
import { cipherFor } from "../../db/user-keys.js";
import type { AuthEnv } from "../../middleware/auth.js";
import { profilesRoutes } from "./profiles.routes.js";

vi.mock("../../lib/storage.js", () => ({ remove: async () => {} }));

const member = {
  name: "Asha",
  relation: "parent",
  dateOfBirth: "1960-02-29",
  sex: "female",
  ancestry: "south_asian",
  permissionConfirmed: true,
};

function account() {
  const userId = randomUUID();
  const app = new Hono<AuthEnv>()
    .use(async (c, next) => {
      c.set("userId", userId);
      c.set("email", "alice@example.com");
      c.set("name", "");
      await next();
    })
    .route("/profiles", profilesRoutes)
    .onError(handleError);

  function call(method: string, path = "", body?: object) {
    return app.request(`/profiles${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
    });
  }

  async function list() {
    const res = await call("GET");
    expect(res.status).toBe(200);
    return (await res.json()) as { id: string; name: string }[];
  }

  async function add() {
    const res = await call("POST", "", member);
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  return {
    userId,
    call,
    list,
    add,
    rows: () => db.select().from(profiles).where(eq(profiles.ownerUserId, userId)),
  };
}

test("the first profile list creates one permanent self profile", async () => {
  const owner = account();
  expect(await owner.rows()).toEqual([]);
  const first = await owner.list();
  expect(first).toMatchObject([
    { name: "alice", relation: "self", isSelf: true, dateOfBirth: null, ancestry: "unknown" },
  ]);
  const id = first[0]!.id;
  expect(await owner.rows()).toMatchObject([{ id, relation: "self", isSelf: true }]);
  expect((await owner.call("DELETE", `/${id}`)).status).toBe(409);
  expect(await owner.list()).toEqual(first);
});

test("the self profile comes first even when a relative was created earlier", async () => {
  const owner = account();
  const id = await owner.add();
  await db
    .update(profiles)
    .set({ createdAt: new Date("2020-01-01") })
    .where(eq(profiles.id, id));
  expect(await owner.list()).toMatchObject([
    { name: "alice", isSelf: true },
    { id, name: "Asha", isSelf: false },
  ]);
});

test("another account cannot list, rename or delete a relative", async () => {
  const owner = account();
  const stranger = account();
  const id = await owner.add();
  const before = await owner.rows();
  expect((await stranger.call("PATCH", `/${id}`, { name: "Mallory" })).status).toBe(404);
  expect((await stranger.call("DELETE", `/${id}`)).status).toBe(404);
  expect((await stranger.list()).map((row) => row.id)).not.toContain(id);
  expect(await owner.rows()).toEqual(before);
  expect((await owner.list()).find((row) => row.id === id)).toMatchObject({ name: "Asha" });
});

test("the eight profile limit includes self and excludes other families", async () => {
  const owner = account();
  await account().add();
  await owner.list();
  for (let i = 0; i < 7; i++) await owner.add();
  const res = await owner.call("POST", "", member);
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ title: "You can have up to 8 profiles" });
  expect(await owner.rows()).toHaveLength(8);
});

test("a renamed relative disappears after deletion and cannot be edited again", async () => {
  const owner = account();
  const id = await owner.add();
  const res = await owner.call("PATCH", `/${id}`, { name: "Asha Rao" });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ name: "Asha Rao", relation: "parent" });
  expect((await owner.list()).find((row) => row.id === id)?.name).toBe("Asha Rao");
  expect((await owner.call("DELETE", `/${id}`)).status).toBe(204);
  expect((await owner.call("PATCH", `/${id}`, { name: "x" })).status).toBe(404);
  expect(await db.select().from(profiles).where(eq(profiles.id, id))).toEqual([]);
});

async function history() {
  const owner = account();
  const profileId = await owner.add();
  const reportId = randomUUID();
  const panel = randomUUID();
  const scan = randomUUID();
  const labName = 'Made-up Labs, "North" branch';
  const cipher = await cipherFor(owner.userId);
  await db.insert(reports).values({
    id: reportId,
    profileId,
    status: "done",
    sourceKind: "pdf",
    collectedAt: "2025-02-14",
    title: cipher.encrypt("14 Feb 2025 · blood panel (2 markers), X-ray"),
    labName,
  });
  const file = { reportId, mime: "application/pdf", size: 12 };
  await db.insert(reportFiles).values([
    { ...file, id: panel, storagePath: `${reportId}/0.pdf`, labName },
    {
      ...file,
      id: scan,
      storagePath: `${reportId}/1.pdf`,
      pageIndex: 1,
      labName: "Lakeview Imaging",
    },
  ]);
  await db.insert(reportMarkers).values([
    {
      reportId,
      reportFileId: panel,
      markerKey: "ldl_cholesterol",
      rawName: "LDL Cholesterol",
      value: 131,
      unit: "mg/dL",
      status: "watch",
      labRangeHigh: 130,
      calibratedLow: 50,
      calibratedHigh: 100,
    },
    {
      reportId,
      reportFileId: panel,
      markerKey: "systolic_bp",
      rawName: "Systolic",
      value: 128,
      unit: "mmHg",
      status: "optimal",
    },
  ]);
  await db.insert(studies).values({
    reportId,
    reportFileId: scan,
    pageIndex: 1,
    kind: "xray",
    bodyRegion: "Chest",
    impressionText: "=No active lesion",
  });
  return { owner, profileId, panel, reportId, path: `/${profileId}/export.csv` };
}

test("CSV rows quote the panel lab and keep the imaging lab on the study", async () => {
  const { owner, reportId, path } = await history();
  const res = await owner.call("GET", path);
  expect(res.status).toBe(200);
  const lab = '"Made-up Labs, ""North"" branch"';
  const title = '"14 Feb 2025 · blood panel (2 markers), X-ray"';
  expect((await res.text()).split("\r\n")).toEqual([
    "Type,Report date,Report,Lab,Marker key,Marker name,Value,Unit,Status,Printed range,Calibrated range,Visit ID,Report ID",
    `marker,2025-02-14,${title},${lab},ldl_cholesterol,LDL cholesterol,131,mg/dL,watch,< 130,50 to 100,visit-2025-02-14,${reportId}`,
    `vital,2025-02-14,${title},${lab},systolic_bp,Systolic blood pressure,128,mmHg,optimal,,,visit-2025-02-14,${reportId}`,
    `study,2025-02-14,${title},Lakeview Imaging,xray,Chest,'=No active lesion,,,,,visit-2025-02-14,${reportId}`,
    "",
  ]);
});

test("CSV warns once per unchecked done report even when it has no other rows", async () => {
  const { owner, profileId, panel, reportId, path } = await history();
  await db
    .update(reportFiles)
    .set({ pageClasses: ["lab_panel", "other", "other"] })
    .where(eq(reportFiles.id, panel));
  const empty = randomUUID();
  const failed = randomUUID();
  const clear = randomUUID();
  const foreign = randomUUID();
  const otherProfile = await owner.add();
  const base = { profileId, sourceKind: "pdf", status: "done", collectedAt: "2025-03-12" } as const;
  await db.insert(reports).values([
    { ...base, id: empty, verdict: "We could not check 1 page." },
    { ...base, id: failed, status: "failed" },
    { ...base, id: clear, verdict: "All 1 markers sit in your calibrated ranges." },
    { ...base, id: foreign, profileId: otherProfile },
  ]);
  for (const id of [empty, failed, clear, foreign]) {
    await db.insert(reportFiles).values({
      reportId: id,
      storagePath: `${id}/0.pdf`,
      mime: "application/pdf",
      size: 12,
      pageClasses: id === failed || id === foreign ? ["other"] : ["lab_panel"],
    });
  }

  const response = await owner.call("GET", path);
  expect(response.status).toBe(200);
  const lines = (await response.text()).split("\r\n");
  const warning = "We could not check every page of this report.";
  const warnings = lines.filter((line) => line.includes(warning));
  expect(warnings.map((line) => line.split(",").at(-1))).toEqual([reportId, empty]);
  expect(lines.filter((line) => line.endsWith(empty))).toEqual([warnings[1]]);
  const profile = (await owner.list()).find((row) => row.id === profileId);
  expect(profile).toMatchObject({ valueCount: 5 });
  expect(profile).not.toHaveProperty("exportReports");
  expect(lines.some((line) => line.startsWith("marker,") && line.endsWith(reportId))).toBe(true);
});

test("a stranger receives 404 when exporting a relative's history", async () => {
  const { owner, reportId, path } = await history();
  expect(await (await owner.call("GET", path)).text()).toContain(reportId);
  const res = await account().call("GET", path);
  expect(res.status).toBe(404);
  expect(await res.text()).not.toContain(reportId);
});
