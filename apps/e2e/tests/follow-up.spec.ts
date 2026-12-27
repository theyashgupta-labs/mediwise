import { readFile } from "node:fs/promises";
import { expect, type Page, test } from "@playwright/test";
import { apiPort } from "../local-env";
import { addReportReadTime, createMember, readReport, signUp } from "./report-setup";

const fixture = (path: string) => new URL(`../../api/fixtures/${path}`, import.meta.url).pathname;
const firstScan = fixture("studies/usg-pelvis-2025-03-18.pdf");
const repeatScan = fixture("studies/usg-pelvis-2025-03-22.pdf");
const labPanel = fixture("golden/sample-2025.pdf");
const member = "Follow Up";

async function history(page: Page, files: string[]) {
  const { token, profileId } = await createMember(page, 3, {
    name: member,
    dateOfBirth: "1983-05-10",
    sex: "female",
  });
  const reports: string[] = [];
  for (const file of files) reports.push(await readReport(token, profileId, file));
  await page.evaluate((id) => localStorage.setItem("activeProfileId", id), profileId);
  return reports;
}

/** Uploads one file for the member and returns the report id once the read is done. */
async function upload(page: Page, file: string) {
  addReportReadTime();
  await page.goto("/reports/upload");
  const switcher = page.locator("main").getByTestId("profile-switcher-inline");
  await switcher.click();
  await page.getByTestId("profile-option").filter({ hasText: member }).click();
  await expect(switcher).toContainText(member);
  await page.getByTestId("upload-input").setInputFiles(file);
  await page.getByTestId("upload-submit").click();

  await expect(page).toHaveURL(/\/reports\/[0-9a-f-]{36}$/);
  await expect(page.getByTestId("report-done")).toBeVisible({ timeout: 90_000 });
  const id = new URL(page.url()).pathname.split("/").at(-1) ?? "";
  return id;
}

test("a new user with three credits adds a family member profile", async ({ page }) => {
  await signUp(page, 3);
  await page.goto("/profiles");
  await page.getByTestId("profile-add").click();
  await page.getByTestId("profile-name").fill(member);
  await page.getByTestId("profile-relation").click();
  await page.getByTestId("profile-relation-parent").click();
  await page.getByTestId("profile-dob").fill("1983-05-10");
  await page.getByTestId("profile-sex").click();
  await page.getByTestId("profile-sex-female").click();
  await page.getByTestId("profile-ancestry").click();
  await page.getByTestId("profile-ancestry-unknown").click();
  await page.getByTestId("profile-permission").check();
  await page.getByTestId("profile-submit").click();

  await expect(page.getByTestId("profile-card").filter({ hasText: member })).toBeVisible();
});

test("the first pelvis ultrasound shows the adnexal mass as a finding", async ({ page }) => {
  await history(page, []);
  await upload(page, firstScan);

  await expect(page.getByTestId("finding-study_alert")).toContainText(/mass/i);
});

test("a repeat ultrasound four days later links to the first one with no form", async ({
  page,
}) => {
  const [firstId] = await history(page, [firstScan]);
  await upload(page, repeatScan);

  const link = page.getByTestId("report-link-later");
  await expect(link).toBeVisible();
  await expect(link.getByRole("link")).toHaveAttribute("href", `/reports/${firstId}`);
  await expect(link.getByTestId("report-link-detected")).toBeVisible();
  await expect(link.getByTestId("report-link-dismiss")).toBeVisible();
});

test("the first report moves the mass to Settled with both study dates and the second lab", async ({
  page,
}) => {
  const [firstId, repeatId] = await history(page, [firstScan, repeatScan]);
  await page.goto(`/reports/${firstId}`);

  const link = page.getByTestId("report-link-earlier");
  await expect(link).toBeVisible();
  await expect(link.getByRole("link")).toHaveAttribute("href", `/reports/${repeatId}`);
  const settled = page.getByTestId("settled-findings");
  await expect(settled).toContainText("complex mass in the right adnexa");
  await expect(settled).toContainText("No adnexal mass is seen");
  await expect(settled).toContainText("18 Mar 2025");
  await expect(settled).toContainText("22 Mar 2025");
  await expect(settled).toContainText("Riverside Diagnostics");
  await expect(page.getByTestId("finding-study_alert")).toHaveCount(0);
});

