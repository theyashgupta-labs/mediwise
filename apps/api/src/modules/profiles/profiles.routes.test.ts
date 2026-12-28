import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { handleError } from "../../common/problem.js";
import type { AuthEnv } from "../../middleware/auth.js";
import type { ProfileValues } from "./profiles.repo.js";
import { profilesRoutes } from "./profiles.routes.js";

const store = vi.hoisted(() => {
  type Row = {
    id: string;
    ownerUserId: string;
    name: string;
    relation: string;
    dateOfBirth: string | null;
    dateOfBirthApproximate: boolean;
    sex: string | null;
    ancestry: string;
    isSelf: boolean;
    permissionConfirmedAt: Date | null;
    guardianConfirmedAt: Date | null;
  };
  const rows: Row[] = [];
  const exportRows: {
    reportRows: object[];
    markerRows: object[];
    studyRows: object[];
    measurementRows: object[];
  } = {
    reportRows: [],
    markerRows: [],
    studyRows: [],
    measurementRows: [],
  };
  const owned = (owner: string) => rows.filter((row) => row.ownerUserId === owner);
  const find = (owner: string, id: string) => owned(owner).find((row) => row.id === id);
  return {
    rows,
    exportRows,
    repo: {
      listExportRows: async () => exportRows,
      listProfilesByOwner: async (owner: string) =>
        owned(owner)
          .sort((a, b) => Number(b.isSelf) - Number(a.isSelf))
          .map((row) => ({ ...row, reportCount: 0, valueCount: 0, exportReports: null })),
      findProfileById: async (owner: string, id: string) => find(owner, id),
      countProfilesByOwner: async (owner: string) => owned(owner).length,
      insertProfile: async (owner: string, input: ProfileValues) => {
        const row = {
          dateOfBirth: null,
          sex: null,
          permissionConfirmedAt: null,
          guardianConfirmedAt: null,
          ...input,
          dateOfBirthApproximate: false,
          id: crypto.randomUUID(),
          ownerUserId: owner,
          isSelf: false,
        };
        rows.push(row);
        return row;
      },
      insertSelfProfileIfMissing: async (owner: string, name: string) => {
        if (owned(owner).some((row) => row.isSelf)) return;
        rows.push({
          id: crypto.randomUUID(),
          ownerUserId: owner,
          name,
          relation: "self",
          dateOfBirth: null,
          dateOfBirthApproximate: false,
          sex: null,
          ancestry: "unknown",
          isSelf: true,
          permissionConfirmedAt: null,
          guardianConfirmedAt: null,
        });
      },
      updateProfile: async (owner: string, id: string, input: Partial<ProfileValues>) => {
        const row = find(owner, id);
        return row && Object.assign(row, input);
      },
      deleteProfile: async (owner: string, id: string) => {
        const row = find(owner, id);
        if (row) rows.splice(rows.indexOf(row), 1);
      },
    },
  };
});

vi.mock("../storage-deletions/storage-deletions.repo.js", () => ({
  listRemovablePaths: async () => [],
}));
vi.mock("./profiles.repo.js", () => store.repo);

const app = new Hono<AuthEnv>()
  .use(async (c, next) => {
    c.set("userId", c.req.header("x-user") ?? "alice");
    c.set("email", `${c.var.userId}@example.com`);
    c.set("name", decodeURIComponent(c.req.header("x-name") ?? ""));
    await next();
  })
  .route("/profiles", profilesRoutes);
app.onError(handleError);

const member = {
  name: "Asha",
  relation: "parent",
  dateOfBirth: "1960-02-29",
  sex: "female",
  ancestry: "south_asian",
  permissionConfirmed: true,
};

