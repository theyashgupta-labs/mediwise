import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type BrowserContext, expect, type Locator, type Page, test } from "@playwright/test";
import { runCommand } from "../run-command";
import { checkSelection, expectContentLoaded, visit, waitForLayout } from "./readiness";

const locale = process.env.SCREENS_LOCALE === "hi" ? "hi" : "en";
const asked = process.env.SCREENS_LOCALE === "en" || process.env.SCREENS_LOCALE === "hi";
const apiUrl = process.env.SCREENS_API_URL ?? "http://localhost:3001";
const only = process.env.SCREENS_PAGES?.split(",");
const outDir = new URL(
  `../../../${process.env.SCREENS_OUT ?? `docs/screens${locale === "en" ? "" : `/${locale}`}`}/`,
  import.meta.url,
);
const resultsDir = new URL("../test-results/screens/", import.meta.url);
const themes = ["light", "dark"] as const;
const headings = {
  findings: { en: "Findings", hi: "नतीजे" },
  moveFirst: { en: "Move first", hi: "पहले इन पर काम करें" },
};

test.use({ baseURL: process.env.SCREENS_URL ?? "http://localhost:5173" });

type Report = { id: string; title: string };
type Shot = { name: string; path: string; anchor?: (page: Page) => Locator };

/**
 * Lists the reports of the demo profile with this name, newest first.
 */
async function reportsOf(page: Page, profileName: string): Promise<Report[]> {
  return page.evaluate(
    async ({ apiUrl, profileName }) => {
      const key = Object.keys(localStorage).find((name) => name.endsWith("-auth-token"));
      const token = JSON.parse(localStorage.getItem(key ?? "") ?? "{}").access_token as string;
      const get = (path: string) =>
        fetch(`${apiUrl}${path}`, { headers: { authorization: `Bearer ${token}` } }).then((res) =>
          res.json(),
        );
      const profiles = (await get("/profiles")) as { id: string; name: string }[];
      const profile = profiles.find((item) => item.name === profileName);
      if (!profile) throw new Error(`No demo profile ${profileName}.`);
      const list = (await get(`/reports?profileId=${profile.id}`)) as { items: Report[] };
      return list.items;
    },
    { apiUrl, profileName },
  );
}

/**
 * Writes the capture locale into the saved session.
 *
 * @remarks
 * The account locale wins at sign-in, so this changes the capture session and leaves the shared demo account as it is.
 */
function withLocale(statePath: string) {
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  for (const origin of state.origins)
    for (const item of origin.localStorage)
      if (item.name.endsWith("-auth-token")) {
        const session = JSON.parse(item.value);
        session.user.user_metadata.locale = locale;
        item.value = JSON.stringify(session);
      }
  writeFileSync(statePath, JSON.stringify(state));
}

async function scrollTo(anchor: Locator) {
  const visible = anchor.filter({ visible: true }).first();
  await expect(visible).toBeVisible();
  let previous: number | undefined;
  await expect
    .poll(async () => {
      const { top, aligned } = await visible.evaluate((element) => {
        const header = document
          .querySelector('[data-testid="profile-switcher-inline"]')
          ?.closest("header");
        if (!header) throw new Error("Missing phone header");
        const offset = header.getBoundingClientRect().bottom + 20;
        const limit = Math.max(0, document.documentElement.scrollHeight - innerHeight);
        const desired = scrollY + element.getBoundingClientRect().top - offset;
        const target = Math.min(limit, Math.max(0, desired));
        window.scrollTo({ top: target, behavior: "instant" });
        const top = element.getBoundingClientRect().top;
        return { top, aligned: Math.abs(scrollY - target) <= 1 };
      });
      const stable = previous === top;
      previous = top;
      return stable && aligned;
    })
    .toBe(true);
  await expect(visible).toBeInViewport();
}

/**
 * Answers the consent check as given, so the upload page shows its drop zone.
 *
 * @remarks
 * A real consent would change the shared demo account, which other sessions also capture.
 */
async function skipConsentGate(context: BrowserContext) {
  await context.route(`${apiUrl}/me/consents`, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), missing: [] } });
  });
}

