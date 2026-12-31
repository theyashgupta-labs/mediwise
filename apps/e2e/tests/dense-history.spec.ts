import { expect, type Locator, type Page } from "@playwright/test";
import { apiPort } from "../local-env";
import { profileName, test, withDenseHistory } from "./dense-history";

const dayMs = 86_400_000;

withDenseHistory();

function apiRead(page: Page, path: string) {
  return page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      response.request().method() === "GET" && url.port === String(apiPort) && url.pathname === path
    );
  });
}

async function linkPaths(rows: Locator) {
  const paths = await rows.evaluateAll((links) => links.map((link) => link.getAttribute("href")));
  return paths.toSorted();
}

/** Fails when two of the text boxes in a chart overlap: value labels, date ticks and value ticks. */
async function expectNoOverlap(texts: Locator) {
  const boxes = (await texts.evaluateAll((nodes) =>
    nodes
      .filter((node) => node.textContent?.trim())
      .map((node) => {
        const { x, y, width, height } = node.getBoundingClientRect();
        return { x, y, width, height };
      }),
  )) as { x: number; y: number; width: number; height: number }[];
  for (const [i, a] of boxes.entries()) {
    for (const b of boxes.slice(i + 1)) {
      const apart =
        a.x + a.width <= b.x ||
        b.x + b.width <= a.x ||
        a.y + a.height <= b.y ||
        b.y + b.height <= a.y;
      expect(apart, `labels at x=${a.x} and x=${b.x} overlap`).toBe(true);
    }
  }
}

/** Formats the day `days` before today as Home prints it, for example "6 Oct". */
function daysBefore(days: number) {
  return new Date(Date.now() - days * dayMs).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
  });
}

test("Home compares the full panel with the previous full panel, lists the narrow reports since it and shows no stale line", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.getByTestId("latest-score-change")).toContainText(daysBefore(70));
  const newSince = page.getByTestId("new-since-row");
  await expect(newSince).toHaveCount(3);
  const dates = [0, 7, 14].map((days) => new RegExp(`^${daysBefore(days)}`));
  await expect(newSince).toHaveText(dates);
  await expect(page.getByTestId("retest-row-hba1c")).toHaveCount(0);
  const row = page.getByTestId("family-row").filter({ hasText: profileName });
  await expect(row).toBeVisible();
  await expect(row.getByTestId("family-stale")).toHaveCount(0);
});

test("Home lists what needs attention across every report, and the risk chip keeps B12 and drops watch rows", async ({
  page,
}) => {
  await page.goto("/");
  const rows = page.getByTestId("attention-row");
  await showAll(page, "Needs attention");
  await expect(rows.filter({ hasText: "Vitamin B12" })).toHaveCount(1);
  await expect(rows.filter({ hasText: /^HbA1c/ })).toHaveCount(0);
  const all = await rows.count();
  const badge = page.getByText("Risk", { exact: true });
  const expected = await linkPaths(rows.filter({ has: badge }));
  const risk = page.getByTestId("attention-filter-risk");
  await risk.click();
  await expect(risk).toHaveAttribute("aria-pressed", "true");
  await expect(rows.filter({ hasText: "Vitamin B12" })).toHaveCount(1);
  expect(await rows.count()).toBeLessThan(all);
  expect(await linkPaths(rows)).toEqual(expected);
  await expect(rows.filter({ hasNot: badge })).toHaveCount(0);
  await page.getByTestId("attention-filter-all").click();
  await expect(rows).toHaveCount(all);
});