test("a third report within 45 days makes the profile propose an episode, and saving it lists it", async ({
  page,
}) => {
  const [firstId, repeatId] = await history(page, [firstScan, repeatScan]);
  const panelId = await upload(page, labPanel);
  await expect(page.getByTestId("score-value")).toHaveText("88");

  await page.goto("/profiles");
  const proposal = page.getByTestId("episode-proposal");
  await expect(proposal).toBeVisible();
  await proposal.getByTestId("episode-proposal-name").fill("Pelvis workup");
  await proposal.getByTestId("episode-proposal-save").click();

  const episodes = page.getByTestId("episode-list");
  await expect(episodes).toContainText("Pelvis workup");
  await expect(page.getByTestId("episode-proposal")).toHaveCount(0);
  await episodes.getByRole("link", { name: "Pelvis workup" }).click();
  const links = page.getByTestId("episode-timeline").getByRole("link");
  await expect(links).toHaveCount(3);
  const paths = await links.evaluateAll((rows) => rows.map((row) => row.getAttribute("href")));
  const expected = [firstId, repeatId, panelId].map((id) => `/reports/${id}`);
  expect(paths.toSorted()).toEqual(expected.toSorted());
});

test("a share link opens the doctor export with no session", async ({ browser, page }) => {
  const [panelId] = await history(page, [labPanel]);
  await page.goto(`/reports/${panelId}`);
  await page.getByTestId("report-share").click();
  const url = await page.getByTestId("share-link").inputValue();
  expect(url).toMatch(/\/share\/[\w-]+$/);
  await page.keyboard.press("Escape");

  const guest = await browser.newContext();
  const shared = await guest.newPage();
  const opened = shared.waitForResponse((response) => {
    const target = new URL(response.url());
    return (
      response.request().method() === "GET" &&
      target.port === String(apiPort) &&
      target.pathname === new URL(url).pathname
    );
  });
  await shared.goto(url);
  const response = await opened;
  expect(response.status()).toBe(200);
  expect(response.headers()["cache-control"]).toBe("no-store");
  const data = (await response.json()) as { person: unknown };
  expect(data.person).toEqual({ firstName: "Follow", age: expect.any(Number) });
  const payload = JSON.stringify(data);
  expect(payload).not.toContain(member);
  expect(payload).not.toContain("1983-05-10");
  await expect(shared.getByTestId("report-export")).toContainText("Sunrise Diagnostics");
  const article = shared.getByTestId("report-export");
  await expect(article.getByText("Follow", { exact: true })).toBeVisible();
  await expect(article).not.toContainText(member);
  await expect(article).not.toContainText("10 May 1983");
  await expect(shared.getByTestId("export-download-pdf")).toBeVisible();
  await expect(shared).toHaveTitle(/-mediwise$/);
  await expect(shared.getByTestId("profile-menu")).toHaveCount(0);
  await guest.close();
});

test("Settings downloads the CSV of the active profile with the lab values", async ({ page }) => {
  await history(page, [firstScan, repeatScan, labPanel]);
  await page.goto("/settings");
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("profile-csv").click(),
  ]);
  const csv = await readFile(await download.path(), "utf8");

  expect(download.suggestedFilename()).toMatch(/\.csv$/);
  expect(csv).toContain("complex mass in the right adnexa");
  expect(csv).toContain("No adnexal mass is seen");
  expect(csv.split("\n").find((row) => row.includes(",vitamin_d,"))).toContain(",13,");
});

test("in Hindi the report page keeps its values and shows Hindi text", async ({ page }) => {
  const [panelId] = await history(page, [labPanel]);
  await page.goto("/settings");
  await page.getByTestId("language-select").click();
  await page.getByTestId("language-option-hi").click();
  await expect(page.locator("html")).toHaveAttribute("lang", "hi");

  await page.goto(`/reports/${panelId}`);
  await expect(page.getByTestId("report-done")).toBeVisible();
  await expect(page.getByTestId("score-value")).toHaveText("88");
  await expect(page.getByTestId("marker-row-vitamin_d")).toContainText("13");
  await expect(page.locator("#report-sections")).toHaveText("रिपोर्ट के हिस्से");
  await expect(page.locator("#markers > summary h3")).toHaveText(/^मार्कर\s*\d+$/);
  await expect(page.locator("#follow-ups > summary h3")).toHaveText(/^अगले कदम\s*\d+$/);
  const compare = page.getByTestId("report-compare-link");
  const exportLink = page.getByTestId("report-export-link");
  const share = page.getByTestId("report-share");
  await expect(compare).toHaveAccessibleName("रिपोर्ट की तुलना करें");
  await expect(exportLink).toHaveAccessibleName("डॉक्टर के लिए एक्सपोर्ट करें");
  await expect(share).toHaveAccessibleName("अपने डॉक्टर के साथ शेयर करें");
  await expect(page.getByTestId("report-done")).toContainText(/[ऀ-ॿ]/);
});
