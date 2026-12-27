import { createHash, randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { expect, test, vi } from "vitest";
import { handleError } from "../../common/problem.js";
import { db } from "../../db/client.js";
import {
  profiles,
  reportMarkers,
  reports,
  reportShareOpens,
  reportShares,
} from "../../db/schema.js";
import { cipherFor } from "../../db/user-keys.js";
import type { AuthEnv } from "../../middleware/auth.js";
import { ensureSelfProfile, getOwnedProfile } from "../profiles/index.js";
import { sharedExportRoutes, sharesRoutes } from "./shares.routes.js";
import { createShare, endShare, listShares } from "./shares.service.js";

vi.mock("../../lib/supabase.js", () => ({
  supabase: {
    auth: {
      admin: {
        getUserById: async () => ({ data: { user: { email: "owner@example.com" } }, error: null }),
      },
    },
  },
}));

const appWithoutSession = new Hono().route("/share", sharedExportRoutes);
appWithoutSession.onError(handleError);

async function doneReport(userId: string, name: string, markerName: string, isSelf = false) {
  const cipher = await cipherFor(userId);
  const [profile] = await db
    .insert(profiles)
    .values({
      ownerUserId: userId,
      name: cipher.encrypt(name),
      relation: "self",
      isSelf,
      ancestry: "unknown",
    })
    .returning({ id: profiles.id });
  const [report] = await db
    .insert(reports)
    .values({
      profileId: profile!.id,
      sourceKind: "pdf",
      status: "done",
      collectedAt: "2025-03-01",
      title: cipher.encrypt(`${markerName} title`),
      note: cipher.encrypt(`${markerName} note`),
      doctorQuestions: cipher.encryptJson([`${markerName} question?`]),
    })
    .returning({ id: reports.id });
  await db
    .insert(reportMarkers)
    .values({ reportId: report!.id, rawName: markerName, value: 12.5, unit: "mg/L" });
  return { profileId: profile!.id, reportId: report!.id };
}

test("an anonymous request with an open token reads the shared report only", async () => {
  const owner = randomUUID();
  const shared = await doneReport(owner, "Asha Testcase", "Shared marker", true);
  const otherProfile = await doneReport(owner, "Ravi Testcase", "Other profile marker");
  const stranger = randomUUID();
  const strangerReport = await doneReport(stranger, "Mira Testcase", "Stranger marker");
  const { token } = await createShare(owner, shared.reportId, 7);

  const response = await appWithoutSession.request(`/share/${token}`);

  expect(response.status).toBe(200);
  const body = await response.text();
  expect(body).toContain("Shared marker");
  expect(JSON.parse(body).person).toEqual({ firstName: "Asha", age: null });
  expect(JSON.parse(body).report).toMatchObject({
    header: { title: "Shared marker title" },
    note: "Shared marker note",
    doctorQuestions: ["Shared marker question?"],
  });
  expect(body).not.toContain("v1:");
  for (const hidden of [
    "Testcase",
    owner,
    shared.profileId,
    shared.reportId,
    otherProfile.reportId,
    "Other profile marker",
    stranger,
    strangerReport.reportId,
    "Stranger marker",
    token,
    createHash("sha256").update(token).digest("hex"),
  ]) {
    expect(body).not.toContain(hidden);
  }
});

test("a wrong or ended token reads nothing", async () => {
  const owner = randomUUID();
  const { reportId } = await doneReport(owner, "Asha Testcase", "Shared marker");
  const share = await createShare(owner, reportId, 7);
  await endShare(owner, reportId, share.id);

  for (const token of [share.token, randomUUID()]) {
    const response = await appWithoutSession.request(`/share/${token}`);
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain("Shared marker");
  }
});

function signedIn(userId: string) {
  return new Hono<AuthEnv>()
    .use(async (c, next) => {
      c.set("userId", userId);
      await next();
    })
    .route("/reports", sharesRoutes)
    .onError(handleError);
}

async function activeLink() {
  const owner = randomUUID();
  const { reportId } = await doneReport(owner, "Mira Sample", "Iron");
  const share = await createShare(owner, reportId, 7);
  return { owner, reportId, ...share };
}

const open = (token: string) => appWithoutSession.request(`/share/${token}`);
const opens = (id: string) => db.$count(reportShareOpens, eq(reportShareOpens.shareId, id));
const digest = (token: string) => createHash("sha256").update(token).digest("hex");

test("each share stores only the hash of its distinct 32 byte token", async () => {
  const first = await activeLink();
  const second = await createShare(first.owner, first.reportId, 7);
  expect(first.token).not.toBe(second.token);
  const rows = await db
    .select()
    .from(reportShares)
    .where(eq(reportShares.reportId, first.reportId));
  expect(rows).toHaveLength(2);
  for (const { id, token } of [first, second]) {
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(token, "base64url")).toHaveLength(32);
    expect(rows.find((row) => row.id === id)?.tokenHash).toBe(digest(token));
    expect(JSON.stringify(rows)).not.toContain(token);
  }
});