test("Home leads with what needs attention, puts the advice in one Next steps card and ends each panel with one disclaimer line", async ({
  page,
}) => {
  const loaded = apiRead(page, "/dashboard");
  await page.goto("/");
  const {
    suggestions,
    patterns: trends,
    retests,
  } = (await (await loaded).json()) as {
    suggestions: { kind: string; markers: unknown[]; dueOn?: string }[];
    patterns: unknown[];
    retests: { measuredOn: string }[];
  };
  await expect(page.getByTestId("attention-row").first()).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Next steps" }).getByRole("tab").first(),
  ).toBeVisible();
  const titles = ["Needs attention", "Next steps", "Your family", "More"];
  for (const name of titles) {
    await expect(page.getByRole("heading", { level: 2, name, exact: true })).toBeVisible();
  }
  const headings = await page.getByRole("heading", { level: 2 }).allTextContents();
  const order = titles.map((title) => headings.indexOf(title));
  expect(
    order.every((index) => index >= 0),
    headings.join(" | "),
  ).toBe(true);
  expect(order).toEqual(order.toSorted((a, b) => a - b));

  const steps = page.getByRole("region", { name: "Next steps" });
  const kinds = suggestions.map(({ kind }) => kind);
  const today = new Date();
  const cutoff = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate()) - 30 * dayMs;
  const due =
    suggestions.some(({ kind, markers, dueOn }) => kind === "retest" && markers.length && dueOn) ||
    retests.some(({ measuredOn }) => Date.parse(measuredOn) < cutoff);
  const labels = [
    (kinds.includes("doctor_now") || kinds.includes("doctor_soon")) && "See a doctor",
    trends.length > 0 && "Patterns across reports",
    kinds.includes("habit") && "Habits",
    kinds.includes("supplement_ask") && "Questions for your doctor",
    due && "Due for retest",
  ].filter(Boolean);
  await expect(steps.getByRole("tab")).toHaveCount(labels.length);
  for (const label of labels) {
    await expect(steps.getByRole("tab", { name: new RegExp(`^${label}\\s*\\d+$`) })).toBeVisible();
  }
  await steps.getByRole("tab", { name: /^Patterns across reports/ }).click();
  const patterns = steps.getByRole("tabpanel");
  await expect(
    patterns.getByTestId("pattern-row").filter({ hasText: "B12 deficiency" }),
  ).toHaveCount(1);
  await expect(
    patterns.getByTestId("pattern-row").filter({ hasText: "Prediabetes" }),
  ).toContainText("Cleared");

  for (const tab of await steps.getByRole("tab").all()) {
    await tab.click();
    const name = (await tab.textContent()) ?? "";
    const note = /^Due for retest/.test(name)
      ? "Ask your doctor before you book a retest."
      : "MediWise is for information. Ask your doctor before you act on this.";
    const panel = steps.getByRole("tabpanel");
    await expect(panel.getByTestId("next-steps-note"), name).toHaveCount(1);
    await expect(panel.getByTestId("next-steps-note"), name).toHaveText(note);
  }
});

test("Home at 1280 px puts Your family, Recent reports and More in one row", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  const family = page.getByRole("region", { name: "Your family", exact: true });
  const recent = page.getByRole("region", { name: "Recent reports", exact: true });
  const more = page.getByRole("region", { name: "More", exact: true });
  await expect(page.getByTestId("episode-proposal")).toBeVisible();
  for (const region of [family, recent, more]) {
    await expect(region).toBeVisible();
  }

  const row = family.or(recent).or(more);
  const tops = await row.evaluateAll((regions) =>
    regions.map((region) => region.getBoundingClientRect().top),
  );
  expect(tops).toHaveLength(3);
  expect(new Set(tops).size, tops.join(", ")).toBe(1);
});

/** Sets the root text to 200 percent and returns the page width and the first elements past the right edge. */
async function widthAt200Percent(page: Page) {
  const wide = await page.evaluate(() => {
    document.documentElement.style.fontSize = "32px";
    const result = {
      scroll: document.documentElement.scrollWidth,
      view: window.innerWidth,
      past: [...document.querySelectorAll("main *")]
        .filter((node) => node.getBoundingClientRect().right > window.innerWidth + 1)
        .map((node) => `${node.tagName} "${node.textContent?.trim().slice(0, 40)}"`)
        .slice(0, 5),
    };
    document.documentElement.style.fontSize = "";
    return result;
  });
  expect(
    wide.scroll,
    `page is ${wide.scroll} px wide: ${wide.past.join(" | ")}`,
  ).toBeLessThanOrEqual(wide.view);
}

async function fullPanelId(page: Page) {
  await page.goto("/");
  const latest = page.getByTestId("latest-report-link");
  await expect(latest).toHaveAttribute("href", /^\/reports\/[0-9a-f-]{36}$/);
  return (await latest.getAttribute("href"))!.slice("/reports/".length);
}

test("Home at 390 px with 200 percent text has no sideways scroll", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await expect(page.getByRole("region", { name: "Needs attention" })).toBeVisible();
  await widthAt200Percent(page);
});

for (const width of [1280, 390]) {
  test(`the report header and the Trends toolbar at ${width} px with 200 percent text wrap with no sideways scroll`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    const reportId = await fullPanelId(page);
    await page.goto(`/reports/${reportId}`);
    await expect(page.getByTestId("report-done")).toBeVisible();
    await widthAt200Percent(page);

    await page.goto("/trends");
    await expect(page.getByTestId("trend-row").first()).toBeAttached();
    await widthAt200Percent(page);
  });
}

async function loadTrends(page: Page) {
  const listed = apiRead(page, "/trends");
  await page.goto("/trends");
  const { markers } = (await (await listed).json()) as {
    markers: { markerKey: string; direction: string; latestStatus: string }[];
  };
  expect(markers.length).toBeGreaterThan(10);
  return markers;
}