test("the landing phone screens in one language", async ({ browser }) => {
  test.skip(
    !asked,
    "Set SCREENS_LOCALE to en or hi. The capture overwrites the committed screens.",
  );
  const password = process.env.MEDIWISE_DEMO_PASSWORD;
  if (!password)
    throw new Error(
      "MEDIWISE_DEMO_PASSWORD is not set. " +
        "Run through ~/.dispatch/vault-run --keys MEDIWISE_DEMO_PASSWORD -- <command>.",
    );
  mkdirSync(resultsDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });

  const login = await browser.newContext();
  const page = await login.newPage();
  await page.goto("/login");
  await page.getByTestId("auth-email").fill("arjun.demo@example.com");
  await page.getByTestId("auth-password").fill(password);
  await page.getByTestId("auth-submit").click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 20_000 });
  const [arjun] = await reportsOf(page, "Arjun Mehta");
  const meera = (await reportsOf(page, "Meera Mehta")).find((report) =>
    report.title.startsWith("24 Feb 2025"),
  );
  if (!arjun || !meera) throw new Error("The demo account is missing a sample report.");
  const statePath = fileURLToPath(new URL("state.json", resultsDir));
  await login.storageState({ path: statePath });
  await login.close();
  withLocale(statePath);

  const report = `/reports/${arjun.id}`;
  const heading = (name: string) => (page: Page) =>
    page.getByRole("heading", { name: new RegExp(`^${name}( \\d+)?$`) });
  const shots = (
    [
      {
        name: "report",
        path: report,
        anchor: (page) => page.locator('section[aria-labelledby="verdict"]'),
      },
      { name: "upload", path: "/reports/upload" },
      { name: "move-first", path: report, anchor: heading(headings.moveFirst[locale]) },
      { name: "marker", path: `${report}/markers/vitamin_b12` },
      { name: "findings", path: report, anchor: heading(headings.findings[locale]) },
      { name: "trends", path: "/trends" },
      { name: "alert", path: `/reports/${meera.id}`, anchor: heading(headings.findings[locale]) },
    ] satisfies Shot[]
  ).filter((shot) => !only || only.includes(shot.name));

  checkSelection(
    only,
    shots.map((shot) => shot.name),
  );
  for (const theme of themes) {
    const context = await browser.newContext({
      viewport: { width: 400, height: 866 },
      deviceScaleFactor: 1.5,
      colorScheme: theme,
      storageState: statePath,
    });
    await context.addInitScript(
      (values) => {
        localStorage.setItem("theme", values.theme);
        localStorage.setItem("locale", values.locale);
      },
      { theme, locale },
    );
    await skipConsentGate(context);
    const shotPage = await context.newPage();
    for (const shot of shots) {
      await visit(shotPage, shot.path);
      await expect(shotPage.locator("html")).toHaveAttribute("lang", locale);
      const profile = shot.name === "alert" ? "Meera Mehta" : "Arjun Mehta";
      const switcher = shotPage.locator("header").getByTestId("profile-switcher-inline");
      await expect(switcher).toContainText(profile);
      const ready =
        shot.name === "upload"
          ? shotPage.getByTestId("upload-submit")
          : shot.name === "marker"
            ? shotPage.getByRole("heading", { level: 1, name: "Vitamin B12", exact: true })
            : shot.name === "trends"
              ? shotPage.getByTestId("trend-row").first()
              : shotPage.getByTestId("report-done").locator("#report-sections");
      await expect(ready).toBeVisible();
      if (shot.name === "upload") {
        const input = shotPage.getByTestId("upload-input");
        await expect(input).toBeAttached();
        await expect(input).toHaveAttribute("type", "file");
        await expect(input).toBeEnabled();
        await expect(shotPage.locator("label").filter({ has: input })).toBeVisible();
      } else if (shot.name === "marker") {
        await expect(shotPage.locator("main #knowledge")).toBeVisible();
      } else if (shot.name === "trends") {
        await expect(ready).toHaveAttribute("href", /^\/trends\/[^/]+$/);
      } else {
        const reportStatus = shotPage
          .getByTestId("report-done")
          .locator(':scope > [role="status"]');
        await expect(reportStatus).toHaveCount(0);
      }
      await expect(shotPage.locator('[role="status"] .animate-spin')).toHaveCount(0);
      await expectContentLoaded(shotPage);
      await waitForLayout(shotPage);
      if (shot.anchor) {
        await scrollTo(shot.anchor(shotPage));
        await waitForLayout(shotPage);
      }
      await expectContentLoaded(shotPage);
      await expect(switcher).toContainText(profile);
      await expect(shotPage.locator("html")).toHaveAttribute("lang", locale);
      await expect(ready).toBeVisible();
      expect(new URL(shotPage.url()).pathname).toBe(shot.path);
      const png = fileURLToPath(new URL(`${shot.name}-${theme}.png`, resultsDir));
      await shotPage.screenshot({ path: png, animations: "disabled", caret: "hide" });
      const webp = fileURLToPath(new URL(`${shot.name}-${theme}.webp`, outDir));
      runCommand("cwebp", ["-quiet", "-q", "80", png, "-o", webp]);
    }
    await context.close();
  }
});
