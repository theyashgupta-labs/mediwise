import { readFileSync } from "node:fs";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { adminUserId, apiEnv, apiPort, webOrigin } from "../local-env";
import { runCommand } from "../run-command";
import { callApi, newEmail, signUp } from "./report-setup";

type Failure = { key?: string; message: string };

const legacy = Object.entries({
  "MEDI-232-O4": [
    '320px /dev/kitchen-sink [data-testid="sink-light-progress"] > [data-slot="progress-indicator"] outside viewport',
    '320px /dev/kitchen-sink [data-testid="sink-light-create-account"] outside [data-testid="sink-light-glass-card"]',
    '320px /dev/kitchen-sink [data-testid="sink-dark-progress"] > [data-slot="progress-indicator"] outside viewport',
    '320px /dev/kitchen-sink [data-testid="sink-dark-create-account"] outside [data-testid="sink-dark-glass-card"]',
    '390px /dev/kitchen-sink [data-testid="sink-light-progress"] > [data-slot="progress-indicator"] outside viewport',
    '390px /dev/kitchen-sink [data-testid="sink-dark-progress"] > [data-slot="progress-indicator"] outside viewport',
  ],
}).flatMap(([defect, keys]) => keys.map((key) => ({ key, defect })));

const unreachable = new Map([
  ["/auth/callback", "finishOAuth always redirects before rendering a page"],
]);

function routes() {
  const source = readFileSync(new URL("../../web/src/routeTree.gen.ts", import.meta.url), "utf8");
  const body = /interface FileRoutesByFullPath\s*\{([^}]*)\}/.exec(source)?.[1];
  if (!body) throw new Error("Missing FileRoutesByFullPath");
  return body
    .trim()
    .split("\n")
    .map((line) => {
      const path = /^\s*['"]([^'"]+)['"]\s*:/.exec(line)?.[1];
      if (!path) throw new Error(`Unknown route declaration ${line}`);
      return path;
    });
}

