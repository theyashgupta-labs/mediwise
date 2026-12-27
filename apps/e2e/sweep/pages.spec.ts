import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type Browser, expect, type Page, test } from "@playwright/test";
import { expectContentLoaded, waitForLayout } from "./readiness";

const label = process.env.SWEEP_LABEL;
const only = process.env.SWEEP_PAGES?.split(",");
const widths = (process.env.SWEEP_WIDTHS ?? "390,1280").split(",").map(Number);
const outDir = new URL(
  `../../../${process.env.SWEEP_OUT ?? "docs/design/pages"}/`,
  import.meta.url,
);
const menu = process.env.SWEEP_MENU;
const scrolled = process.env.SWEEP_SCROLLED === "1";
const resultsDir = new URL("../test-results/", import.meta.url);
const themes = ["light", "dark"] as const;
const email = "arjun.demo@example.com";
const slots = [
  "button",
  "input",
  "textarea",
  "select-trigger",
  "checkbox",
  "switch",
  "tabs-trigger",
  "badge",
  "card",
  "dialog-trigger",
  "dropdown-menu-trigger",
  "sheet-trigger",
  "label",
] as const;

type Theme = (typeof themes)[number];
type Target = { name: string; path: string };

const signedOut: Target[] = [
  { name: "login", path: "/login" },
  { name: "signup", path: "/signup" },
  { name: "forgot-password", path: "/forgot-password" },
  { name: "reset-password", path: "/reset-password" },
  { name: "delete-account", path: "/delete-account" },
  { name: "privacy", path: "/privacy" },
  { name: "terms", path: "/terms" },
  { name: "refunds", path: "/refunds" },
  { name: "contact", path: "/contact" },
];

const signedIn: Target[] = [
  { name: "home", path: "/" },
  { name: "reports", path: "/reports" },
  { name: "upload", path: "/reports/upload" },
  { name: "trends", path: "/trends" },
  { name: "compare", path: "/compare" },
  { name: "ask", path: "/ask" },
  { name: "credits", path: "/credits" },
  { name: "profiles", path: "/profiles" },
  { name: "settings", path: "/settings" },
  { name: "year-review", path: "/year-review" },
  { name: "admin", path: "/admin" },
  { name: "kitchen-sink", path: "/dev/kitchen-sink" },
];

const inventory: Record<string, Record<string, number>> = {};

async function settle(page: Page, { name, path }: Target) {
  const id = (value: string) => page.getByTestId(value);
  const heading = (name: string) => page.getByRole("heading", { name, exact: true, level: 1 });
  const noReview = /^(No year in review yet|अभी साल का सार नहीं है)$/;
  const views = new Map([
    ["login", heading("Sign in")],
    ["signup", heading("Create an account")],
    ["forgot-password", heading("Reset your password")],
    ["reset-password", heading("This link does not work")],
    ["delete-account", heading("Delete your MediWise account")],
    ["privacy", heading("Privacy policy")],
    ["terms", heading("Terms of use")],
    ["refunds", heading("Refund policy")],
    ["contact", heading("Contact")],
    ["home", id("latest-report-link")],
    ["reports", page.locator('[aria-labelledby="reports-done"] a').first()],
    ["upload", id("upload-submit").or(id("consent-submit"))],
    ["trends", id("trend-row").first()],
    ["compare", id("compare-summary")],
    ["ask", id("assistant-chat").or(id("assistant-off"))],
    ["credits", id("credits-balance")],
    ["profiles", id("profile-card").first()],
    ["settings", id("profile-csv")],
    [
      "year-review",
      page
        .getByRole("button", { name: /^(Print|प्रिंट करें)$/ })
        .or(page.getByRole("heading", { name: noReview })),
    ],
    [
      "admin",
      page
        .getByRole("heading", { name: "Failed reads", exact: true })
        .or(heading("We could not find this page")),
    ],
    ["kitchen-sink", id("score-ring-widest").first()],
    ["report", id("report-done").locator("#report-sections")],
    ["export", id("report-export")],
    ["marker", page.locator("main #knowledge")],
    ["trend", id("value-chart")],
    ["episode", id("episode-timeline")],
  ]);
  const ready = views.get(name);
  if (!ready) throw new Error(`Missing readiness check for ${name}`);
  await expect(ready).toBeVisible();
  if (name !== "kitchen-sink") await expectContentLoaded(page);
  await waitForLayout(page);
  await expect(ready).toBeVisible();
  expect(new URL(page.url()).pathname).toBe(path);
}

async function scrollWindow(page: Page, top: number) {
  await page.evaluate((top) => window.scrollTo({ top, behavior: "instant" }), top);
  await expect
    .poll(() =>
      page.evaluate((top) => {
        const limit = Math.max(0, document.documentElement.scrollHeight - innerHeight);
        return Math.abs(scrollY - Math.min(top, limit));
      }, top),
    )
    .toBeLessThanOrEqual(1);
  await waitForLayout(page);
}

async function open(browser: Browser, width: number, theme: Theme, storageState?: string) {
  const context = await browser.newContext({
    viewport: { width, height: width < 768 ? 844 : 800 },
    colorScheme: theme,
    storageState,
  });
  await context.addInitScript((value) => localStorage.setItem("theme", value), theme);
  return context;
}

