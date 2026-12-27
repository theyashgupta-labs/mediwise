import { expect, test } from "@playwright/test";

test.use({ viewport: { width: 390, height: 844 }, storageState: { cookies: [], origins: [] } });

for (const [lang, title, signIn] of [
  ["en", "Delete your MediWise account", "Sign in to the MediWise app."],
  ["hi", "अपना MediWise खाता हटाएँ", "MediWise ऐप में साइन इन करें।"],
] as const) {
  test(`signed-out visitors can request deletion in ${lang}`, async ({ page }) => {
    await page.goto(`/privacy?lang=${lang}`);
    await page.getByRole("link", { name: title }).click();
    await expect(page).toHaveURL(/\/delete-account$/);
    await expect(page.getByRole("heading", { name: title })).toBeVisible();
    const steps = page
      .getByRole("main")
      .getByRole("list")
      .filter({ has: page.getByText(signIn, { exact: true }) })
      .getByRole("listitem");
    await expect(steps).toHaveText([signIn, /.+/, /.+/, /.+/, /.+/, /.+/]);
    const email = page.locator('main a[href^="mailto:"]');
    await expect(email).toBeVisible();
    await expect(email).toHaveText("yashguptaab66@gmail.com");
    await expect(email).toHaveAttribute("href", "mailto:yashguptaab66@gmail.com");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
  });
}