function measureOverflow() {
  const root = document.documentElement;
  const width = root.clientWidth;
  const failures: { key: string; pixels?: number }[] = [];
  if (root.scrollWidth > width)
    failures.push({ key: "html scrollWidth", pixels: root.scrollWidth - width });

  const generated =
    /[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}|radix-|_r_[a-z0-9]+_|:r[a-z0-9]+:/i;
  function selector(node: Element): string {
    const id = node.getAttribute("data-testid");
    if (id && !generated.test(id)) {
      const testId = `[data-testid="${CSS.escape(id)}"]`;
      if (document.querySelectorAll(testId).length === 1) return testId;
    }
    if (node.id && !generated.test(node.id)) return "#" + CSS.escape(node.id);
    const parent = node.parentElement;
    if (!parent) return node.localName;
    const slot = node.getAttribute("data-slot");
    if (slot && parent.hasAttribute("data-testid")) {
      const target = `${selector(parent)} > [data-slot="${CSS.escape(slot)}"]`;
      if (document.querySelectorAll(target).length === 1) return target;
    }
    return `${selector(parent)} > ${node.localName}:nth-child(${Array.from(parent.children).indexOf(node) + 1})`;
  }

  function check(
    node: Element,
    box: DOMRect,
    left: number,
    right: number,
    boundary: string | Element,
  ) {
    const pixels = Math.max(left - box.left, box.right - right);
    if (pixels <= 0.5) return false;
    const target = typeof boundary === "string" ? boundary : selector(boundary);
    failures.push({ key: `${selector(node)} outside ${target}`, pixels });
    return true;
  }

  /** PDF pagination lays out a second, non-interactive copy entirely outside the screen. */
  function isPrintCopy(node: Element, style: CSSStyleDeclaration, box: DOMRect) {
    return (
      node.matches('[data-testid="export-source"], [data-testid="export-pages"]') &&
      node.closest('[data-paged][aria-hidden="true"]') !== null &&
      style.position === "fixed" &&
      style.pointerEvents === "none" &&
      box.right <= 0
    );
  }

  function visuallyHidden(style: CSSStyleDeclaration) {
    return (
      style.position === "absolute" &&
      style.margin === "-1px" &&
      style.overflow === "hidden" &&
      style.clipPath === "inset(50%)" &&
      style.whiteSpace === "nowrap"
    );
  }

  type Boundary = { node: Element | "viewport"; left: number; right: number };
  function inspect(node: Element, boundaries: Boundary[]) {
    const style = getComputedStyle(node);
    if (
      style.display === "none" ||
      style.opacity === "0" ||
      visuallyHidden(style) ||
      ((style.position === "absolute" || style.position === "fixed") &&
        style.clip === "rect(0px, 0px, 0px, 0px)")
    )
      return;
    const box = node.getBoundingClientRect();
    if (isPrintCopy(node, style, box)) return;
    if (box.width && box.height && style.visibility === "visible") {
      const remaining = boundaries.filter(
        (boundary) => !check(node, box, boundary.left, boundary.right, boundary.node),
      );
      const protrudes = remaining.length !== boundaries.length;
      if (
        !protrudes &&
        node !== document.body &&
        node.hasAttribute("data-scroll-x") &&
        (style.overflowX === "auto" || style.overflowX === "scroll") &&
        node.scrollWidth > node.clientWidth &&
        box.left >= 0 &&
        box.right <= width &&
        boundaries.every(({ left, right }) => box.left >= left && box.right <= right)
      ) {
        boundaries = [];
      } else if (protrudes || node.matches('[data-slot="card"], [data-card]')) {
        boundaries = [...remaining, { node, left: box.left, right: box.right }];
      }
    }
    for (const child of Array.from(node.children)) inspect(child, boundaries);
  }
  inspect(document.body, [{ node: "viewport", left: 0, right: width }]);
  const unmarked = document.querySelectorAll('.bg-card:not([data-card], [data-slot="card"])');
  for (const node of Array.from(unmarked)) {
    failures.push({ key: `${selector(node)} lacks data-card` });
  }
  return failures;
}

test("the gate detects document overflow, clipped content and a protruding card child", async ({
  page,
}) => {
  await page.setContent(`<!doctype html><style>body { margin:0 } div { height:10px }</style>
  <div id="wide" style="width:calc(100vw + 20px)"><div id="nested"></div></div>
  <div style="position:relative;left:-0.5px"></div>
  <div style="overflow:hidden"><div id="clipped" style="width:calc(100vw + 10px)"></div></div>
  <div data-scroll-x data-card class="overflow-x-auto bg-card" style="width:100px;overflow-x:auto"><div id="table" style="width:200vw"></div></div>
  <div data-card class="overflow-x-auto bg-card" id="unmarked" style="width:100px;overflow-x:auto"><div id="scroll-child" style="width:112px"></div></div>
  <div class="sr-only" id="visible" style="position:relative;left:-4px;clip:rect(0,0,0,0);background:black"></div>
  <div class="sr-only" id="unclipped" style="position:absolute;left:-7px;width:1px;height:1px;margin:-1px;overflow:hidden;white-space:nowrap;background:black"></div>
  <div style="position:absolute;left:-8px;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border-width:0"></div>
  <div style="position:absolute;left:-8px;width:1px;height:1px;padding:8px;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;box-sizing:border-box"></div>
  <div data-testid="progress" style="overflow:hidden">
    <div data-slot="progress-indicator" style="position:relative;left:-9px"></div>
    <div data-testid="extra" style="position:relative;left:-3px"></div>
  </div>
  <div style="overflow-y:auto"><div id="vertical-child" style="width:calc(100vw + 6px)"></div></div>
  <div id="sheet" style="position:fixed;left:0;width:calc(100vw + 8px)">
    <div><div id="sheet-child" style="width:calc(100% + 7px)"></div></div>
  </div>
  <div id="missing" hidden class="bg-card"></div>
  <div data-slot="card" class="bg-card"></div>
  <div id="plain" data-card style="width:100px"><div id="plain-child" style="width:103px"></div></div>
  <div id="card" data-card class="bg-card" style="width:100px;overflow:hidden"><div id="child" style="width:105px"></div></div>`);
  const issues = await page.evaluate(measureOverflow);
  expect(issues.filter(({ key }) => key.includes("#wide") || key.includes("#nested"))).toHaveLength(
    1,
  );
  expect(issues).toEqual([
    { key: "html scrollWidth", pixels: 20 },
    { key: "#wide outside viewport", pixels: 20 },
    { key: "#clipped outside viewport", pixels: 10 },
    { key: "#scroll-child outside #unmarked", pixels: 12 },
    { key: "#visible outside viewport", pixels: 4 },
    { key: "#unclipped outside viewport", pixels: 8 },
    {
      key: '[data-testid="progress"] > [data-slot="progress-indicator"] outside viewport',
      pixels: 9,
    },
    { key: '[data-testid="extra"] outside viewport', pixels: 3 },
    { key: "#vertical-child outside viewport", pixels: 6 },
    { key: "#sheet outside viewport", pixels: 8 },
    { key: "#sheet-child outside #sheet", pixels: 7 },
    { key: "#plain-child outside #plain", pixels: 3 },
    { key: "#child outside #card", pixels: 5 },
    { key: "#missing lacks data-card" },
  ]);
});

