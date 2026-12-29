import { readFile } from "node:fs/promises";
import { expect, type Page, type Request, test } from "@playwright/test";
import { apiPort } from "../local-env";
import {
  accessToken,
  callApi,
  createMember,
  grantCredits,
  newEmail,
  password,
  readReport,
  sample,
  signUp,
} from "./report-setup";

const member = "Test Member";
const policyVersion = "2026-10-15";

function addMember(page: Page) {
  return createMember(page, 1, { name: member, dateOfBirth: "1965-04-12", sex: "male" });
}

async function withReport(page: Page) {
  const { token, profileId } = await addMember(page);
  const reportId = await readReport(token, profileId);
  await page.evaluate((id) => localStorage.setItem("activeProfileId", id), profileId);
  return { token, reportId };
}

async function get(path: string, token: string) {
  const res = await callApi("GET", path, token);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

test("sign-up with both consent boxes clear makes no account", async ({ page }) => {
  const email = newEmail();
  await page.goto("/signup");
  await page.getByTestId("auth-email").fill(email);
  await page.getByTestId("auth-password").fill(password);
  const requests: string[] = [];
  const record = (request: Request) => {
    if (new URL(request.url()).pathname === "/auth/v1/signup") requests.push(request.url());
  };
  page.on("request", record);
  await page.getByTestId("auth-submit").click();
  await expect(page.getByText("Tick this box to continue.")).toHaveCount(2);
  await expect(page).toHaveURL(/\/signup$/);
  page.off("request", record);
  expect(requests).toEqual([]);
});

test("a new user signs up with one request after a double click and two Enter presses, and gets one report credit", async ({
  page,
}) => {
  const email = newEmail();
  const signUps: string[] = [];
  const count = (request: Request) => {
    if (request.url().includes("/auth/v1/signup")) signUps.push(request.url());
  };
  page.on("request", count);
  await page.goto("/signup");
  await page.getByTestId("auth-email").fill(email);
  await page.getByTestId("auth-password").fill(password);
  await page.getByTestId("auth-consent-terms").check();
  await page.getByTestId("auth-consent-health_data").check();
  await page.getByTestId("auth-submit").dblclick();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("profile-menu")).toBeVisible();
  page.off("request", count);
  expect(signUps).toHaveLength(1);

  grantCredits(email, 1);
  const { status, body } = await get("/me", await accessToken(page));
  expect(status).toBe(200);
  expect(body.credits).toBe(1);
});

test("both consents are stored with the policy version right after the sign-up", async ({
  page,
}) => {
  const { token } = await signUp(page);
  const { status, body } = await get("/me/consents", token);
  const consents = body.consents as { kind: string; policyVersion: string }[];
  expect(status).toBe(200);
  expect(consents.map(({ kind }) => kind).toSorted()).toEqual(["health_data", "terms"]);
  expect(body.policyVersion).toBe(policyVersion);
  for (const consent of consents) expect(consent.policyVersion).toBe(policyVersion);
  expect(body.missing).toEqual([]);
});

test("the user adds a family member profile", async ({ page }) => {
  const { token } = await signUp(page);
  await page.goto("/profiles");
  await page.getByTestId("profile-add").click();
  await page.getByTestId("profile-name").fill(member);
  await page.getByTestId("profile-relation").click();
  await page.getByTestId("profile-relation-parent").click();
  await page.getByTestId("profile-dob").fill("1965-04-12");
  await page.getByTestId("profile-sex").click();
  await page.getByTestId("profile-sex-male").click();
  await page.getByTestId("profile-ancestry").click();
  await page.getByTestId("profile-ancestry-unknown").click();
  await page.getByTestId("profile-permission").check();
  await page.getByTestId("profile-submit").click();

  await expect(page.getByTestId("profile-card").filter({ hasText: member })).toBeVisible();

  const response = await callApi("GET", "/profiles", token);
  expect(response.status).toBe(200);
  const profiles = (await response.json()) as { name: string }[];
  expect(profiles.filter((profile) => profile.name === member)).toMatchObject([
    {
      name: member,
      relation: "parent",
      dateOfBirth: "1965-04-12",
      sex: "male",
      ancestry: "unknown",
    },
  ]);
});

