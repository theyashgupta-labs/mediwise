import { expect, type Page } from "@playwright/test";

export async function expectContentLoaded(page: Page) {
  const pending = page.locator(
    '[data-slot="skeleton"]:visible, section[role="alert"]:visible:has(> button)',
  );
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