function call(method: string, path: string, user = "alice", body?: object) {
  return app.request(path, {
    method,
    headers: { "x-user": user, "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  });
}

async function createMember(user = "alice") {
  const res = await call("POST", "/profiles", user, member);
  return (await res.json()) as { id: string };
}

beforeEach(() => {
  store.rows.length = 0;
  store.exportRows.reportRows = [];
  store.exportRows.markerRows = [];
  store.exportRows.studyRows = [];
  store.exportRows.measurementRows = [];
});

afterEach(() => {
  vi.useRealTimers();
});

const today = new Date("2026-10-13T06:00:00Z");
const child = { ...member, name: "Meera", relation: "child", dateOfBirth: "2015-05-01" };

function rowOf(id: string) {
  return store.rows.find((row) => row.id === id)!;
}

test("the first profile keeps whole characters within 80 UTF-16 units", async () => {
  const full = "a".repeat(78) + "🌙";
  const shorter = "b".repeat(78);
  const cases = [
    [full, full],
    [full + "x", full],
    [shorter + " 🌙", shorter],
  ] as const;
  for (const [index, [name, expected]] of cases.entries()) {
    const res = await app.request("/profiles", {
      headers: { "x-user": `user${index}`, "x-name": encodeURIComponent(name) },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject([{ name: expected }]);
  }
});

test("the first profile limits the email prefix to 80 characters", async () => {
  const res = await call("GET", "/profiles", "a".repeat(81));
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject([{ name: "a".repeat(80) }]);
});

test("the smoke script can create its adult profile", async () => {
  const script = readFileSync(new URL("../../../../../scripts/smoke.sh", import.meta.url), "utf8");
  const body = script.match(/POST "\$API_URL\/profiles" -d '([^']+)'/)?.[1];
  const res = await app.request("/profiles", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
  expect(res.status).toBe(201);
});

test("a new family member without the permission tick is refused and not saved", async () => {
  const initial = await call("GET", "/profiles");
  expect(initial.status).toBe(200);
  const profiles = await initial.json();
  expect(profiles).toMatchObject([{ isSelf: true }]);
  const originalRows = structuredClone(store.rows);
  for (const permissionConfirmed of [undefined, false]) {
    for (const input of [member, { ...child, guardianConfirmed: true }]) {
      const res = await call("POST", "/profiles", "alice", { ...input, permissionConfirmed });
      expect(res.status).toBe(400);
      expect(JSON.stringify(await res.json())).toContain("permission");
      expect(store.rows).toEqual(originalRows);
      const listed = await call("GET", "/profiles");
      expect(listed.status).toBe(200);
      expect(await listed.json()).toEqual(profiles);
    }
  }
});

test("a saved family member stores the date of the permission tick", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(today);
  const { id } = await createMember();
  vi.setSystemTime(new Date("2026-12-01T06:00:00Z"));
  expect(await listedProfile(id)).toMatchObject({
    name: member.name,
    permissionConfirmedAt: today.toISOString(),
    guardianConfirmedAt: null,
  });
});

async function listedProfile(id: string) {
  const response = await call("GET", "/profiles");
  expect(response.status).toBe(200);
  const profiles = (await response.json()) as { id: string }[];
  return profiles.find((profile) => profile.id === id);
}

test("a child under 18 needs the guardian tick and stores its date", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(today);
  expect((await call("POST", "/profiles", "alice", child)).status).toBe(400);
  const res = await call("POST", "/profiles", "alice", { ...child, guardianConfirmed: true });
  expect(res.status).toBe(201);
  const { id } = (await res.json()) as { id: string };
  expect(await listedProfile(id)).toMatchObject({
    dateOfBirth: child.dateOfBirth,
    guardianConfirmedAt: today.toISOString(),
    permissionConfirmedAt: today.toISOString(),
  });
});

test("a guardian tick on an adult stores no guardian date", async () => {
  const res = await call("POST", "/profiles", "alice", { ...member, guardianConfirmed: true });
  const { id } = (await res.json()) as { id: string };
  expect(res.status).toBe(201);
  expect(await listedProfile(id)).toMatchObject({
    dateOfBirth: member.dateOfBirth,
    guardianConfirmedAt: null,
  });
});

test("confirming an existing profile dates the tick once and keeps the first date", async () => {
  const { id } = await createMember();
  rowOf(id).permissionConfirmedAt = null;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(today);
  const path = `/profiles/${id}`;
  expect((await call("PATCH", path, "alice", { permissionConfirmed: true })).status).toBe(200);
  expect(await listedProfile(id)).toMatchObject({ permissionConfirmedAt: today.toISOString() });
  vi.setSystemTime(new Date("2026-12-01T06:00:00Z"));
  const renamed = await call("PATCH", path, "alice", { permissionConfirmed: true, name: "Asha R" });
  expect(renamed.status).toBe(200);
  expect(await listedProfile(id)).toMatchObject({
    name: "Asha R",
    permissionConfirmedAt: today.toISOString(),
  });
});

test("a new date of birth under 18 needs the guardian tick unless one is on record", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(today);
  const { id } = await createMember();
  const path = `/profiles/${id}`;
  expect((await call("PATCH", path, "alice", { dateOfBirth: "2015-05-01" })).status).toBe(400);
  expect(await listedProfile(id)).toMatchObject({
    dateOfBirth: "1960-02-29",
    guardianConfirmedAt: null,
  });
  const res = await call("PATCH", path, "alice", {
    dateOfBirth: "2015-05-01",
    guardianConfirmed: true,
  });
  expect(res.status).toBe(200);
  expect(await listedProfile(id)).toMatchObject({
    dateOfBirth: "2015-05-01",
    guardianConfirmedAt: today.toISOString(),
  });
  vi.setSystemTime(new Date("2026-12-01T06:00:00Z"));
  expect((await call("PATCH", path, "alice", { dateOfBirth: "2015-06-01" })).status).toBe(200);
  expect(await listedProfile(id)).toMatchObject({
    dateOfBirth: "2015-06-01",
    guardianConfirmedAt: today.toISOString(),
  });
});

test("the self profile stores no consent dates", async () => {
  const [self] = (await (await call("GET", "/profiles")).json()) as { id: string }[];
  const edited = await call("PATCH", `/profiles/${self!.id}`, "alice", {
    dateOfBirth: "2015-05-01",
    permissionConfirmed: true,
    guardianConfirmed: true,
  });
  expect(edited.status).toBe(200);
  expect(await listedProfile(self!.id)).toMatchObject({
    dateOfBirth: "2015-05-01",
    permissionConfirmedAt: null,
    guardianConfirmedAt: null,
  });
});

test("GET /profiles creates the self profile on the first call", async () => {
  const res = await call("GET", "/profiles");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual([
    expect.objectContaining({ name: "alice", relation: "self", isSelf: true, dateOfBirth: null }),
  ]);
});

test("a created family member is listed after the self profile", async () => {
  await call("GET", "/profiles");
  const res = await call("POST", "/profiles", "alice", member);
  expect(res.status).toBe(201);
  const list = (await (await call("GET", "/profiles")).json()) as { name: string }[];
  expect(list.map((profile) => profile.name)).toEqual(["alice", "Asha"]);
});

test("a profile of another user returns 404 on update and delete", async () => {
  const { id } = await createMember("alice");
  expect((await call("PATCH", `/profiles/${id}`, "bob", { name: "Mallory" })).status).toBe(404);
  expect((await call("DELETE", `/profiles/${id}`, "bob")).status).toBe(404);
  const bobList = (await (await call("GET", "/profiles", "bob")).json()) as { id: string }[];
  expect(bobList.map((profile) => profile.id)).not.toContain(id);
  expect(store.rows.find((row) => row.id === id)?.name).toBe("Asha");
});

test("the ninth profile returns 409", async () => {
  await call("GET", "/profiles");
  for (let i = 0; i < 7; i++)
    expect((await call("POST", "/profiles", "alice", member)).status).toBe(201);
  const res = await call("POST", "/profiles", "alice", member);
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ title: "You can have up to 8 profiles" });
});

