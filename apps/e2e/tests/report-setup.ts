import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { apiEnv, apiPort } from "../local-env";
import { runCommand } from "../run-command";

export const password = "e2e-Password-1";
export const sample = new URL("../../api/fixtures/golden/sample-2025.pdf", import.meta.url);

export function newEmail() {
  return `e2e-${randomUUID().slice(0, 18)}@example.com`;
}

export function grantCredits(email: string, credits: number) {
  runCommand(
    "pnpm",
    ["--filter", "@mediwise/api", "credits:grant", email, String(credits), "e2e"],
    {
      env: { ...process.env, ...apiEnv },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
}

export function accessToken(page: Page) {
  return page.evaluate(() => {
    const key = Object.keys(localStorage).find((name) => name.endsWith("-auth-token"));
    if (!key) throw new Error("Missing sign-in session");
    return (JSON.parse(localStorage.getItem(key) ?? "{}") as { access_token: string }).access_token;
  });
}

export async function signUp(page: Page, credits = 0, email = newEmail()) {
  await page.goto("/signup");
  await page.getByTestId("auth-email").fill(email);
  await page.getByTestId("auth-password").fill(password);
  await page.getByTestId("auth-consent-terms").check();
  await page.getByTestId("auth-consent-health_data").check();
  await page.getByTestId("auth-submit").click();
  await expect(page.getByTestId("profile-menu")).toBeVisible();
  if (credits) grantCredits(email, credits);
  return { email, token: await accessToken(page) };
}

export function callApi(method: string, path: string, token?: string, body?: object) {
  return fetch(`http://localhost:${apiPort}${path}`, {
    method,
    headers: {
      ...(token && { Authorization: `Bearer ${token}` }),
      ...(body && { "Content-Type": "application/json" }),
    },
    body: body && JSON.stringify(body),
  });
}

export async function createMember(
  page: Page,
  credits: number,
  profile: { name: string; dateOfBirth: string; sex: "male" | "female" },
) {
  const { token } = await signUp(page, credits);
  const response = await callApi("POST", "/profiles", token, {
    ...profile,
    ancestry: "unknown",
    relation: "parent",
    permissionConfirmed: true,
  });
  expect(response.status).toBe(201);
  const { id } = (await response.json()) as { id: string };
  expect(id).toMatch(/^[0-9a-f-]{36}$/);
  return { token, profileId: id };
}

export async function reportStatus(token: string, id: string) {
  const response = await callApi("GET", `/reports/${id}`, token);
  expect(response.status).toBe(200);
  return ((await response.json()) as { status: string }).status;
}

export function addReportReadTime() {
  const { timeout } = test.info();
  if (timeout > 0) test.setTimeout(timeout + 90_000);
}

export async function readReport(token: string, profileId: string, path = sample.pathname) {
  addReportReadTime();
  const pdf = await readFile(path);
  const mime = "application/pdf";
  const created = await callApi("POST", "/reports", token, {
    profileId,
    files: [{ name: basename(path), mime, size: pdf.length }],
  });
  expect(created.status).toBe(201);
  const { id, uploadUrls } = (await created.json()) as { id: string; uploadUrls: [string] };
  expect(id).toMatch(/^[0-9a-f-]{36}$/);
  const stored = await fetch(uploadUrls[0], {
    method: "PUT",
    headers: { "Content-Type": mime },
    body: pdf,
  });
  expect(stored.ok).toBe(true);
  const uploaded = await callApi("POST", `/reports/${id}/uploaded`, token);
  expect(uploaded.status).toBe(200);
  await expect.poll(() => reportStatus(token, id), { timeout: 90_000 }).toBe("done");
  return id;
}

export async function prepareChat(page: Page, previous: string[]) {
  const { token, profileId } = await createMember(page, 3, {
    name: "Chat Member",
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