async function countControls(page: Page) {
  return page.evaluate((names) => {
    const counts: Record<string, number> = {};
    for (const slot of names) {
      counts[slot] = document.querySelectorAll(`[data-slot="${slot}"]`).length;
    }
    counts["native-button"] = document.querySelectorAll("button:not([data-slot])").length;
    counts["native-input"] = document.querySelectorAll("input:not([data-slot])").length;
    counts["native-select"] = document.querySelectorAll("select").length;
    return counts;
  }, slots);
}

/**
 * Saves the extra desktop shots that SWEEP_MENU and SWEEP_SCROLLED ask for.
 *
 * @remarks
 * SWEEP_MENU is the test id of a menu trigger, shown open over the top of the page. SWEEP_SCROLLED saves the window at the top and then over scrolled content.
 */
async function captureDesktopStates(page: Page, name: string, theme: Theme, width: number) {
  const shot = (state: string) =>
    page.screenshot({
      path: fileURLToPath(new URL(`${name}-${state}-${theme}-${width}.jpg`, outDir)),
      type: "jpeg",
      quality: 70,
      animations: "disabled",
    });
  if (menu) {
    const trigger = page.getByTestId(menu).filter({ visible: true }).first();
    await trigger.click();
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    const controls = await trigger.getAttribute("aria-controls");
    if (!controls) throw new Error(`No popup associated with ${menu}`);
    const popup = page.locator(`[id="${controls}"]`);
    await expect(popup).toBeVisible();
    await waitForLayout(page);
    await expect(popup).toBeVisible();
    await shot("menu");
    await page.keyboard.press("Escape");
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await expect(popup).toBeHidden();
    await waitForLayout(page);
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  }
  if (scrolled) {
    await scrollWindow(page, 0);
    await shot("top");
    await scrollWindow(page, 700);
    await shot("scrolled");
    await scrollWindow(page, 0);
  }
}

async function capture(browser: Browser, targets: Target[], storageState?: string) {
  for (const width of widths) {
    for (const theme of themes) {
      const context = await open(browser, width, theme, storageState);
      const page = await context.newPage();
      for (const target of targets) {
        if (only && !only.includes(target.name)) continue;
        await page.goto(target.path);
        await page.addStyleTag({ content: "* { content-visibility: visible !important; }" });
        await settle(page, target);
        await page.screenshot({
          path: fileURLToPath(new URL(`${label}-${target.name}-${theme}-${width}.jpg`, outDir)),
          fullPage: true,
          type: "jpeg",
          quality: 70,
          animations: "disabled",
        });
        if (width >= 768) await captureDesktopStates(page, `${label}-${target.name}`, theme, width);
        if (width === 1280 && theme === "light") {
          inventory[target.name] = await countControls(page);
        }
      }
      await context.close();
    }
  }
}

async function firstLink(page: Page, path: string, pattern: RegExp) {
  await page.goto(path);
  const name = path.startsWith("/reports/") ? "report" : path.slice(1);
  await settle(page, { name, path });
  const hrefs = await page
    .locator("a[href]")
    .evaluateAll((links) => links.map((link) => link.getAttribute("href") ?? ""));
  return hrefs.find((href) => pattern.test(href));
}

test("every web page at each width and theme", async ({ browser }) => {
  const password = process.env.MEDIWISE_DEMO_PASSWORD;
  if (!label) throw new Error("Set SWEEP_LABEL, for example before-medi-191.");
  if (!password) throw new Error("MEDIWISE_DEMO_PASSWORD is not set. Run through with-env.sh.");
  mkdirSync(resultsDir, { recursive: true });

  await capture(browser, signedOut);

  const statePath = fileURLToPath(new URL("sweep-state.json", resultsDir));
  const login = await browser.newContext();
  const page = await login.newPage();
  await page.goto("/login");
  await page.getByTestId("auth-email").fill(email);
  await page.getByTestId("auth-password").fill(password);
  await page.getByTestId("auth-submit").click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 20_000 });

  const report = await firstLink(page, "/reports", /^\/reports\/[0-9a-f-]{36}$/);
  const marker = report && (await firstLink(page, report, /^\/reports\/[^/]+\/markers\/[^/]+$/));
  const trend = await firstLink(page, "/trends", /^\/trends\/[^/]+$/);
  const episode = await firstLink(page, "/profiles", /^\/episodes\/[^/]+$/);
  await login.storageState({ path: statePath });
  await login.close();

  const found: Target[] = [
    ...(report
      ? [
          { name: "report", path: report },
          { name: "export", path: `${report}/export` },
        ]
      : []),
    ...(marker ? [{ name: "marker", path: marker }] : []),
    ...(trend ? [{ name: "trend", path: trend }] : []),
    ...(episode ? [{ name: "episode", path: episode }] : []),
  ];
  await capture(browser, [...signedIn, ...found], statePath);

  writeFileSync(
    new URL(`sweep-inventory-${label}.json`, resultsDir),
    JSON.stringify(
      { skipped: { share: "needs a share token, the sweep never creates one" }, found, inventory },
      null,
      2,
    ),
  );
});