test("the self profile cannot be removed", async () => {
  const [self] = (await (await call("GET", "/profiles")).json()) as { id: string }[];
  expect((await call("DELETE", `/profiles/${self?.id}`)).status).toBe(409);
});

test("a second self profile cannot be created", async () => {
  expect((await call("POST", "/profiles", "alice", { ...member, relation: "self" })).status).toBe(
    409,
  );
});

test("a family member is updated and removed", async () => {
  const { id } = await createMember();
  const res = await call("PATCH", `/profiles/${id}`, "alice", { name: "Asha Rao" });
  expect(await res.json()).toMatchObject({ name: "Asha Rao", relation: "parent" });
  expect((await call("DELETE", `/profiles/${id}`)).status).toBe(204);
  expect((await call("PATCH", `/profiles/${id}`, "alice", { name: "x" })).status).toBe(404);
});

test("saving a date of birth clears the approximate flag, other changes keep it", async () => {
  const { id } = await createMember();
  const row = store.rows.find((profile) => profile.id === id)!;
  row.dateOfBirthApproximate = true;

  const renamed = await call("PATCH", `/profiles/${id}`, "alice", { name: "Asha Rao" });
  expect(await renamed.json()).toMatchObject({ dateOfBirthApproximate: true });

  const dated = await call("PATCH", `/profiles/${id}`, "alice", { dateOfBirth: "1960-03-01" });
  expect(await dated.json()).toMatchObject({
    dateOfBirth: "1960-03-01",
    dateOfBirthApproximate: false,
  });
});

