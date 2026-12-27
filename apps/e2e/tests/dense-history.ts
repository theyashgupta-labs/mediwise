import { type Browser, expect, type Page, test as base } from "@playwright/test";
import { apiEnv, webOrigin } from "../local-env";
import { runCommand } from "../run-command";
import { signUp } from "./report-setup";

export const profileName = "Dense History";

/** Save the selected profile so fresh contexts can skip signup and seeding. */
async function seedHistory(browser: Browser) {
  const page = await browser.newPage({
    baseURL: webOrigin,
    storageState: { cookies: [], origins: [] },
  });
  try {
    const { email } = await signUp(page);
    runCommand("pnpm", ["--filter", "@mediwise/api", "db:seed-history", email], {
      env: { ...process.env, ...apiEnv },
      stdio: ["ignore", "ignore", "pipe"],
    });

    await page.goto("/");
    const switcher = page.getByTestId("profile-menu");
    await switcher.click();
    await page.getByTestId("profile-option").filter({ hasText: profileName }).click();
    await expect(switcher).toContainText(profileName);
    return await page.context().storageState();
  } finally {
    await page.close();
  }
}

type HistoryWorker = { denseHistory: Awaited<ReturnType<typeof seedHistory>> };

export const test = base.extend<{ isolatedPage: Page }, HistoryWorker>({
  isolatedPage: async ({ browser }, provide) => {
    const page = await browser.newPage({
      baseURL: webOrigin,
      locale: "en-GB",
      storageState: await seedHistory(browser),
    });
    try {
      await provide(page);
    } finally {
      await page.close();
    }
  },
  denseHistory: [
    async ({ browser }, provide) => {
      await provide(await seedHistory(browser));
    },
    { scope: "worker" },
  ],
});

/** Keep sign-in opt-in so public pages can be tested in the same spec. */
export function withDenseHistory() {
  test.use({
    storageState: async ({ denseHistory }, provide) => provide(denseHistory),
  });
}
