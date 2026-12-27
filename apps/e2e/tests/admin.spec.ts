import { expect, type Page, test as base } from "@playwright/test";
import { adminUserId, apiEnv, apiPort, webEnv, webOrigin } from "../local-env";
import { runCommand } from "../run-command";
import {
  addReportReadTime,
  callApi,
  createMember,
  password,
  readReport,
  reportStatus,
  sample,
  signUp,
} from "./report-setup";

const adminEmail = "arjun.demo@example.com";
const profileName = "Dense History";
const authUrl = `${apiEnv.SUPABASE_URL}/auth/v1`;
const adminRoutes = [
  ["GET", "/admin/credits"],
  ["GET", "/admin/failed-reports"],
  ["GET", "/admin/spend"],
  ["POST", "/admin/reports/00000000-0000-4000-8000-000000000000/retry"],
  ["POST", "/admin/reports/00000000-0000-4000-8000-000000000000/release"],
] as const;

type Total = { kind: string; events: number; credits: number; amountPaise: number };
type CreditEvent = { userId: string; kind: string };
type History = Record<
  "reportCredits" | "questionPacks",
  { totals: Total[]; events: CreditEvent[] }
>;

/**
 * Runs SQL on the e2e database with the API's own Postgres client.
 *
 * @remarks
 * The dense fixture holds only done reports, so the failed read needs a row update of its own.
 */
function sql(query: string) {
  const script =
    'import postgres from "postgres"; const db = postgres(process.env.DATABASE_URL); await db.unsafe(process.argv[1]); await db.end();';
  runCommand(
    "pnpm",
    ["--filter", "@mediwise/api", "exec", "node", "--input-type=module", "-e", script, query],
    { env: { ...process.env, ...apiEnv }, stdio: ["ignore", "ignore", "pipe"] },
  );
}

async function ownerAccount(ownerToken: string) {
  const response = await callApi("GET", "/me", ownerToken);
  expect(response.status).toBe(200);
  return (await response.json()) as { credits: number; userId: string };
}

/** Signs in on the web with the email form and waits for the app shell. */
async function signInAdmin(page: Page) {
  await ensureAdminUser();
  await page.goto("/login");
  await page.getByTestId("auth-email").fill(adminEmail);
  await page.getByTestId("auth-password").fill(password);
  await page.getByTestId("auth-submit").click();
  await expect(page.getByTestId("profile-menu")).toBeVisible();
}

/**
 * Creates the demo account with the fixed id that the e2e API gets as ADMIN_USER_ID.
 *
 * @remarks
 * The local database keeps users between runs, so an existing account (422) is fine.
 */
async function ensureAdminUser() {
  const key = apiEnv.SUPABASE_SERVICE_ROLE_KEY;
  const res = await fetch(`${authUrl}/admin/users`, {
    method: "POST",
    headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ id: adminUserId, email: adminEmail, password, email_confirm: true }),
  });
  expect([200, 422]).toContain(res.status);
}

function failAndRefund(failedReportId: string) {
  expect(failedReportId).toMatch(/^[0-9a-f-]{36}$/);
  sql(`
    update reports set status = 'failed', error = 'You have no report credits left.' where id = '${failedReportId}';
    insert into credits_ledger (user_id, delta, reason, report_id)
      select user_id, 1, 'refund', report_id from credits_ledger where report_id = '${failedReportId}';
  `);
}

async function failedRead(owner: Page) {
  const { token: ownerToken, profileId } = await createMember(owner, 1, {
    name: "Admin Test Member",
    dateOfBirth: "1965-04-12",
    sex: "male",
  });
  const { userId: ownerId } = await ownerAccount(ownerToken);
  const failedReportId = await readReport(ownerToken, profileId);
  failAndRefund(failedReportId);
  return { ownerToken, ownerId, failedReportId };
}

const test = base.extend<{ failed: Awaited<ReturnType<typeof failedRead>> }>({
  failed: async ({ browser }, provide) => {
    const owner = await browser.newPage({ baseURL: webOrigin });
    try {
      const failed = await failedRead(owner);
      try {
        await provide(failed);
      } finally {
        const path = `/reports/${failed.failedReportId}`;
        expect((await callApi("DELETE", path, failed.ownerToken)).status).toBe(204);
      }
    } finally {
      await owner.close();
    }
  },
});

test("without a session the admin routes return 401", async () => {
  for (const [method, path] of adminRoutes) {
    expect((await callApi(method, path)).status, `${method} ${path}`).toBe(401);
  }
});