test("the user uploads the 2025 sample and the read reaches done", async ({ page }) => {
  test.setTimeout(150_000);
  const { token, profileId } = await addMember(page);
  await page.goto("/reports/upload");
  const switcher = page.locator("main").getByTestId("profile-switcher-inline");
  await switcher.click();
  await page.getByTestId("profile-option").filter({ hasText: member }).click();
  await expect(switcher).toContainText(member);
  await page.getByTestId("upload-input").setInputFiles(sample.pathname);
  await page.getByTestId("upload-submit").click();

  await expect(page).toHaveURL(/\/reports\/[0-9a-f-]{36}$/);
  await expect(page.getByTestId("report-done")).toBeVisible({ timeout: 90_000 });

  const reportId = new URL(page.url()).pathname.split("/").at(-1);
  const { status, body } = await get("/me/export?files=1", token);
  expect(status).toBe(200);
  expect(body.reports).toMatchObject([{ id: reportId, profileId, status: "done" }]);
  const files = body.files as { reportId: string; name: string; url: string }[];
  expect(files).toMatchObject([{ reportId, name: "sample-2025.pdf" }]);
  const file = await fetch(files[0]!.url);
  expect(file.status).toBe(200);
  const pdf = Buffer.from(await file.arrayBuffer());
  expect(pdf.equals(await readFile(sample))).toBe(true);
});

test("the data download holds both consents with the policy version", async ({ page }) => {
  const { token, reportId } = await withReport(page);
  const { status, body } = await get("/me/export", token);
  expect(status).toBe(200);
  const profiles = body.profiles as { id: string; name: string }[];
  const family = profiles.filter((profile) => profile.name === member);
  expect(family).toHaveLength(1);
  expect(family[0]).toMatchObject({ relation: "parent", dateOfBirth: "1965-04-12" });
  expect(body.reports).toMatchObject([
    {
      id: reportId,
      profileId: family[0]!.id,
      status: "done",
    },
  ]);
  const consents = body.consents as { kind: string; policyVersion: string }[];
  expect(consents.map(({ kind }) => kind).toSorted()).toEqual(["health_data", "terms"]);
  for (const consent of consents) expect(consent.policyVersion).toBe(policyVersion);
});

test("the data download with files gives a 5-minute link that downloads the uploaded PDF", async ({
  page,
}) => {
  const { token } = await withReport(page);
  const { body } = await get("/me/export?files=1", token);
  const files = body.files as { name: string; url: string }[];
  expect(files.map(({ name }) => name)).toEqual(["sample-2025.pdf"]);
  const fileToken = new URL(files[0]!.url).searchParams.get("token")!;
  const claims = JSON.parse(Buffer.from(fileToken.split(".")[1]!, "base64url").toString()) as {
    iat: number;
    exp: number;
  };
  expect(claims.exp - claims.iat).toBe(300);
  const file = await fetch(files[0]!.url);
  expect(file.status).toBe(200);
  expect(file.headers.get("content-disposition")).toContain("sample-2025.pdf");
  const pdf = Buffer.from(await file.arrayBuffer());
  expect(pdf.subarray(0, 4).toString()).toBe("%PDF");
  expect(pdf.equals(await readFile(sample))).toBe(true);

  await page.goto("/settings");
  const [download, exported] = await Promise.all([
    page.waitForEvent("download"),
    page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        response.request().method() === "GET" &&
        url.port === String(apiPort) &&
        url.pathname === "/me/export" &&
        url.searchParams.get("files") === "1"
      );
    }),
    page.getByTestId("export-download").click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/^mediwise-export-.*\.json$/);
  const saved = JSON.parse(await readFile(await download.path(), "utf8")) as object;
  expect(exported.status()).toBe(200);
  const data = (await exported.json()) as Record<string, unknown>;
  expect(data.markers).toEqual(
    expect.arrayContaining([expect.objectContaining({ markerKey: "vitamin_d", value: 13 })]),
  );
  delete data.files;
  expect(saved).toEqual(data);
  expect(saved).not.toHaveProperty("files");
  await expect(page.getByTestId("export-file")).toHaveText(["sample-2025.pdf"]);
});

