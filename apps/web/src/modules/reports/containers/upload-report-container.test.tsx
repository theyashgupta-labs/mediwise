/** @vitest-environment jsdom */
import { policyVersion } from "@mediwise/shared";
import { screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { messages } from "@/config/messages";
import { familyNetwork, renderApp, resetApp } from "@/test/render-app";

const upload = messages.en.reports.upload;

afterEach(resetApp);

async function sharePhoto(type: string) {
  familyNetwork({
    "GET /me/consents": () => ({ policyVersion, consents: [], missing: [] }),
  });
  const form = new FormData();
  form.set("sharedAt", String(Date.now()));
  form.append("files", new File(["photo"], `photo.${type}`, { type: `image/${type}` }));
  vi.stubGlobal("caches", {
    match: async () => ({ formData: async () => form }),
    delete: async () => true,
  });
  await renderApp("/reports/upload?shared=1");
}

test("a shared HEIC shows the format error without the upload instructions", async () => {
  await sharePhoto("heic");
  expect(await screen.findByText(upload.errors.wrongType)).toBeTruthy();
  expect(screen.queryByText(upload.shared(1))).toBeNull();
});

test("a shared JPEG shows the upload instructions", async () => {
  Object.assign(URL, { createObjectURL: () => "blob:photo", revokeObjectURL: vi.fn() });
  await sharePhoto("jpeg");
  expect(await screen.findByText(upload.shared(1))).toBeTruthy();
});

test("a failed profile request offers a retry on /reports/upload", async () => {
  familyNetwork({ "GET /profiles": () => new Response(null, { status: 500 }) });
  await renderApp("/reports/upload");
  expect(await screen.findByText(messages.en.profiles.page.loadError)).toBeTruthy();
  const heading = screen.getByRole("heading", { level: 1 });
  expect(heading.textContent).toBe(messages.en.reports.upload.title);
  expect(screen.getByRole("button", { name: messages.en.common.retry })).toBeTruthy();
});
