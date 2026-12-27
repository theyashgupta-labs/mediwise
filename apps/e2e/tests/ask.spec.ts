import { expect, type Locator, type Page, type Request, test } from "@playwright/test";
import { apiPort } from "../local-env";
import { callApi, createMember, readReport, sample, signUp } from "./report-setup";

const member = "Ask Member";

async function prepareChat(page: Page, previous: string[]) {
  const { token, profileId } = await createMember(page, 3, {
    name: member,
    dateOfBirth: "1965-04-12",
    sex: "male",
  });
  const reportId = await readReport(token, profileId);
  for (const question of previous) {
    const reply = await callApi("POST", `/profiles/${profileId}/questions`, token, {
      question,
      reportId,
    });
    expect(reply.status).toBe(201);
  }
  const account = await callApi("GET", "/me", token);
  expect(account.status).toBe(200);
  expect(await account.json()).toMatchObject({ credits: 2, questionsLeft: 5 - previous.length });
  await page.evaluate((id) => localStorage.setItem("activeProfileId", id), profileId);
  return reportId;
}

async function expectReply(reportId: string, scope: Page | Locator, question: string) {
  const item = scope.getByTestId("assistant-item").filter({ hasText: question });
  const answer = item.getByTestId("assistant-answer");
  await expect(answer).toContainText("Your first report is in MediWise.");
  const chip = answer.getByTestId("assistant-chip");
  await expect(chip).toHaveAttribute("href", `/reports/${reportId}`);
}

/** Sends one question from the Ask page and waits for its stored answer. */
async function ask(page: Page, question: string) {
  const items = page.getByTestId("assistant-item");
  const before = await items.count();
  await page.getByTestId("assistant-input").fill(question);
  await page.getByTestId("assistant-send").click();
  await expect(items).toHaveCount(before + 1, { timeout: 30_000 });
}

test("a new user with three credits reads one report for a family member", async ({ page }) => {
  test.setTimeout(150_000);
  await signUp(page, 3);

  await page.goto("/profiles");
  await page.getByTestId("profile-add").click();
  await page.getByTestId("profile-name").fill(member);
  await page.getByTestId("profile-relation").click();
  await page.getByTestId("profile-relation-parent").click();
  await page.getByTestId("profile-dob").fill("1965-04-12");
  await page.getByTestId("profile-sex").click();
  await page.getByTestId("profile-sex-male").click();
  await page.getByTestId("profile-ancestry").click();
  await page.getByTestId("profile-ancestry-unknown").click();
  await page.getByTestId("profile-permission").check();
  await page.getByTestId("profile-submit").click();
  await expect(page.getByTestId("profile-card").filter({ hasText: member })).toBeVisible();

  await page.goto("/reports/upload");
  const switcher = page.locator("main").getByTestId("profile-switcher-inline");
  await switcher.click();
  await page.getByTestId("profile-option").filter({ hasText: member }).click();
  await expect(switcher).toContainText(member);
  await page.getByTestId("upload-input").setInputFiles(sample.pathname);
  await page.getByTestId("upload-submit").click();
  await expect(page).toHaveURL(/\/reports\/[0-9a-f-]{36}$/);
  await expect(page.getByTestId("report-done")).toBeVisible({ timeout: 90_000 });
});

test("asking from the report page gives an answer with a chip, and back from the chip keeps the chat", async ({
  page,
}) => {
  const reportId = await prepareChat(page, []);
  await page.goto(`/reports/${reportId}`);
  await page.getByTestId("report-ask-link").click();
  await expect(page).toHaveURL(new RegExp(`/ask\\?report=${reportId}$`));

  const question = "Which reports do I have?";
  await ask(page, question);
  await expectReply(reportId, page, question);
  const answer = page.getByTestId("assistant-item").last();
  await expect(answer.getByTestId("assistant-answer")).toBeVisible();
  const chip = answer.getByTestId("assistant-chip").first();
  await expect(chip).toBeVisible();

  await chip.click();
  await expect(page).toHaveURL(new RegExp(`/reports/${reportId}`));
  await expect(page.getByTestId("report-done")).toBeVisible();
  await page.goBack();

  await expect(page).toHaveURL(/\/ask/);
  await expect(page.getByTestId("assistant-item")).toHaveCount(1);
  await expectReply(reportId, page, question);
  await expect(
    page.getByTestId("assistant-item").last().getByTestId("assistant-chip"),
  ).toBeVisible();
});

/** Sends one question with a double click on Send and two Enter presses, and returns how many requests went out. */
async function doubleSend(
  page: Page,
  reportId: string,
  question: string,
  scope: Page | Locator = page,
) {
  const sent: string[] = [];
  const count = (request: Request) => {
    if (request.method() === "POST" && request.url().endsWith("/questions")) sent.push(question);
  };
  const items = scope.getByTestId("assistant-item");
  const before = await items.count();
  const input = scope.getByTestId("assistant-input");
  await input.fill(question);
  page.on("request", count);
  await scope.getByTestId("assistant-send").dblclick();
  await input.press("Enter");
  await input.press("Enter");
  await expect(items).toHaveCount(before + 1, { timeout: 30_000 });
  await expectReply(reportId, scope, question);
  page.off("request", count);
  return sent.length;
}

test("a double click on Send and two Enter presses send one question, on the Ask page and in the widget", async ({
  page,
}) => {
  const reportId = await prepareChat(page, ["Which reports do I have?"]);
  await page.goto(`/ask?report=${reportId}`);
  await expect(page.getByTestId("assistant-item")).toHaveCount(1);
  expect(await doubleSend(page, reportId, "Which reports do I have now?")).toBe(1);

  await page.goto(`/reports/${reportId}`);
  await page.getByTestId("ask-launcher").click();
  const panel = page.getByTestId("ask-panel");
  await expect(panel.getByTestId("assistant-item")).toHaveCount(2);
  expect(await doubleSend(page, reportId, "How many reports do I have?", panel)).toBe(1);

  await page.goto("/ask");
  await expect(page.getByTestId("assistant-item")).toHaveCount(3);
});

test("with no questions left, one tap on Use 1 credit debits exactly one credit", async ({
  page,
}) => {
  await prepareChat(page, [
    "Which reports do I have?",
    "Which reports do I have now?",
    "How many reports do I have?",
  ]);
  await page.goto("/ask");
  await expect(page.getByTestId("assistant-item")).toHaveCount(3);
  for (let left = 2; left > 0; left--) await ask(page, `Question ${left}?`);
  await expect(page.getByTestId("assistant-use-credit")).toBeVisible();

  await page.goto("/credits");
  await expect(page.getByTestId("credits-balance")).toHaveText(/\b2\b/);
  await page.goBack();

  const purchased = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      response.request().method() === "POST" &&
      url.port === String(apiPort) &&
      url.pathname === "/me/question-packs"
    );
  });
  await page.getByTestId("assistant-use-credit").click();
  const pack = await purchased;
  expect(pack.status()).toBe(201);
  expect(await pack.json()).toMatchObject({ credits: 1, questionsLeft: 20 });
  await expect(page.getByTestId("assistant-out")).toHaveCount(0);
  await expect(page.getByTestId("assistant-input")).toBeEnabled();

  await page.goto("/credits");
  await expect(page.getByTestId("credits-balance")).toHaveText(/\b1\b/);
});
