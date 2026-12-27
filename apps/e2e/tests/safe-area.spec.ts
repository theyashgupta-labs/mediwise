import { expect, type Locator, type Page } from "@playwright/test";
import { apiPort } from "../local-env";
import { test, withDenseHistory } from "./dense-history";

const top = 62;
const phone = { width: 390, height: 844 };

test.use({ viewport: phone });

async function setTopInset(page: Page) {
  const session = await page.context().newCDPSession(page);
  await session.send("Emulation.setSafeAreaInsetsOverride", { insets: { top } });
}

async function expectSafe(control: Locator, minimum = top) {
  await expect(control).toBeVisible();
  await expect.poll(async () => (await control.boundingBox())?.y).toBeGreaterThanOrEqual(minimum);
}

test("public pages keep their first link below the status bar", async ({ page }) => {
  await setTopInset(page);
  const logo = page.getByRole("link", { name: "MediWise", exact: true });
  for (const [path, name] of Object.entries({
    "/login": "Sign in",
    "/signup": "Create an account",
    "/forgot-password": "Reset your password",
    "/reset-password": "This link does not work",
    "/privacy": "Privacy policy",
    "/terms": "Terms of use",
    "/refunds": "Refund policy",
    "/contact": "Contact",
    "/delete-account": "Delete your MediWise account",
  })) {
    const response = await page.goto(path);
    expect(response?.ok()).toBe(true);
    expect(response?.request().redirectedFrom()).toBeNull();
    await expect(page.getByRole("heading", { name, exact: true, level: 1 })).toBeVisible();
    await expect(logo).toHaveAttribute("href", "/");
    await expectSafe(logo);
    expect(new URL(page.url()).pathname).toBe(path);
    if (["/login", "/signup", "/forgot-password", "/reset-password"].includes(path)) {
      const frame = page.getByTestId("auth-frame").filter({ has: logo });
      await expect(frame).toHaveCSS("padding-top", "110px");
    }
    if (path === "/privacy") {
      const frame = page.getByTestId("policy-frame").filter({ has: logo });
      const box = await logo.boundingBox();
      if (!box) throw new Error("Missing logo bounds");
      const covered = await frame.evaluate((cover, { x, y, width }) => {
        window.scrollBy(0, y - 10);
        return (
          window.scrollY > 0 &&
          [1, 30, 61].every((at) => document.elementFromPoint(x + width / 2, at) === cover)
        );
      }, box);
      expect(covered).toBe(true);
    }
  }
  await page.goto("/login");
  await expect(page.getByTestId("auth-email")).toBeVisible();
  await page.context().setOffline(true);
  await expectSafe(page.getByTestId("shell-offline"));
  await page.context().setOffline(false);
  await page.goto("/unknown-safe-area-page");
  const notFound = page.getByRole("heading", {
    level: 1,
    name: "We could not find this page",
    exact: true,
  });
  await expect(notFound).toBeVisible();
  const wrapper = page.getByTestId("route-message").filter({ has: notFound });
  await expect(wrapper).toHaveCSS("padding-top", "86px");
});