async function authenticate(page: Page, admin = false) {
  const email = admin ? "arjun.demo@example.com" : `e2e-overflow-${Date.now()}@example.com`;
  const password = "e2e-Password-1";
  if (admin) {
    const key = apiEnv.SUPABASE_SERVICE_ROLE_KEY;
    const result = await page.request.post(`${apiEnv.SUPABASE_URL}/auth/v1/admin/users`, {
      headers: { apikey: key, Authorization: `Bearer ${key}` },
      data: { id: adminUserId, email, password, email_confirm: true },
    });
    expect([200, 422]).toContain(result.status());
  }
  await page.goto(admin ? "/login" : "/signup");
  await page.getByTestId("auth-email").fill(email);
  await page.getByTestId("auth-password").fill(password);
  if (!admin) {
    await page.getByTestId("auth-consent-terms").check();
    await page.getByTestId("auth-consent-health_data").check();
  }
  await page.getByTestId("auth-submit").click();
  await expect(page.getByTestId("user-menu")).toBeVisible();
  if (admin) return;
  runCommand("pnpm", ["--filter", "@mediwise/api", "db:seed-history", email], {
    env: { ...process.env, ...apiEnv },
    stdio: ["ignore", "ignore", "pipe"],
  });
  await page.goto("/");
  const switcher = page.locator("header").getByTestId("profile-switcher-inline");
  await switcher.click();
  await page.getByTestId("profile-option").filter({ hasText: "Dense History" }).click();
  await expect(switcher).toContainText("Dense History");
}

async function fullPanel(page: Page) {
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
  if (!panel) throw new Error("Missing dense full panel");
  return `/reports/${panel.id}`;
}

async function createEpisode(page: Page, report: string) {
  await page.goto(report);
  await page.getByRole("heading", { name: "Episode", exact: true }).click();
  await page.locator("#report-episode-name").fill("Follow-up");
  await page.getByRole("button", { name: "Add to the episode" }).click();
  const link = page.getByRole("link", { name: "Follow-up", exact: true });
  await expect(link).toBeVisible();
  return link.evaluate((node) => (node as HTMLAnchorElement).pathname);
}

async function share(page: Page, report: string) {
  await page.goto(report + "/export");
  await page.getByTestId("report-share").click();
  return new URL(await page.getByTestId("share-link").inputValue()).pathname;
}