test("anonymous shares hide the stored email prefix and preserve a chosen self name", async () => {
  for (const [name, firstName] of [
    [undefined, ""],
    ["Mira Sample", "Mira"],
  ] as const) {
    const owner = randomUUID();
    await ensureSelfProfile(owner, "owner@example.com", name);
    await ensureSelfProfile(owner, "owner@example.com", "Replacement");
    const rows = await db.select().from(profiles).where(eq(profiles.ownerUserId, owner));
    expect(rows).toHaveLength(1);
    const profileId = rows[0]!.id;
    expect((await getOwnedProfile(owner, profileId)).name).toBe(name ?? "owner");
    const reportId = randomUUID();
    await db.insert(reports).values({ id: reportId, profileId, sourceKind: "pdf", status: "done" });
    const { token } = await createShare(owner, reportId, 7);
    const response = await open(token);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ person: { firstName } });
  }
});

test("anonymous opens count only against the link used", async () => {
  const link = await activeLink();
  const other = await createShare(link.owner, link.reportId, 7);
  for (const token of [link.token, other.token, link.token]) {
    const response = await open(token);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ report: { note: "Iron note" } });
  }
  expect(await opens(link.id)).toBe(2);
  expect(await opens(other.id)).toBe(1);
  const links = await listShares(link.owner, link.reportId);
  expect(links).toHaveLength(2);
  expect(links).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: link.id, openCount: 2 }),
      expect.objectContaining({ id: other.id, openCount: 1 }),
    ]),
  );
});

test("expired links return 404 and leave the open list", async () => {
  const link = await activeLink();
  expect((await open(link.token)).status).toBe(200);
  await db
    .update(reportShares)
    .set({ expiresAt: sql`now() - interval '1 minute'` })
    .where(eq(reportShares.id, link.id));
  expect((await open(link.token)).status).toBe(404);
  expect(await listShares(link.owner, link.reportId)).toEqual([]);
  expect(await opens(link.id)).toBe(1);
});

test("revoked links return 404 and leave the open list", async () => {
  const link = await activeLink();
  const revoke = () =>
    signedIn(link.owner).request(`/reports/${link.reportId}/share/${link.id}`, {
      method: "DELETE",
    });
  expect((await open(link.token)).status).toBe(200);
  expect((await revoke()).status).toBe(204);
  const [row] = await db.select().from(reportShares).where(eq(reportShares.id, link.id));
  expect(row?.endedAt).toBeInstanceOf(Date);
  expect((await open(link.token)).status).toBe(404);
  expect(await listShares(link.owner, link.reportId)).toEqual([]);
  expect((await revoke()).status).toBe(404);
  expect(await opens(link.id)).toBe(1);
});

async function expectMissing(token: string) {
  const response = await open(token);
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({
    type: "about:blank",
    title: "This link has ended",
    status: 404,
  });
}

test("encoded punctuation cannot open a link even with a matching stored hash", async () => {
  const link = await activeLink();
  const malformed = `a+${link.token.slice(0, 8)}`;
  const id = randomUUID();
  await db.insert(reportShares).values({
    id,
    reportId: link.reportId,
    ownerUserId: link.owner,
    tokenHash: digest(malformed),
    expiresAt: link.expiresAt,
  });
  await expectMissing(encodeURIComponent(malformed));
  expect(await opens(id)).toBe(0);
  expect(await opens(link.id)).toBe(0);
  expect((await open(link.token)).status).toBe(200);
});

test("an unknown well formed token cannot open an active share", async () => {
  const link = await activeLink();
  await expectMissing((link.token.startsWith("a") ? "b" : "a") + link.token.slice(1));
  expect(await opens(link.id)).toBe(0);
  expect((await open(link.token)).status).toBe(200);
});

test("a stranger cannot list create or revoke report links", async () => {
  const link = await activeLink();
  await db
    .update(reports)
    .set({ title: null, note: null, doctorQuestions: null })
    .where(eq(reports.id, link.reportId));
  const app = signedIn(randomUUID());
  const path = `/reports/${link.reportId}/share`;
  expect.soft((await app.request(path)).status).toBe(404);
  const created = await app.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  expect.soft(created.status).toBe(404);
  expect((await app.request(`${path}/${link.id}`, { method: "DELETE" })).status).toBe(404);
  const rows = await db.select().from(reportShares).where(eq(reportShares.reportId, link.reportId));
  expect(rows).toMatchObject([{ id: link.id, ownerUserId: link.owner, endedAt: null }]);
  expect((await open(link.token)).status).toBe(200);
});