test("at 390 px every Trends filter combination shows its rows or the empty state, never neither", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const rows = page.getByTestId("trend-row");
  const empty = page.getByTestId("trend-clear-filters");
  const markers = await loadTrends(page);
  await expect(rows.first()).toBeVisible();
  for (const direction of ["worsening", "improving", "stable"]) {
    for (const status of ["risk", "watch", "optimal"]) {
      await page.goto(`/trends?direction=${direction}&status=${status}`);
      await expect(rows.or(empty).first()).toBeAttached();
      const expected = markers
        .filter((item) => item.direction === direction && item.latestStatus === status)
        .map((item) => `/trends/${item.markerKey}`);
      if (expected.length === 0) {
        await expect(empty).toBeVisible();
      } else {
        await expect(rows.first()).toBeVisible();
        if (expected.length > 10) await showAll(page, "All markers");
        await expect(rows).toHaveCount(expected.length);
        expect(await linkPaths(rows)).toEqual(expected.toSorted());
      }
      const shown = { rows: await rows.count(), empty: await empty.count() };
      expect(shown.rows > 0 !== shown.empty > 0, `${direction} and ${status}`).toBe(true);
    }
  }
  await page.goto("/trends?direction=improving&status=risk");
  await expect(rows.first()).toBeAttached();
  expect(await rows.count()).toBeGreaterThan(0);
});