test.describe("signed in", () => {
  withDenseHistory();

  test("without an inset the headers and profile sheet keep their original sizes", async ({
    page,
  }) => {
    await page.goto("/profiles");
    await expect(page.locator("header").filter({ has: page.getByTestId("user-menu") })).toHaveCSS(
      "height",
      "48px",
    );
    await page.setViewportSize({ ...phone, width: 820 });
    await expect(page.getByTestId("app-top-bar")).toHaveCSS("height", "64px");
    await page.getByTestId("profile-add").click();
    const sheet = page.getByRole("dialog");
    await expect.poll(() => sheet.boundingBox()).toMatchObject({ y: 0, height: phone.height });
  });

  for (const width of [390, 820]) {
    test(`the ${width}px header stays usable after scrolling`, async ({ page }) => {
      await page.setViewportSize({ ...phone, width });
      await setTopInset(page);
      await page.goto("/profiles");
      const menu = page.getByTestId(width === 390 ? "user-menu" : "profile-menu");
      const header = page.locator("header").filter({ has: menu });
      await expectSafe(menu);
      await expectSafe(header.getByRole("link").first());
      await expect(header).toHaveCSS("height", `${top + (width === 390 ? 48 : 64)}px`);
      if (width === 820) await expect(header).toHaveAttribute("data-at-top", "true");
      await page.evaluate(() => window.scrollTo(0, 200));
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(100);
      if (width === 820) await expect(header).not.toHaveAttribute("data-at-top");
      await expectSafe(menu);
      await menu.click();
      await expectSafe(page.getByTestId("sign-out"));
      await page.keyboard.press("Escape");
      await page.locator('a[href="#content"]').focus();
      await expectSafe(page.locator('a[href="#content"]'));
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.getByTestId("profile-add").click();
      await expectSafe(page.locator('[data-slot="sheet-title"]'));
      await expectSafe(page.getByRole("button", { name: "Close", exact: true }));
    });
  }

  test("comparison, report anchors, export and shared reports clear the status bar", async ({
    page,
  }) => {
    await setTopInset(page);
    await page.goto("/compare");
    await page.getByTestId("report-a").click();
    await page.getByTestId("report-a-option").last().click();
    await page.getByTestId("report-b").click();
    await page.getByTestId("report-b-option").first().click();
    await page.getByTestId("compare-show").click();
    const heading = page.getByRole("columnheader", { name: "Marker", exact: true });
    const table = page.getByRole("table").filter({ has: heading });
    await table.evaluate((node) => window.scrollBy(0, node.getBoundingClientRect().top + 100));
    await expectSafe(heading, top + 48);
    await expect.poll(async () => (await heading.boundingBox())?.y).toBe(top + 48);

    const listed = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        response.request().method() === "GET" &&
        url.port === String(apiPort) &&
        url.pathname === "/reports"
      );
    });
    await page.goto("/reports");
    const { items } = (await (await listed).json()) as {
      items: { id: string; markerCount: number }[];
    };
    const panel = items.find((item) => item.markerCount >= 80);
    if (!panel) throw new Error("Missing full panel");
    await page.goto(`/reports/${panel.id}`);
    const section = page.locator("#report-sections");
    await section.evaluate((node) => node.scrollIntoView());
    await expectSafe(section, top + 48);
    await page.goto(`/reports/${panel.id}/export`);
    await expectSafe(page.getByTestId("report-share"));
    await page.getByTestId("report-share").click();
    const url = await page.getByTestId("share-link").inputValue();
    await page.goto(url);
    await expectSafe(page.getByTestId("export-download-pdf"));
    await page.emulateMedia({ media: "print" });
    await expect(page.getByRole("main")).toHaveCSS("padding-top", "0px");

    await page.emulateMedia({ media: "screen" });
    await page.setViewportSize({ width: 1280, height: 600 });
    await page.goto("/profiles");
    await page.getByTestId("ask-launcher").click();
    await expectSafe(page.getByTestId("ask-panel"));
    await expect(page.getByTestId("ask-panel")).toHaveCSS("height", "506px");
    await page.goto("/ask");
    const card = page
      .getByRole("main")
      .getByRole("complementary", { name: "Cited value" })
      .getByTestId("ask-fact-card");
    await expectSafe(card, top + 96);
    await expect(card).toHaveCSS("position", "sticky");
    await expect(card).toHaveCSS("top", `${top + 96}px`);
  });

  for (const bottom of [0, 34]) {
    test(`a toast keeps its mobile gap above a ${bottom}px bottom inset`, async ({ page }) => {
      const session = await page.context().newCDPSession(page);
      await session.send("Emulation.setSafeAreaInsetsOverride", { insets: { bottom } });
      await page.goto("/dev/kitchen-sink");
      await page.getByRole("button", { name: "Toast", exact: true }).first().click();
      const toast = page.locator('[data-sonner-toast][data-mounted="true"]');
      await expect(toast).toBeVisible();
      const gap = await toast.evaluate(async (node) => {
        await Promise.all(node.getAnimations().map((animation) => animation.finished));
        return window.innerHeight - node.getBoundingClientRect().bottom;
      });
      if (bottom === 0) expect(gap).toBe(16);
      else expect(gap).toBeGreaterThanOrEqual(bottom + 16);
    });
  }

  test("the long report picker stays below the status bar", async ({ page }) => {
    const bottom = 34;
    const session = await page.context().newCDPSession(page);
    await session.send("Emulation.setSafeAreaInsetsOverride", { insets: { top, bottom } });
    await page.goto("/compare");
    const trigger = page.getByTestId("report-a");
    await trigger.click();
    const options = page.getByTestId("report-a-option");
    await expect.poll(() => options.count()).toBeGreaterThanOrEqual(12);
    const last = options.last();
    const label = await last.innerText();
    await last.click();
    await expect(trigger).toHaveText(label);
    await trigger.click();
    const list = page.getByRole("listbox");
    await expect(list).toBeVisible();
    await expect(last).toHaveAttribute("data-state", "checked");
    await expect(last).toBeVisible();
    await expect(last).toBeInViewport({ ratio: 1 });
    const bounds = await list.evaluate((node) => {
      const { top, bottom, left, right } = node.getBoundingClientRect();
      return { top, bottom, left, right };
    });
    expect.soft(bounds.top).toBeGreaterThanOrEqual(top);
    expect(bounds.bottom).toBeLessThanOrEqual(phone.height - bottom);
    const selected = await last.evaluate((node) => {
      const { top, bottom, left, right } = node.getBoundingClientRect();
      return { top, bottom, left, right };
    });
    expect(selected.top).toBeGreaterThanOrEqual(bounds.top);
    expect(selected.bottom).toBeLessThanOrEqual(bounds.bottom);
    expect(selected.left).toBeGreaterThanOrEqual(bounds.left);
    expect(selected.right).toBeLessThanOrEqual(bounds.right);
  });
});