async function settled(page: Page, route: string, ready: Locator) {
  await expect(ready).toBeVisible();
  if (route === "/admin") {
    await expect(page.getByRole("heading", { name: "Failed reads", exact: true })).toBeVisible();
  }
  if (route !== "/dev/kitchen-sink") {
    await expect(
      page.locator('[data-slot="skeleton"]:visible, [role="alert"]:visible'),
    ).toHaveCount(0);
  }
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
        const active = () =>
          document
            .getAnimations()
            .some(
              (animation) =>
                animation.effect?.getComputedTiming().iterations !== Infinity &&
                (animation.pending || animation.playState !== "finished"),
            );
        await frame();
        if (active()) return true;
        await frame();
        return active();
      }),
    )
    .toBe(false);
  await expect(ready).toBeVisible();
}

async function sweep(page: Page, width: number, failures: Failure[]) {
  const covered = new Set<string>();
  const id = (name: string) => page.getByTestId(name);
  const button = (name: string | RegExp) => page.getByRole("button", { name, exact: true });
  async function attempt(label: string, run: () => Promise<void>) {
    try {
      await run();
    } catch (error) {
      failures.push({ message: `${width}px ${label} ${String(error)}` });
    }
  }
  async function visit(
    route: string,
    ready: Locator,
    path: string | (() => Promise<string>) = route,
    form?: { name: string; trigger: Locator },
  ) {
    covered.add(route);
    const label = `${route}${form ? " " + form.name : ""}`;
    await attempt(label, async () => {
      const target = typeof path === "string" ? path : await path();
      const expected = target.replace(/\/$/, "") || "/";
      const pattern = route.replace(/\/$/, "").replace(/\$\w+/g, "[^/]+") || "/";
      expect(expected).toMatch(new RegExp(`^${pattern}$`));
      const response = await page.goto(expected);
      expect(response?.ok()).toBe(true);
      expect(response?.request().redirectedFrom()).toBeNull();
      if (form) await form.trigger.dispatchEvent("click");
      await settled(page, route, ready);
      expect(new URL(page.url()).pathname.replace(/\/$/, "") || "/").toBe(expected);
      expect(await page.evaluate(() => document.documentElement.clientWidth)).toBe(width);
      for (const issue of await page.evaluate(measureOverflow)) {
        const key = `${width}px ${label} ${issue.key}`;
        const message = issue.pixels === undefined ? key : `${key} +${issue.pixels}px`;
        failures.push({ key, message });
      }
    });
  }

  await attempt("touch emulation", async () => {
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
  });
  for (const [path, name] of Object.entries({
    "/login": "Sign in",
    "/signup": "Create an account",
    "/forgot-password": "Reset your password",
    "/reset-password": "This link does not work",
    "/terms": "Terms of use",
    "/privacy": "Privacy policy",
    "/refunds": "Refund policy",
    "/contact": "Contact",
    "/delete-account": "Delete your MediWise account",
  }))
    await visit(path, page.getByRole("heading", { name, exact: true, level: 1 }));

  await attempt("seed Dense History", () => authenticate(page));
  await visit("/", id("latest-report-link"));
  await visit("/ask", id("assistant-input"));
  await visit("/compare", id("compare-summary"));
  await visit("/credits", page.locator('[data-testid^="pack-buy-"]').first());
  await visit("/dev/kitchen-sink", id("score-ring-widest").first());
  await visit("/year-review", button("Print"));
  await visit("/reports/upload", id("upload-submit"));
  await visit("/trends/", id("trend-row").first());
  await visit("/trends/$markerKey", id("value-chart"), "/trends/glucose_fasting");
  await visit("/profiles", id("profile-card").filter({ hasText: "Dense History" }));
  for (const [name, trigger] of [
    ["add", id("profile-add")],
    ["edit", button("Edit Dense History")],
  ] as const) {
    await visit("/profiles", page.getByRole("dialog").getByTestId("profile-dob"), "/profiles", {
      name,
      trigger,
    });
  }
  await visit("/settings", button(/^Date of birth\b/));
  for (const name of ["Date of birth", "Sex", "Ancestry"]) {
    await visit("/settings", id("profile-dob"), "/settings", {
      name,
      trigger: button(new RegExp("^" + name + "\\b")),
    });
  }
  await visit("/settings", page.getByRole("textbox", { name: "Name" }), "/settings", {
    name: "name",
    trigger: button(/^Name\b/),
  });
  await visit("/settings", page.locator("input[type=password]").first(), "/settings", {
    name: "password",
    trigger: button("Change password"),
  });
  await visit("/reports/", page.getByRole("region", { name: "Ready" }).getByRole("link").first());
  let report = "";
  await attempt("full panel", async () => {
    report = await fullPanel(page);
  });
  await visit("/reports/$reportId", id("report-done"), report);
  await visit(
    "/reports/$reportId/markers/$markerKey",
    page.getByRole("heading", { level: 1, name: /vitamin b12/i }),
    report + "/markers/vitamin_b12",
  );
  await visit("/reports/$reportId/export", id("export-download-pdf"), report + "/export");
  await visit("/episodes/$episodeId", id("episode-settings-name"), () =>
    createEpisode(page, report),
  );
  await visit("/share/$token", id("export-download-pdf"), () => share(page, report));
  await attempt("admin login", async () => {
    await page.evaluate(() => localStorage.clear());
    await authenticate(page, true);
  });
  await visit("/admin", id("admin-filters"));
  for (const route of routes())
    if (!covered.has(route) && !unreachable.has(route))
      failures.push({ message: `${width}px missing case for ${route}` });
}