test("the marker crumb at 390 px keeps the whole marker name and truncates the report title first", async ({
  isolatedPage: page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const reportId = await fullPanelId(page);
  const loaded = apiRead(page, `/reports/${reportId}`);
  await page.goto(`/reports/${reportId}`);
  const { header } = (await (await loaded).json()) as {
    header: { collectedAt: string; markerCount: number };
  };
  const date = new Date(header.collectedAt).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
  const generated = `${date.replace("Sept", "Sep")} · blood panel (${header.markerCount} markers)`;
  const heading = page.getByRole("heading", { level: 1 });
  const longTitle = "Fasting lipid thyroid vitamin and urine albumin panel";
  const titleInput = page.getByLabel("Report title");

  /**
   * Opens Rename and waits for the title input to receive focus.
   *
   * @remarks
   * The menu moves focus as it closes, which can interrupt a fill.
   */
  async function openRename() {
    await page.getByTestId("overflow-menu").click();
    await page.getByRole("menuitem", { name: "Rename" }).click();
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(titleInput).toBeFocused();
  }

  await openRename();
  await titleInput.fill(longTitle);
  await page.getByRole("button", { name: "Save title" }).click();
  await expect(heading).toHaveText(longTitle);

  for (const [markerKey, name] of [
    ["urine_specific_gravity", "Urine specific gravity"],
    ["urine_epithelial_cells", "Urine epithelial cells"],
    ["vitamin_b12", "B12"],
  ] as const) {
    await page.goto(`/reports/${reportId}/markers/${markerKey}`);
    const crumbs = page.getByRole("navigation", { name: "Breadcrumb" }).filter({ visible: true });
    const current = crumbs.getByTitle(name, { exact: true });
    await expect(current).toHaveAttribute("aria-current", "page");
    await expect(crumbs.getByRole("link", { name: /^Fasting lipid/ })).toBeVisible();
    await expect(current).toBeVisible();
    await expect(current).toHaveText(name);
    const cut = await current.evaluate((node) => node.scrollWidth > node.clientWidth);
    expect(cut, `${markerKey} crumb is cut`).toBe(false);
  }

  await page.goto(`/reports/${reportId}`);
  await expect(heading).toHaveText(longTitle);
  await openRename();
  await page.getByRole("button", { name: "Use the title MediWise made" }).click();
  await expect(titleInput).toHaveCount(0);
  await expect(heading).not.toHaveText(longTitle);
  await expect(heading).toHaveText(generated);
  await page.reload();
  await expect(heading).toHaveText(generated);
});

/**
 * Waits for a list's Show all button, clicks it and waits until it disappears.
 *
 * @remarks
 * A one-shot visibility check can return false while a menu is still closing.
 */
async function showAll(page: Page, region: string) {
  const more = page
    .getByRole("region", { name: region })
    .getByRole("button", { name: /^Show all/ });
  await expect(more).toBeVisible();
  await more.click();
  await expect(more).toHaveCount(0);
}

/** Opens the Sort and filter sheet of Trends, runs the steps and closes the sheet. */
async function inFilterSheet(page: Page, steps: () => Promise<void>) {
  await page.getByTestId("trend-filters").click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await steps();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
}

test("Trends keeps an eye on B12, filters by direction and status through the URL and shows the suggestion with the doctor line on the trend page", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const markers = await loadTrends(page);
  const expected = markers
    .filter((item) => item.direction === "worsening" && item.latestStatus === "watch")
    .map((item) => `/trends/${item.markerKey}`);
  await showAll(page, "Needs attention");
  const b12 = page.getByTestId("watch-row").filter({ hasText: "Vitamin B12" });
  await expect(b12).toHaveCount(1);
  await expect(page.getByTestId("trend-suggestion")).toHaveCount(0);
  const rows = page.getByTestId("trend-row");
  await showAll(page, "All markers");
  const all = await rows.count();

  await b12.click();
  await expect(page).toHaveURL(/\/trends\/vitamin_b12/);
  await expect(page.getByTestId("trend-detail-suggestion")).toHaveText(
    /Ask your doctor before you act on this\.$/,
  );

  await page.goto("/trends");
  await inFilterSheet(page, async () => {
    await page.getByTestId("trend-direction-worsening").click();
    await expect(page).toHaveURL(/direction=worsening/);
    await page.getByTestId("trend-status-watch").click();
    await expect(page).toHaveURL(/status=watch/);
  });
  await page.reload();
  await inFilterSheet(page, async () => {
    await expect(page.getByTestId("trend-direction-worsening")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(page.getByTestId("trend-status-watch")).toHaveAttribute("aria-pressed", "true");
  });
  if (expected.length === 0) {
    await expect(page.getByTestId("trend-clear-filters")).toBeVisible();
  } else {
    await expect(rows.first()).toBeVisible();
    if (expected.length > 10) await showAll(page, "All markers");
  }
  await expect(rows).toHaveCount(expected.length);
  expect(await linkPaths(rows)).toEqual(expected.toSorted());
  expect(await rows.count()).toBeLessThan(all);

  await page.goto("/trends?category=none&direction=stable");
  await expect(page.getByTestId("trend-clear-filters")).toBeVisible();
  await expect(rows).toHaveCount(0);
  await page.getByTestId("trend-clear-filters").click();
  await showAll(page, "All markers");
  await expect(rows).toHaveCount(all);
  await expect(page).not.toHaveURL(/direction=/);
});

test("the Sort and filter sheet has no overlay blur at 1440 px and keeps it on a phone", async ({
  page,
}) => {
  const overlay = page.locator('[data-slot="sheet-overlay"]');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/trends");
  await inFilterSheet(page, async () => {
    await expect(overlay).toHaveCSS("backdrop-filter", "none");
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await inFilterSheet(page, async () => {
    await expect(overlay).not.toHaveCSS("backdrop-filter", "none");
  });
});

test("a trend page shows the suggestion with the doctor line", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/trends/glucose_fasting");
  await expect(page.getByTestId("trend-detail-suggestion")).toContainText(
    "Ask your doctor before you act on this.",
  );
});

test("a report opened low on Home starts at the top, and back restores the Home scroll offset", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  const link = page.getByTestId("recent-report-link").last();
  await link.scrollIntoViewIfNeeded();
  const offset = await page.evaluate(() => window.scrollY);
  expect(offset).toBeGreaterThan(500);

  type Frame = { y: number; home: boolean; report: boolean };
  await page.evaluate(() => {
    const frames: Frame[] = [];
    Object.assign(window, { reportFrames: frames });
    let sawReport = false;
    const sample = () => {
      const report = document.querySelector('[data-testid="report-done"]');
      const visible = Boolean(report?.getClientRects().length);
      sawReport ||= visible;
      frames.push({
        report: visible,
        y: window.scrollY,
        home: document.querySelector('[data-testid="recent-report-link"]') !== null,
      });
      if (frames.length < 90 || !sawReport) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  await link.click();
  await expect(page).toHaveURL(/\/reports\/[0-9a-f-]{36}$/);
  await expect(page.getByTestId("report-done")).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  const sampled = () =>
    page.evaluate(() => (window as unknown as { reportFrames: Frame[] }).reportFrames);
  await expect.poll(async () => (await sampled()).some((f) => f.report && !f.home)).toBe(true);
  const frames = await sampled();
  expect(frames.filter(({ home }) => !home).map(({ y }) => y)).toEqual(
    frames.filter(({ home }) => !home).map(() => 0),
  );
  await page.goBack();

  await expect(page).toHaveURL(/\/$/);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(offset);
});

for (const width of [390, 1440]) {
  test(`the glucose trend at ${width} px shows one point per day without overlapping labels`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/trends/glucose_fasting");
    await expect(page.getByTestId("value-chart")).toBeVisible();
    await expect(page.locator('[data-testid^="trend-point-"]')).toHaveCount(12);
    const chart = page.getByTestId("value-chart");
    const dots = chart.getByTestId("chart-point");
    await expect(dots).toHaveCount(11);
    await expect(dots.filter({ visible: true })).toHaveCount(11);
    const xs = await dots.evaluateAll((nodes) =>
      nodes.map((node) => {
        const box = node.getBoundingClientRect();
        return Math.round(box.x + box.width / 2);
      }),
    );
    expect(new Set(xs).size).toBe(11);
    const dates = chart.getByText(/^\d{1,2}\s+[A-Z][a-z]{2,3}(?:\s+\d{2})?$/);
    const texts = chart.getByText(/\S/).filter({ visible: true });
    await expect.poll(() => dates.count()).toBeGreaterThan(1);
    await expect.poll(() => texts.count()).toBeGreaterThan(8);
    await expectNoOverlap(texts);
  });
}

for (const width of [360, 390]) {
  test(`the phone tab bar at ${width} px is centred with Upload in the middle, shows each label on one line and stays clear of the Ask launcher`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/");
    const bar = page.getByTestId("mobile-tab-bar");
    const launcher = page.getByTestId("ask-launcher");
    await expect(bar).toBeVisible();
    await expect(launcher).toBeVisible();

    const box = await bar.boundingBox();
    expect(box).not.toBeNull();
    if (!box) return;
    expect(Math.abs(box.x - (width - box.x - box.width))).toBeLessThanOrEqual(1);

    const tabs = bar.getByRole("link");
    await expect(tabs).toHaveCount(5);
    const names = ["Home", "Reports", "Upload", "Trends", "Profiles"];
    await expect(tabs).toHaveText(names);
    const tabLink = (name: string) =>
      page.getByRole("link", { name: name === "Upload" ? "Upload a report" : name, exact: true });
    const middle = bar.locator(tabLink("Upload"));
    await expect(middle).toHaveAttribute("href", "/reports/upload");
    await expect(middle).toHaveAccessibleName("Upload a report");
    await expect(middle).toBeVisible();
    const slot = async (name: string) => {
      const item = bar.getByRole("listitem").filter({ has: tabLink(name) });
      return item.evaluate((node) => {
        const { left, right } = node.getBoundingClientRect();
        return { left, right };
      });
    };
    const home = await slot("Home");
    const upload = await slot("Upload");
    const profiles = await slot("Profiles");
    expect(home.right).toBeLessThanOrEqual(upload.left);
    expect(upload.right).toBeLessThanOrEqual(profiles.left);
    const left = upload.left - home.left;
    const right = profiles.right - upload.right;
    expect(Math.abs(left - right), `left ${left} px, right ${right} px`).toBeLessThanOrEqual(2);
    for (const name of names) {
      const link = bar.locator(tabLink(name));
      const outer = await link.boundingBox();
      if (!outer) throw new Error(`Missing tab bounds for ${name}`);
      const text = link.getByText(name, { exact: true });
      const label = await text.evaluate((node, box) => {
        const inner = node.getBoundingClientRect();
        return {
          lines: Math.round(inner.height / parseFloat(getComputedStyle(node).lineHeight)),
          inside: inner.left >= box.x && inner.right <= box.x + box.width,
          clipped: node.scrollWidth > node.clientWidth,
        };
      }, outer);
      expect(label, name).toMatchObject({ lines: 1, inside: true, clipped: false });
    }

    const corner = await launcher.boundingBox();
    if (!corner) throw new Error("Missing Ask launcher bounds");
    const links = await tabs.all();
    expect(links).toHaveLength(5);
    for (const tab of links) {
      const tabBox = await tab.boundingBox();
      if (!tabBox) throw new Error(`Missing tab bounds for ${await tab.getAttribute("href")}`);
      expect(tabBox.width).toBeGreaterThan(0);
      expect(tabBox.height).toBeGreaterThan(0);
      const apart =
        corner.x + corner.width <= tabBox.x ||
        tabBox.x + tabBox.width <= corner.x ||
        corner.y + corner.height <= tabBox.y ||
        tabBox.y + tabBox.height <= corner.y;
      expect(apart, (await tab.getAttribute("href")) ?? "").toBe(true);
    }
  });
}

/** Lists the links and buttons that elementsFromPoint finds under the Ask launcher, on a 3 by 3 grid inside it. */
function controlsUnderLauncher(page: Page) {
  return page.getByTestId("ask-launcher").evaluate((launcher) => {
    const { left, top, width, height } = launcher.getBoundingClientRect();
    const found = new Set<string>();
    for (const x of [0.1, 0.5, 0.9]) {
      for (const y of [0.1, 0.5, 0.9]) {
        for (const node of document.elementsFromPoint(left + width * x, top + height * y)) {
          const control = node.closest("a, button, summary, [role=button]");
          if (control && control !== launcher) found.add(control.outerHTML.slice(0, 120));
        }
      }
    }
    return [...found];
  });
}

for (const width of [390, 1280]) {
  test(`at ${width} px no link or button sits under the Ask launcher at the bottom of Home and a report, and the footer links stay above it`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/");
    await expect(page.getByTestId("latest-report-link")).toBeVisible();
    const report = await page.getByTestId("latest-report-link").getAttribute("href");
    for (const path of ["/", report ?? ""]) {
      await page.goto(path);
      await expect(page.getByTestId("site-footer")).toBeVisible();
      if (path !== "/") await expect(page.getByTestId("report-done")).toBeVisible();
      await page.waitForLoadState("networkidle");
      await expect
        .poll(() =>
          page.evaluate(() => {
            const before = document.documentElement.scrollHeight;
            window.scrollTo(0, before);
            return window.scrollY + window.innerHeight >= before - 1;
          }),
        )
        .toBe(true);
      expect.soft(await controlsUnderLauncher(page), path).toEqual([]);

      const launcherTop = (await page.getByTestId("ask-launcher").boundingBox())?.y ?? 0;
      const links = page.getByTestId("site-footer").getByRole("link");
      await expect(links).toHaveCount(5);
      for (const link of await links.all()) {
        const box = await link.boundingBox();
        expect
          .soft(box && launcherTop - (box.y + box.height), `${path} ${await link.textContent()}`)
          .toBeGreaterThanOrEqual(8);
      }
    }
  });
}

test("at 390 px the last footer link of every page sits clear of the tab bar and the Ask launcher", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const report = await page.getByTestId("latest-report-link").getAttribute("href");
  if (!report) throw new Error("Missing latest report link");
  const paths = [
    ["/", page.getByTestId("latest-report-link")],
    ["/reports", page.locator('[aria-labelledby="reports-done"] a').first()],
    [report, page.getByTestId("report-done")],
    ["/trends", page.getByTestId("trend-row").first()],
    ["/trends/glucose_fasting", page.getByTestId("value-chart")],
    ["/profiles", page.getByTestId("profile-card").filter({ hasText: profileName })],
    ["/settings", page.getByTestId("profile-csv")],
    ["/credits", page.getByTestId("credits-balance")],
  ] as const;
  for (const [path, ready] of paths) {
    await page.goto(path);
    await expect(ready).toBeVisible();
    await expect(page.locator("header").getByTestId("profile-switcher-inline")).toContainText(
      profileName,
    );
    await expect(page.getByTestId("site-footer")).toBeVisible();
    await page.waitForLoadState("networkidle");
    expect(new URL(page.url()).pathname).toBe(path);
    const bar = page.getByTestId("mobile-tab-bar");
    await expect(bar).toBeVisible();
    const minStep = 8;
    await page.evaluate(async () => {
      await document.fonts.ready;
    });
    await expect
      .poll(() =>
        bar.evaluate(async (node, step) => {
          const limit = document.documentElement.scrollHeight - innerHeight;
          if (!node.hasAttribute("data-hidden") && limit >= step) {
            const middle = limit >= 2 * step ? Math.floor(limit / 2) : 0;
            if (scrollY !== middle) {
              const moved = new Promise<void>((resolve) =>
                window.addEventListener("scroll", () => resolve(), { once: true }),
              );
              window.scrollTo({ top: middle, behavior: "instant" });
              await moved;
            }
          }
          window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" });
          const bottom = document.documentElement.scrollHeight - innerHeight;
          const hidden = node.hasAttribute("data-hidden");
          return (
            Math.abs(scrollY - bottom) <= 1 &&
            hidden === bottom >= step &&
            (hidden
              ? node.getBoundingClientRect().top >= innerHeight
              : getComputedStyle(node).translate === "none")
          );
        }, minStep),
      )
      .toBe(true);
    await page.mouse.wheel(0, -20);
    await expect(bar).not.toHaveAttribute("data-hidden");
    await expect(bar).toHaveCSS("translate", "none");
    const last = page.getByTestId("site-footer").getByRole("link").last();
    const hit = await last.evaluate((link) => {
      const { x, y, width, height } = link.getBoundingClientRect();
      return link.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    });
    expect.soft(hit, path).toBe(true);
  }
});

