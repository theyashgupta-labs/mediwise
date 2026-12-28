import { expect, type Page, test } from "@playwright/test";
import { prepareChat, signUp } from "./report-setup";

function blurredElements(page: Page) {
  return page.evaluate(() =>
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
}

async function openScrolledPage(page: Page, path: string) {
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
  return header;
}

for (const path of ["/settings", "/ask"]) {
  test(`only the phone header and tab bar blur the page on ${path}`, async ({ page }) => {
    await signUp(page);
    await openScrolledPage(page, path);
    const blurred = await blurredElements(page);
    expect(blurred, `Blurred elements on ${path}: ${JSON.stringify(blurred)}`).toEqual([
      "phone header",
      "mobile-tab-bar",
    ]);
  });
}

for (const overlay of ["dialog", "sheet"]) {
  const title = overlay === "dialog" ? "clear-chat dialog" : "fact card sheet";
  test(`the Ask panel turns solid while the ${title} is open`, async ({ page }) => {
    const questionText = overlay === "sheet" ? "What was my TSH?" : "Which reports do I have?";
    const reportId = await prepareChat(page, [questionText]);
    if (overlay === "sheet") {
      await page.route("**/profiles/*/questions", async (route) => {
        const response = await route.fetch();
        const [question] = await response.json();
        const cite = { kind: "value", reportId, target: "tsh", label: "TSH" };
        const sentences = [{ text: "Here is the result.", cites: [cite] }];
        await route.fulfill({ response, json: [{ ...question, sentences }] });
      });
    }

    const header = await openScrolledPage(page, "/settings");
    await page.getByTestId("ask-launcher").click();
    const panel = page.getByTestId("ask-panel");
    await expect(panel.getByTestId("assistant-item")).toBeVisible();
    await expect(panel).toHaveCSS("backdrop-filter", /blur\(/);
    await expect(page.getByTestId("mobile-tab-bar")).not.toBeInViewport();

    if (overlay === "dialog") {
      await panel.getByTestId("assistant-menu").click();
      await page.getByTestId("assistant-clear").click();
    } else {
      await panel.getByTestId("assistant-chip").click();
    }
    const scrim = page.locator(`[data-slot="${overlay}-overlay"]`);
    await expect(page.locator(`[data-slot="${overlay}-content"]`)).toBeInViewport();
    await expect(scrim).toHaveCSS("opacity", "1");
    await expect(scrim).toHaveCSS("backdrop-filter", /blur\(/);
    await expect(header).toHaveCSS("backdrop-filter", /blur\(/);
    const blurred = await blurredElements(page);
    expect(blurred.length, JSON.stringify(blurred)).toBeLessThanOrEqual(2);
    await expect(panel).toHaveCSS("backdrop-filter", "none");

    await page.keyboard.press("Escape");
    await expect(scrim).toBeHidden();
    await expect(panel).toHaveCSS("backdrop-filter", /blur\(/);
  });
}