test("an invalid body returns a 400 problem", async () => {
  const res = await call("POST", "/profiles", "alice", { ...member, dateOfBirth: "29/02/1960" });
  expect(res.status).toBe(400);
});

const csvHeader =
  "Type,Report date,Report,Lab,Marker key,Marker name,Value,Unit,Status,Printed range,Calibrated range,Visit ID,Report ID";
const report = {
  reportId: "r1",
  reportDate: "2025-02-14",
  collectedAt: "2025-02-14",
  title: "14 Feb 2025 · blood panel (2 markers), X-ray",
  labName: 'Made-up Labs, "North" branch',
};

test("an empty profile downloads a CSV with the BOM and the header row only", async () => {
  const { id } = await createMember();
  const res = await call("GET", `/profiles/${id}/export.csv`);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("text/csv; charset=utf-8");
  const bytes = new Uint8Array(await res.arrayBuffer());
  expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
  expect(new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes)).toBe(
    `\uFEFF${csvHeader}\r\n`,
  );
});

test("the CSV quotes a lab name with a comma and quotes, types vitals and studies, and keeps the lab of each row", async () => {
  const { id } = await createMember();
  store.exportRows.markerRows = [
    {
      ...report,
      markerKey: "ldl_cholesterol",
      rawName: "LDL Cholesterol",
      value: 131,
      valueText: null,
      unit: "mg/dL",
      status: "watch",
      labRangeLow: null,
      labRangeHigh: 130,
      calibratedLow: 50,
      calibratedHigh: 100,
    },
    {
      ...report,
      markerKey: "systolic_bp",
      rawName: "Systolic",
      value: 128,
      valueText: null,
      unit: "mmHg",
      status: "optimal",
      labRangeLow: null,
      labRangeHigh: null,
      calibratedLow: null,
      calibratedHigh: null,
    },
  ];
  store.exportRows.studyRows = [
    {
      ...report,
      kind: "xray",
      bodyRegion: "Chest",
      labName: "Lakeview Imaging",
      impressionText: "=No active lesion",
      resultText: null,
      findingsText: null,
    },
  ];
  const text = await (await call("GET", `/profiles/${id}/export.csv`)).text();
  const lab = '"Made-up Labs, ""North"" branch"';
  const title = '"14 Feb 2025 · blood panel (2 markers), X-ray"';
  expect(text.split("\r\n")).toEqual([
    csvHeader,
    `marker,2025-02-14,${title},${lab},ldl_cholesterol,LDL cholesterol,131,mg/dL,watch,< 130,50 to 100,visit-2025-02-14,r1`,
    `vital,2025-02-14,${title},${lab},systolic_bp,Systolic blood pressure,128,mmHg,optimal,,,visit-2025-02-14,r1`,
    `study,2025-02-14,${title},Lakeview Imaging,xray,Chest,'=No active lesion,,,,,visit-2025-02-14,r1`,
    "",
  ]);
});