test("a pressed button and a pressed tab move with motion and stay still with reduced motion", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/profiles");
  const targets = [
    page.getByTestId("profile-add"),
    page.getByTestId("mobile-tab-bar").getByRole("link", { name: "Home", exact: true }),
  ];
  /** Presses the target, reads its translate and scale, and releases the pointer away from it so nothing opens. */
  const pressed = async (target: Locator) => {
    const box = (await target.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await expect
      .poll(() =>
        target.evaluate((node) => node.matches(":active") && node.getAnimations().length === 0),
      )
      .toBe(true);
    const style = await target.evaluate((node) => {
      const { translate, scale, transform } = getComputedStyle(node);
      return { translate, scale, transform };
    });
    await page.mouse.move(1, 1);
    await page.mouse.up();
    return style;
  };
  const still = { translate: "none", scale: "none", transform: "none" };

  expect(await pressed(targets[0]!)).toMatchObject({ translate: "0px 1px" });
  expect((await pressed(targets[1]!)).scale).not.toBe("none");

  await page.emulateMedia({ reducedMotion: "reduce" });
  for (const target of targets) expect(await pressed(target)).toEqual(still);
  await page.emulateMedia({ reducedMotion: null });
});

for (const width of [320, 1280]) {
  test(`the Ask panel title at ${width} px shows the whole profile name with the first name on one line`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/");
    await page.getByTestId("ask-launcher").click();
    const title = page
      .getByTestId("ask-panel")
      .getByRole("heading", { name: `Ask about ${profileName}'s reports` });
    await expect(title).toBeVisible();
    const shown = await title.evaluate((node, first) => {
      const start = (node.textContent ?? "").indexOf(first);
      if (start < 0) throw new Error(`Missing first name ${first}`);
      const end = start + first.length;
      const range = document.createRange();
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      let offset = 0;
      for (let text = walker.nextNode(); text; text = walker.nextNode()) {
        const next = offset + (text.textContent ?? "").length;
        if (offset <= start && start < next) range.setStart(text, start - offset);
        if (end <= next) {
          range.setEnd(text, end - offset);
          break;
        }
        offset = next;
      }
      const lines = new Set(Array.from(range.getClientRects(), (rect) => rect.top));
      return {
        clipped: node.scrollWidth > node.clientWidth || node.scrollHeight > node.clientHeight,
        firstNameLines: lines.size,
      };
    }, profileName.split(" ")[0]!);
    expect(shown).toEqual({ clipped: false, firstNameLines: 1 });
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("ask-panel")).toBeHidden();
  });
}

