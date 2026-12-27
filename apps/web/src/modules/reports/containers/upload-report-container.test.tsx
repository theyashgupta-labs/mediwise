/** @vitest-environment jsdom */
import { policyVersion } from "@mediwise/shared";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { messages } from "@/test/messages";
import { familyNetwork, renderApp, resetApp } from "@/test/render-app";

const upload = messages.en.reports.upload;

afterEach(resetApp);

async function openShare(match: () => Promise<unknown>, locale: "en" | "hi" = "en") {
  familyNetwork({
    "GET /me/consents": () => ({ policyVersion, consents: [], missing: [] }),
  });
  let stored = true;
  vi.stubGlobal("caches", {
    match: async () => (stored ? match() : undefined),
    delete: async () => {
      const existed = stored;
      stored = false;
      return existed;
    },
  });
  await renderApp("/reports/upload?shared=1", { locale });
}

async function shareFiles(...files: File[]) {
  const form = new FormData();
  form.set("sharedAt", String(Date.now()));
  for (const file of files) form.append("files", file);
  await openShare(async () => ({ formData: async () => form }));
}

test.each(["cache", "form"])("a failed %s read warns and clears shared", async (failure) => {
  await openShare(async () => {
    if (failure === "cache") throw new Error("Unavailable");
    return new Response("invalid");
  });
  expect((await screen.findByRole("alert")).textContent).toBe(upload.errors.unreadable);
  await waitFor(() => expect(window.location.search).toBe(""));
});

test("an unreadable share shows the Hindi warning in Hindi", async () => {
  await openShare(async () => new Response("invalid"), "hi");
  expect(await screen.findByText(messages.hi.reports.upload.errors.unreadable)).toBeTruthy();
});

test("an empty mobile file warns without blocking the readable file", async () => {
  const empty = new File([], "missing.pdf", { type: "application/octet-stream" });
  const report = new File(["sample"], "sample.pdf", { type: "application/pdf" });
  await shareFiles(empty, report);
  expect((await screen.findByRole("alert")).textContent).toBe(upload.errors.unreadable);
  expect(screen.getByText(upload.shared(1))).toBeTruthy();
  expect(screen.getByText(report.name)).toBeTruthy();
  expect(screen.queryByText(empty.name)).toBeNull();
  const submit = screen.getByTestId("upload-submit");
  await waitFor(() => expect(submit.hasAttribute("disabled")).toBe(false));
  fireEvent.change(screen.getByTestId("upload-input"), {
    target: { files: [new File(["sample"], "retry.pdf", { type: "application/pdf" })] },
  });
  expect(screen.getByText("retry.pdf")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByText(upload.shared(1))).toBeTruthy();
});

test("adding a file clears the warning without counting an empty share", async () => {
  await shareFiles(new File([], "empty.pdf", { type: "application/pdf" }));
  expect(await screen.findByText(upload.errors.unreadable)).toBeTruthy();
  expect(screen.queryByLabelText(upload.selected)).toBeNull();
  fireEvent.change(screen.getByTestId("upload-input"), {
    target: { files: [new File(["sample"], "retry.pdf", { type: "application/pdf" })] },
  });
  expect(screen.getByText("retry.pdf")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByText(upload.shared(1))).toBeNull();
  expect(screen.queryByText(upload.shared(0))).toBeNull();
});

test("a shared HEIC shows the format error without the upload instructions", async () => {
  await shareFiles(new File(["photo"], "photo.heic", { type: "image/heic" }));
  expect(await screen.findByText(upload.errors.wrongType)).toBeTruthy();
  expect(screen.queryByText(upload.shared(1))).toBeNull();
});

test("a shared JPEG shows the upload instructions", async () => {
  Object.assign(URL, { createObjectURL: () => "blob:photo", revokeObjectURL: vi.fn() });
  await shareFiles(new File(["photo"], "photo.jpeg", { type: "image/jpeg" }));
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
