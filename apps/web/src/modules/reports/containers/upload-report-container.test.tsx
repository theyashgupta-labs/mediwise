/** @vitest-environment jsdom */
import { policyVersion } from "@mediwise/shared";
import { fireEvent, screen, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { messages } from "@/config/messages";
import { familyNetwork, renderApp, resetApp, selfProfile } from "@/test/render-app";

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
  const main = await screen.findByRole("main");
  const switcher = await within(main).findByTestId("profile-switcher-inline");
  await within(switcher).findByText(selfProfile.name);
}

function pickPdf() {
  const file = new File(["report"], "manual.pdf", { type: "application/pdf" });
  fireEvent.change(screen.getByTestId("upload-input"), { target: { files: [file] } });
}

test("a shared JPEG joins the selected files only after Add", async () => {
  Object.assign(URL, { createObjectURL: () => "blob:photo", revokeObjectURL: vi.fn() });
  await sharePhoto("jpeg");
  expect(await screen.findByText("photo.jpeg")).toBeTruthy();
  expect(screen.queryByRole("region", { name: upload.selected })).toBeNull();
  expect(screen.queryByText(upload.shared(1))).toBeNull();
  expect(screen.getByTestId("upload-submit").hasAttribute("disabled")).toBe(true);

  pickPdf();
  expect(screen.getByTestId("upload-submit").hasAttribute("disabled")).toBe(true);
  const selected = within(screen.getByRole("region", { name: upload.selected }));
  expect(selected.queryByText("photo.jpeg")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: upload.addShared }));
  expect(selected.getByText("manual.pdf")).toBeTruthy();
  expect(selected.getByText("photo.jpeg")).toBeTruthy();
  expect(screen.getByText(upload.shared(1))).toBeTruthy();
  expect(screen.queryByText(upload.sharedPrompt(1))).toBeNull();
  expect(screen.getByTestId("upload-submit").hasAttribute("disabled")).toBe(false);
});

test("Remove discards the share and keeps files picked by hand", async () => {
  await sharePhoto("jpeg");
  const remove = await screen.findByRole("button", { name: upload.removeShared });
  pickPdf();
  expect(screen.getByTestId("upload-submit").hasAttribute("disabled")).toBe(true);
  fireEvent.click(remove);
  expect(screen.getByText("manual.pdf")).toBeTruthy();
  expect(screen.queryByText("photo.jpeg")).toBeNull();
  expect(screen.queryByText(upload.sharedPrompt(1))).toBeNull();
  expect(screen.getByTestId("upload-submit").hasAttribute("disabled")).toBe(false);
  expect(screen.queryByText(upload.shared(1))).toBeNull();
});

test("a shared HEIC shows the format error only after Add", async () => {
  await sharePhoto("heic");
  const add = await screen.findByRole("button", { name: upload.addShared });
  expect(screen.queryByText(upload.errors.wrongType)).toBeNull();
  fireEvent.click(add);
  expect(await screen.findByText(upload.errors.wrongType)).toBeTruthy();
  expect(screen.queryByText(upload.shared(1))).toBeNull();
});