test("on a phone the avatar menu opens Settings in two taps", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto("/");
  await page.getByTestId("user-menu").click();
  await page.getByTestId("menu-settings").click();
  await expect(page).toHaveURL(/\/settings$/);
  await expect(page.getByTestId("language-select")).toBeVisible();
  await expect(page.getByTestId("export-download")).toBeVisible();
});

test("compare takes the first and the last report, and one report never sits on both sides", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const listed = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      response.request().method() === "GET" &&
      url.port === String(apiPort) &&
      url.pathname === "/compare"
    );
  });
  await page.goto("/compare");
  const { reports } = (await (await listed).json()) as { reports: { id: string }[] };
  expect(reports.length).toBeGreaterThan(1);
  const a = reports[0]!.id;
  const b = reports.at(-1)!.id;
  expect(a).not.toBe(b);
  await page.getByTestId("report-a").click();
  const oldest = page.getByTestId("report-a-option").last();
  const labelA = await oldest.innerText();
  await oldest.click();
  await expect(page.getByTestId("report-a")).toHaveText(labelA);
  await page.getByTestId("report-b").click();
  await expect(page.getByTestId("report-b-option").last()).toHaveAttribute("data-disabled");
  const newest = page.getByTestId("report-b-option").first();
  const labelB = await newest.innerText();
  await newest.click();
  await expect(page).toHaveURL(
    (url) => url.searchParams.get("a") === a && url.searchParams.get("b") === b,
  );
  await expect(page.getByTestId("report-a")).toHaveText(labelA);
  await expect(page.getByTestId("report-b")).toHaveText(labelB);
  await expect(page.getByTestId("compare-summary")).toBeVisible();
});