test("a visit note is one note row before the values of its report, quoted and guarded like any text", async () => {
  const { id } = await createMember();
  store.exportRows.markerRows = [
    {
      ...report,
      markerKey: "hba1c",
      rawName: "HbA1c",
      value: 5.4,
      valueText: null,
      unit: "%",
      status: "optimal",
      labRangeLow: null,
      labRangeHigh: null,
      calibratedLow: null,
      calibratedHigh: null,
    },
  ];
  store.exportRows.reportRows = [
    {
      ...report,
      verdict: null,
      pageFiles: null,
      labName: null,
      note: '=Tired for two weeks, "started walking daily"',
    },
  ];
  const lines = (await (await call("GET", `/profiles/${id}/export.csv`)).text()).split("\r\n");
  expect(lines[1]).toBe(
    `note,2025-02-14,"${report.title}",,,,"'=Tired for two weeks, ""started walking daily""",,,,,visit-2025-02-14,r1`,
  );
  expect(lines[2]).toMatch(/^marker,2025-02-14,/);
});

test("the profile CSV keeps the risk value and leaves both reversed ranges blank", async () => {
  const { id } = await createMember();
  store.exportRows.markerRows = [
    {
      ...report,
      markerKey: "ferritin",
      rawName: "Ferritin",
      value: 5,
      valueText: null,
      unit: "ng/mL",
      status: "risk",
      labRangeLow: 30,
      labRangeHigh: 13,
      calibratedLow: 30,
      calibratedHigh: 13,
    },
  ];
  const csv = await (await call("GET", `/profiles/${id}/export.csv`)).text();
  expect(csv).toContain(",ferritin,Ferritin,5,ng/mL,risk,,,visit-2025-02-14,r1");
});

test("another user's profile export returns 404", async () => {
  const { id } = await createMember("alice");
  expect((await call("GET", `/profiles/${id}/export.csv`, "bob")).status).toBe(404);
});

test("the CSV keeps only the printed range for a flagged marker", async () => {
  const { id } = await createMember();
  store.exportRows.markerRows = [
    {
      ...report,
      markerKey: "ferritin",
      rawName: "Ferritin",
      value: 80,
      valueText: null,
      unit: "ng/mL",
      status: null,
      labRangeLow: 20,
      labRangeHigh: 200,
      calibratedLow: 45,
      calibratedHigh: 300,
    },
  ];
  const text = await (await call("GET", `/profiles/${id}/export.csv`)).text();
  expect(text).toContain("80,ng/mL,,20 to 200,,visit-");
});

test.each([false, true])(
  "the CSV warns once about unread ranges with page loss %s",
  async (page) => {
    const { id } = await createMember();
    const verdict =
      "Lab ranges that we could not read: 1." + (page ? " We could not check 1 page." : "");
    store.exportRows.reportRows = [{ ...report, verdict, note: null }];
    const csv = await (await call("GET", `/profiles/${id}/export.csv`)).text();
    expect(csv.match(/^warning,/gm)).toHaveLength(1);
    expect(csv).toContain("We could not read every lab range in this report.");
    expect(csv.includes("We could not check every page of this report.")).toBe(page);
  },
);

test("the CSV keeps scan values and leaves only the reversed printed range blank", async () => {
  const { id } = await createMember();
  const row = { ...report, valueText: null, unit: "mm", status: null };
  const right = { ...row, key: "right_kidney_length", value: 105, printedRange: "120 - 90" };
  store.exportRows.measurementRows = [
    right,
    { ...row, key: "left_kidney_length", value: 110, printedRange: "90 - 120" },
  ];
  const text = await (await call("GET", `/profiles/${id}/export.csv`)).text();
  expect(text).toContain(",right_kidney_length,Right kidney length,105,mm,,,,visit-2025-02-14,r1");
  expect(text).toContain(
    ",left_kidney_length,Left kidney length,110,mm,,90 - 120,,visit-2025-02-14,r1",
  );
  expect(right.printedRange).toBe("120 - 90");
});

test("the CSV warns only about unchecked values", async () => {
  const { id } = await createMember();
  const verdict = "We could not check every value on this report.";
  store.exportRows.reportRows = [{ ...report, verdict, note: null }];
  const csv = await (await call("GET", `/profiles/${id}/export.csv`)).text();
  expect(csv.match(/^warning,/gm)).toHaveLength(1);
  expect(csv).toContain(verdict);
  expect(csv).not.toMatch(/every page|every lab range/);
});