test("a user who is not the admin gets not found with a link home on /admin, no breadcrumb or admin link, and 404 from the admin routes", async ({
  page: ownerPage,
}) => {
  const { email } = await signUp(ownerPage);
  const signedIn = await fetch(`${authUrl}/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: webEnv.VITE_SUPABASE_ANON_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  expect(signedIn.ok, `sign-in of ${email}`).toBe(true);
  const { access_token: ownerToken } = (await signedIn.json()) as { access_token: string };

  await ownerPage.goto("/admin");
  await expect(
    ownerPage.getByRole("heading", { name: "We could not find this page" }),
  ).toBeVisible();
  await expect(ownerPage.getByRole("link", { name: "Go to Home" })).toHaveAttribute("href", "/");
  await expect(ownerPage.getByRole("heading", { name: "Operator" })).toHaveCount(0);
  await expect(ownerPage.getByRole("navigation", { name: "Breadcrumb" })).toHaveCount(0);
  await expect(ownerPage.locator('a[href="/admin"]')).toHaveCount(0);
  for (const [method, path] of adminRoutes) {
    const response = await callApi(method, path, ownerToken);
    expect(response.status, `${method} ${path}`).toBe(404);
    if (path.endsWith("/release")) {
      expect(await response.json()).toMatchObject({ title: "Not Found" });
    }
  }
});

test("the owner gets the dense history and one failed read with its credit returned", async ({
  page: ownerPage,
}) => {
  test.setTimeout(150_000);
  const { email: ownerEmail, token: ownerToken } = await signUp(ownerPage, 1);
  const env = { ...process.env, ...apiEnv };
  runCommand("pnpm", ["--filter", "@mediwise/api", "db:seed-history", ownerEmail], {
    env,
    stdio: ["ignore", "ignore", "pipe"],
  });
  await ownerPage.goto("/reports/upload");
  const switcher = ownerPage.locator("main").getByTestId("profile-switcher-inline");
  await switcher.click();
  await ownerPage.getByTestId("profile-option").filter({ hasText: profileName }).click();
  await expect(switcher).toContainText(profileName);
  await ownerPage.getByTestId("upload-input").setInputFiles(sample.pathname);
  await ownerPage.getByTestId("upload-submit").click();
  await expect(ownerPage).toHaveURL(/\/reports\/[0-9a-f-]{36}$/);
  await expect(ownerPage.getByTestId("report-done")).toBeVisible({ timeout: 90_000 });
  const failedReportId = new URL(ownerPage.url()).pathname.split("/").at(-1) ?? "";

  failAndRefund(failedReportId);
  try {
    expect((await ownerAccount(ownerToken)).credits).toBe(1);
    expect(await reportStatus(ownerToken, failedReportId)).toBe("failed");
    const denied = await callApi("POST", `/admin/reports/${failedReportId}/retry`, ownerToken);
    expect(denied.status).toBe(404);
    expect(await reportStatus(ownerToken, failedReportId)).toBe("failed");
  } finally {
    expect((await callApi("DELETE", `/reports/${failedReportId}`, ownerToken)).status).toBe(204);
  }
});

test("the admin sees the credit history totals as GET /admin/credits returns them, in rupees, with no dollar figure", async ({
  page: adminPage,
  failed: read,
}) => {
  const { failedReportId } = read;
  await signInAdmin(adminPage);
  const loaded = adminPage.waitForResponse(
    (res) =>
      res.request().method() === "GET" &&
      new URL(res.url()).port === String(apiPort) &&
      new URL(res.url()).pathname === "/admin/credits",
  );
  await adminPage.goto("/admin");
  const history = (await (await loaded).json()) as History;
  await expect(adminPage.getByRole("heading", { name: "Operator" })).toBeVisible();
  await expect(adminPage.getByRole("heading", { name: "Report credits" })).toBeVisible();
  await expect(adminPage.getByRole("heading", { name: "Question packs" })).toBeVisible();

  expect(history.reportCredits.totals.map(({ kind }) => kind).toSorted()).toEqual([
    "grant",
    "purchase",
    "purchase_refund",
    "refund",
    "upload",
  ]);
  expect(history.questionPacks.totals.map(({ kind }) => kind).toSorted()).toEqual([
    "question",
    "questions",
  ]);
  for (const total of [...history.reportCredits.totals, ...history.questionPacks.totals]) {
    await expect(adminPage.getByTestId(`admin-total-${total.kind}`), total.kind).toHaveText(
      total.events.toLocaleString("en-GB"),
    );
    if (total.kind !== "question") {
      const count = Math.abs(total.credits);
      const credits = `${count.toLocaleString("en-GB")} ${count === 1 ? "credit" : "credits"}`;
      const amount = (total.amountPaise / 100).toLocaleString("en-GB", {
        style: "currency",
        currency: "INR",
        minimumFractionDigits: total.amountPaise % 100 === 0 ? 0 : 2,
      });
      await expect(adminPage.getByTestId(`admin-total-detail-${total.kind}`)).toHaveText(
        total.amountPaise > 0 ? `${credits} · ${amount}` : credits,
      );
    }
  }
  await expect(adminPage.locator("main")).not.toContainText("$");
  await expect(adminPage.getByText(/Claude spend|cost per read/i)).toHaveCount(0);

  await expect(adminPage.getByTestId(`admin-failed-${failedReportId}`)).toContainText(
    "No credits left",
  );
});

test("a click on a user id shows only that user's events", async ({
  page: adminPage,
  failed: read,
}) => {
  const { ownerId } = read;
  await signInAdmin(adminPage);
  await adminPage.goto("/admin");
  const filtered = adminPage.waitForResponse(
    (res) =>
      res.request().method() === "GET" &&
      new URL(res.url()).port === String(apiPort) &&
      new URL(res.url()).pathname === "/admin/credits" &&
      new URL(res.url()).searchParams.get("userId") === ownerId,
  );
  await adminPage.getByTitle(ownerId).first().click();
  const history = (await (await filtered).json()) as History;

  await expect(adminPage.getByTestId("admin-user-filter")).toContainText(ownerId.slice(0, 8));
  const kinds = history.reportCredits.events.map((event) => event.kind);
  expect(kinds).toEqual(expect.arrayContaining(["grant", "upload", "refund"]));
  expect(history.reportCredits.events.every((event) => event.userId === ownerId)).toBe(true);
  const more = adminPage
    .getByRole("region", { name: "Report credits" })
    .getByRole("button", { name: /^Show all/ });
  if (history.reportCredits.events.length > 10) await more.click();
  const table = adminPage.getByTestId("admin-report-credits-events");
  const rows = table
    .getByRole("row", { includeHidden: true })
    .filter({ hasNot: adminPage.getByRole("columnheader", { includeHidden: true }) });
  await expect(rows).toHaveCount(history.reportCredits.events.length);
  await expect(rows.filter({ has: adminPage.getByTitle(ownerId, { exact: true }) })).toHaveCount(
    history.reportCredits.events.length,
  );
});

test("re-read sends the failed report to the queue, takes it off the failed table and debits one credit of the owner", async ({
  page: adminPage,
  failed: read,
}) => {
  const { failedReportId, ownerToken } = read;
  await signInAdmin(adminPage);
  await adminPage.goto("/admin");
  await expect(adminPage.getByTestId(`admin-failed-${failedReportId}`)).toBeVisible();
  const before = (await ownerAccount(ownerToken)).credits;
  const retried = adminPage.waitForResponse(
    (res) =>
      res.request().method() === "POST" &&
      new URL(res.url()).pathname === `/admin/reports/${failedReportId}/retry`,
  );
  const refreshed = adminPage.waitForResponse(async (response) => {
    const url = new URL(response.url());
    if (
      response.request().method() !== "GET" ||
      url.port !== String(apiPort) ||
      url.pathname !== "/admin/failed-reports" ||
      response.status() !== 200
    ) {
      return false;
    }
    const reports = (await response.json()) as { id: string }[];
    return !reports.some(({ id }) => id === failedReportId);
  });
  await adminPage.getByTestId(`admin-retry-${failedReportId}`).click();
  expect((await retried).status()).toBe(204);
  const response = await refreshed;
  expect(response.status()).toBe(200);
  const failed = (await response.json()) as { id: string }[];
  expect(failed.map(({ id }) => id)).not.toContain(failedReportId);
  await expect(adminPage.getByTestId(`admin-failed-${failedReportId}`)).toHaveCount(0);
  if (failed.length === 0) {
    await expect(adminPage.getByText("No reads or steps failed.", { exact: true })).toBeVisible();
  } else {
    await expect(adminPage.getByTestId("admin-failed").getByRole("listitem")).toHaveCount(
      failed.length,
    );
  }

  addReportReadTime();
  await expect
    .poll(() => reportStatus(ownerToken, failedReportId), { timeout: 90_000 })
    .toBe("done");
  expect((await ownerAccount(ownerToken)).credits).toBe(before - 1);
});

test("the deleted files notice wraps inside the failed read on a phone", async ({
  page: adminPage,
}) => {
  await signInAdmin(adminPage);
  await adminPage.setViewportSize({ width: 320, height: 640 });
  await adminPage.route("**/admin/failed-reports", (route) =>
    route.fulfill({
      json: [
        {
          id: "deleted",
          createdAt: "2026-10-14T05:00:00.000Z",
          errorClass: "unexpected",
          failedSteps: [],
          canRetry: false,
        },
      ],
    }),
  );
  await adminPage.goto("/admin");
  const row = adminPage.getByTestId("admin-failed-deleted");
  const notice = row.getByText("Files deleted. The owner must upload the report again.");
  await expect(notice).toBeVisible();
  await expect(row.getByRole("button")).toHaveCount(0);
  expect(
    await notice.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return range.getClientRects().length;
    }),
  ).toBeGreaterThan(1);
  expect(
    await row.evaluate(
      (element) =>
        element.scrollWidth <= element.clientWidth &&
        element.getBoundingClientRect().right <= window.innerWidth,
    ),
  ).toBe(true);
});