/** Counts the pages of a PDF that Chromium wrote, from its page objects. */
function pdfPages(pdf: Buffer) {
  return pdf.toString("latin1").match(/\/Type\s*\/Page\b(?!s)/g)?.length ?? 0;
}

/**
 * Returns the full panel with the most markers and an earlier full panel, so the export has the widest rows.
 *
 * @remarks
 * The reports list response gives the ids. The seeded reports have no title, so the page text cannot pick the report.
 */
async function latestFullPanelId(page: Page) {
  const listed = page.waitForResponse(
    (response) =>
      response.request().method() === "GET" &&
      new URL(response.url()).port === String(apiPort) &&
      new URL(response.url()).pathname === "/reports",
  );
  await page.goto("/reports");
  const { items } = (await (await listed).json()) as {
    items: { id: string; markerCount: number; collectedAt: string }[];
  };
  const panels = items
    .filter((item) => item.markerCount >= 80)
    .sort((a, b) => b.collectedAt.localeCompare(a.collectedAt));
  expect(panels.length, "two full panels in the dense history").toBe(2);
  return panels[0]!.id;
}

test("the page warning fits a phone and prints once across a multi-page export", async ({
  isolatedPage: page,
}) => {
  const warning = "We could not check every page of this report.";
  const reportId = await latestFullPanelId(page);
  const path = `/reports/${reportId}`;
  await page.route(
    (url) => url.port === String(apiPort) && url.pathname === path,
    async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      const response = await route.fetch();
      const report = await response.json();
      await route.fulfill({ response, json: { ...report, unchecked: true } });
    },
  );
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto(`${path}/export`);
  const line = page.getByTestId("report-export").getByText(warning, { exact: true });
  await expect(line).toBeVisible();
  await line.scrollIntoViewIfNeeded();
  await expect(line).toBeInViewport({ ratio: 1 });

  await page.emulateMedia({ media: "print" });
  const pages = page.getByTestId("export-pages");
  await expect.poll(() => pages.locator("[data-page]").count()).toBeGreaterThan(1);
  const printed = pages.getByText(warning, { exact: true });
  await expect(printed).toHaveCount(1);
  await expect(printed).toBeVisible();
});

