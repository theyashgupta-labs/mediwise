import { expect, test } from "@playwright/test";
import { signUp } from "./report-setup";

for (const path of ["/settings", "/ask"]) {
  test(`only the phone header and tab bar blur the page on ${path}`, async ({ page }) => {
    await signUp(page);
    await page.setViewportSize({ width: 390, height: 700 });
    await page.goto(path);
    const content =
      path === "/ask"
        ? page.getByTestId("assistant-chat")
        : page.getByRole("button", { name: /^Date of birth\b/ });
    await expect(content).toBeVisible();

    const header = page.locator("header").filter({ has: page.getByTestId("user-menu") });
    const bar = page.getByTestId("mobile-tab-bar");
    const control = page.getByTestId(path === "/ask" ? "assistant-input" : "ask-launcher");
    await expect(control).toBeVisible();
    await page.evaluate(() => window.scrollTo(0, 32));
    await expect(header).toHaveCSS("backdrop-filter", /blur\(/);
    await page.evaluate(() => window.scrollTo(0, 160));
    await expect(bar).not.toBeInViewport();
    await page.evaluate(() => window.scrollTo(0, 48));
    await expect(bar).not.toHaveAttribute("data-hidden");
    await expect(bar).toBeInViewport({ ratio: 1 });
    await expect(header).toBeInViewport();
    await expect(header).toHaveCSS("backdrop-filter", /blur\(/);
    await expect(control).toBeInViewport();

    const blurred = await page.evaluate(() =>
      Array.from(document.querySelectorAll("*"))
        .filter((element) => {
          if (getComputedStyle(element).backdropFilter === "none") return false;
          if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
            return false;
          }
          const rect = element.getBoundingClientRect();
          return (
            rect.width > 0 &&
            rect.height > 0 &&
            rect.bottom > 0 &&
            rect.right > 0 &&
            rect.top < innerHeight &&
            rect.left < innerWidth
          );
        })
        .map((element) => {
          if (element.matches('header:has([data-testid="user-menu"])')) return "phone header";
          if (element.querySelector('[data-testid="assistant-input"]')) return "Ask composer";
          return element.getAttribute("data-testid") ?? element.outerHTML.split(">")[0];
        }),
    );
    expect(blurred, `Blurred elements on ${path}: ${JSON.stringify(blurred)}`).toEqual([
      "phone header",
      "mobile-tab-bar",
    ]);
  });
}