test("the report shows the score and the golden marker values", async ({ page }) => {
  const { reportId } = await withReport(page);
  await page.goto(`/reports/${reportId}`);
  await expect(page.getByTestId("score-value")).toHaveText("89");
  await page.locator("details#markers > summary").click();
  for (const [key, reading] of [
    ["vitamin_d", "13ng/mL"],
    ["ldl_cholesterol", "150mg/dL"],
    ["tsh", "5.3µIU/mL"],
  ] as const) {
    const row = page.getByTestId(`marker-row-${key}`);
    const group = page.locator("#markers details").filter({ has: row });
    await group.locator("summary").click();
    const value = row.locator(":scope > .font-mono");
    await expect(value).toHaveText(reading);
    await expect(value).toBeVisible();
  }
});

test("the doctor export opens with the report values", async ({ page }) => {
  const { reportId } = await withReport(page);
  await page.goto(`/reports/${reportId}`);
  const popup = page.waitForEvent("popup");
  await page.getByTestId("report-export-link").click();
  const exportPage = await popup;
  await expect(exportPage.getByTestId("report-export")).toContainText("Sunrise Diagnostics");
  const markers = exportPage
    .getByTestId("report-export")
    .getByRole("region", { name: "Markers", exact: true });
  await markers.getByRole("button", { name: /^Show all [0-9,]+ markers$/ }).click();
  for (const [name, value, unit] of [
    ["Vitamin D (25-OH)", "13", "ng/mL"],
    ["LDL cholesterol", "150", "mg/dL"],
  ] as const) {
    const row = markers.getByRole("row").filter({
      has: exportPage.getByRole("rowheader", { name, exact: true }),
    });
    await expect(row.getByRole("cell", { name: value, exact: true })).toBeVisible();
    await expect(row.getByRole("cell", { name: unit, exact: true })).toBeVisible();
  }
  await exportPage.close();
});

test("the profile CSV holds every value of the report", async ({ page }) => {
  const { token } = await withReport(page);
  const { status, body } = await get("/me/export", token);
  expect(status).toBe(200);
  const markers = body.markers as {
    markerKey: string | null;
    value: number | null;
    valueText: string | null;
    unit: string | null;
    reportId: string;
  }[];
  expect(markers.length).toBeGreaterThan(0);
  await page.goto("/profiles");
  const card = page.getByTestId("profile-card").filter({ hasText: member });
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    card.getByTestId("profile-csv").click(),
  ]);
  const csv = await readFile(await download.path(), "utf8");

  expect(download.suggestedFilename()).toMatch(/\.csv$/);
  const rows = csv.trimEnd().split("\r\n").slice(1);
  const values = rows.map((row) => {
    const cells = Array.from(row.matchAll(/(?:^|,)("(?:[^"]|"")*"|[^,]*)/g), (match) =>
      match[1]!.replace(/^"|"$/g, "").replaceAll('""', '"'),
    );
    expect(cells).toHaveLength(13);
    return [cells[4], cells[6], cells[7], cells[12]];
  });
  const expected = markers.map(({ markerKey, value, valueText, unit, reportId }) => [
    markerKey ?? "",
    String(value ?? valueText ?? ""),
    unit ?? "",
    reportId,
  ]);
  expected.push(["", "We could not check every page of this report.", "", markers[0]!.reportId]);
  expect(values.toSorted()).toEqual(expected.toSorted());
  expect(csv.split("\n").find((row) => row.includes(",vitamin_d,"))).toContain(",13,");
});

test("the user signs out and lands on the sign-in page", async ({ page }) => {
  await signUp(page);
  await page.goto("/profiles");
  await page.getByTestId("profile-menu").click();
  await page.getByTestId("sign-out").click();

  await expect(page).toHaveURL(/\/login/);
  await expect(page.getByTestId("auth-email")).toBeVisible();
  await page.goto("/profiles");
  await expect(page).toHaveURL(/\/login\?/);
  await expect(page.getByTestId("auth-email")).toBeVisible();
});