for (const locale of ["en", "hi"] as const) {
  test(`the ${locale} year review prints both ends of a disputed improvement`, async ({
    isolatedPage: page,
  }) => {
    const hindi = locale === "hi";
    if (hindi) {
      await page.goto("/settings");
      await page.getByTestId("language-select").click();
      await page.getByTestId("language-option-hi").click();
      await expect(page.locator("html")).toHaveAttribute("lang", "hi");
    }
    const from = "2025-01-10";
    const to = "2025-03-10";
    const glucose = { markerKey: "glucose_fasting", name: "Fasting glucose" };
    const unit = "mg/dL";
    const start = { date: from, value: 160, status: "risk" };
    const end = { date: to, value: 105, status: "watch" };
    const intro = "Fasting glucose moved from risk to watch status.";
    const moved = { ...glucose, unit, precision: 0, direction: "improved", from: start, to: end };
    await page.route(
      (url) => url.port === String(apiPort) && url.pathname.endsWith("/year-review"),
      async (route) => {
        const response = await route.fetch();
        await route.fulfill({
          response,
          json: {
            from,
            to,
            reportCount: 3,
            labCount: 1,
            score: { from: null, to: null },
            intro: [intro],
            moved: [moved],
            stillAtRisk: [],
            measuredOnce: [],
            conflicts: [
              {
                ...glucose,
                days: [
                  {
                    date: from,
                    readings: [
                      { reportId: "a", value: 90, unit, status: "optimal", labName: null },
                      { reportId: "b", value: 160, unit, status: "risk", labName: null },
                    ],
                  },
                ],
              },
            ],
          },
        });
      },
    );
    await page.goto("/year-review");
    const print = page.getByRole("button", { name: hindi ? "प्रिंट करें" : "Print" });
    await expect(print).toBeVisible();
    await page.emulateMedia({ media: "print" });
    await expect(print).toBeHidden();
    const conflict = page.getByRole("listitem").filter({ hasText: glucose.name });
    const label = hindi ? "परस्पर विरोधी रीडिंग" : "Readings from this day do not agree";
    await expect(conflict.getByText(label, { exact: true })).toBeVisible();
    await expect(conflict.getByRole("link", { name: /90/ })).toBeVisible();
    await expect(conflict.getByRole("link", { name: /160/ })).toBeVisible();
    const comparison = conflict.getByRole("group");
    await expect(comparison.getByText(/^160\s*mg\/dL$/)).toBeVisible();
    await expect(comparison.getByText(/^105\s*mg\/dL$/)).toBeVisible();
    const watch = hindi ? "ध्यान दें" : "Watch";
    await expect(comparison.getByText(watch, { exact: true })).toBeVisible();
    await expect(page.getByText(hindi ? "बेहतर स्थिति" : "Better status")).toHaveCount(0);
    await expect(page.getByText(intro)).toHaveCount(0);
  });
}

for (const locale of ["en", "hi"] as const) {
  test(`the doctor export in ${locale} keeps every marker row whole and the footer on each A4 and Letter page`, async ({
    isolatedPage: page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    if (locale === "hi") {
      await page.goto("/settings");
      await page.getByTestId("language-select").click();
      await page.getByTestId("language-option-hi").click();
      await expect(page.locator("html")).toHaveAttribute("lang", "hi");
    }
    const reportId = await latestFullPanelId(page);
    await page.goto(`/reports/${reportId}/export`);
    await expect(page.getByTestId("export-download-pdf")).toBeVisible();

    const boxes = page.getByTestId("export-pages").locator("[data-page]");
    await expect.poll(() => boxes.count()).toBeGreaterThan(0);
    const layout = await page.evaluate(() => {
      const source = document.querySelector('[data-testid="export-source"]');
      if (!source) throw new Error("Missing export measurement copy");
      const empty = source.querySelector<HTMLElement>("[data-page]");
      if (!empty) throw new Error("Missing empty page template");
      const pages = Array.from(
        document.querySelectorAll<HTMLElement>('[data-testid="export-pages"] [data-page]'),
      );
      return {
        rows: source.querySelectorAll("[data-flow] tr[data-atom]").length,
        placed: pages.flatMap((box) =>
          [...box.querySelectorAll<HTMLElement>("[data-atom]")].map((atom) => atom.dataset.atom),
        ),
        atoms: source.querySelectorAll("[data-flow] [data-atom]").length,
        pagedRows: pages.reduce(
          (sum, box) => sum + box.querySelectorAll("tr[data-atom]").length,
          0,
        ),
        tallest: Math.max(...pages.map((box) => box.offsetHeight)),
        limit: empty.offsetHeight,
        footers: pages.map((box) => box.querySelector("footer")?.textContent ?? ""),
      };
    });
    expect(layout.rows, "the dense full panel has its marker rows").toBeGreaterThan(80);
    expect(layout.pagedRows).toBe(layout.rows);
    expect(new Set(layout.placed).size).toBe(layout.atoms);
    expect(layout.placed).toHaveLength(layout.atoms);
    const expectedIds = Array.from({ length: layout.atoms }, (_, index) => String(index));
    expect(layout.placed).toEqual(expectedIds);
    expect(layout.tallest, "no page box grows past one page").toBeLessThanOrEqual(layout.limit);
    expect(layout.footers.length).toBeGreaterThan(1);
    for (const footer of layout.footers) expect(footer).toContain("Moon Labs");

    for (const format of ["A4", "Letter"] as const) {
      const pdf = await page.pdf({
        format,
        margin: { top: "12mm", right: "12mm", bottom: "12mm", left: "12mm" },
      });
      expect(pdfPages(pdf), `${format}: one PDF page per page box`).toBe(layout.footers.length);
    }
  });
}