test("phone settings show both labels and the full email for long values", async ({ page }) => {
  const email = `very.long.identity.address.for.testing.${newEmail()}`;
  const name = "Alexandria Winterberry Meadowbrook Silverleaf Greenwood Summerfield";
  const { token } = await signUp(page, 0, email);
  const response = await callApi("PATCH", "/me", token, { name });
  expect(response.status).toBe(200);

  await page.setViewportSize({ width: 390, height: 700 });
  await page.goto("/settings");
  const identity = page.getByRole("region", { name: "Identity" });
  await settled(page, "/settings", identity.getByText(email, { exact: true }));
  for (const [label, value] of Object.entries({ Name: name, Email: email })) {
    const caption = identity.getByText(label, { exact: true });
    const field = identity.getByText(value, { exact: true });
    await expect(field).toBeInViewport({ ratio: 1 });
    const left = await field.evaluate((node) => node.getBoundingClientRect().left);
    const box = await caption.evaluate((node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      const text = range.getBoundingClientRect();
      const rect = node.getBoundingClientRect();
      return { right: rect.right, textRight: text.right, fits: text.width <= rect.width + 0.5 };
    });
    expect.soft(box.fits, label).toBe(true);
    expect.soft(Math.max(box.right, box.textRight), label).toBeLessThanOrEqual(left);
    if (label === "Email") {
      const fits = await field.evaluate(
        (node) => node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight,
      );
      expect(fits).toBe(true);
    }
  }
  const root = page.locator("html");
  expect(await root.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
});

test("every phone route and edit form fits its viewport and cards", async ({ browser }) => {
  test.setTimeout(480_000);
  const failures: Failure[] = [];
  for (const width of [320, 390]) {
    const page = await browser.newPage({
      baseURL: webOrigin,
      viewport: { width, height: 844 },
      hasTouch: true,
      isMobile: true,
      locale: "en-GB",
      reducedMotion: "reduce",
    });
    page.setDefaultTimeout(15000);
    try {
      await sweep(page, width, failures);
    } finally {
      await page.close();
    }
  }
  for (const { key, defect } of legacy) {
    const index = failures.findIndex((failure) => failure.key === key);
    if (index === -1) failures.push({ message: `Remove resolved ${defect}: ${key}` });
    else failures.splice(index, 1);
  }
  const messages = failures.map((failure) => failure.message);
  expect(messages, messages.join("\n")).toEqual([]);
});
