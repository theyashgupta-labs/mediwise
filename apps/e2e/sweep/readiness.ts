import { expect, type Page } from "@playwright/test";

export async function expectContentLoaded(page: Page) {
  const pending = page.locator('[data-slot="skeleton"]:visible, [role="alert"]:visible');
  await expect(pending).toHaveCount(0);
}

export async function waitForLayout(page: Page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  await expect
    .poll(() =>
      page.evaluate(() =>
        document
          .getAnimations()
          .some(
            (animation) =>
              animation.effect?.getComputedTiming().iterations !== Infinity &&
              (animation.pending || animation.playState === "running"),
          ),
      ),
    )
    .toBe(false);
}

export function checkSelection(requested: string[] | undefined, available: string[]) {
  const unknown = requested?.filter((name) => !available.includes(name)) ?? [];
  if (unknown.length) throw new Error(`Unknown screenshot names ${JSON.stringify(unknown)}`);
}

export async function visit(page: Page, path: string) {
  const response = await page.goto(path);
  expect(response?.ok()).toBe(true);
  expect(response?.request().redirectedFrom()).toBeNull();
  expect(new URL(page.url()).pathname).toBe(path);
}
