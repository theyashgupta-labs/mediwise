/** @vitest-environment jsdom */
import { policyVersion } from "@mediwise/shared";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { messages } from "@/test/messages";
import {
  familyNetwork,
  memberProfile,
  never,
  problem,
  renderApp,
  resetApp,
  selfProfile,
} from "@/test/render-app";

const forget = vi.hoisted(() => vi.fn<() => void>());

vi.mock("@/lib/supabase", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/supabase")>();
  const { auth } = original.supabase;
  forget.mockImplementation(auth.forgetRefreshFailure.bind(auth));
  auth.forgetRefreshFailure = forget;
  return original;
});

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

async function sharePhoto(type: string) {
  await shareFiles(new File(["photo"], `photo.${type}`, { type: `image/${type}` }));
  const main = await screen.findByRole("main");
  const switcher = await within(main).findByTestId("profile-switcher-inline");
  await within(switcher).findByText(selfProfile.name);
}

function pickPdf() {
  const file = new File(["report"], "manual.pdf", { type: "application/pdf" });
  fireEvent.change(screen.getByTestId("upload-input"), { target: { files: [file] } });
}

test("removing the only file focuses the file input", async () => {
  familyNetwork({
    "GET /me/consents": () => ({ policyVersion, consents: [], missing: [] }),
  });
  await renderApp("/reports/upload");
  await screen.findByTestId("upload-input");
  pickPdf();
  await userEvent.click(screen.getByRole("button", { name: upload.remove("manual.pdf") }));
  expect(screen.queryByRole("region", { name: upload.selected })).toBeNull();
  expect(document.activeElement).toBe(screen.getByTestId("upload-input"));
});

test("Upload creates a new report for the profile selected on retry", async () => {
  const id = "00000000-0000-4000-8000-000000000123";
  const nextId = "00000000-0000-4000-8000-000000000124";
  const uploadUrls = ["https://storage.example/manual.pdf"];
  const requests = familyNetwork({
    "GET /me/consents": () => ({ policyVersion, consents: [], missing: [] }),
    "POST /reports": vi
      .fn(() => ({ id: nextId, uploadUrls }))
      .mockReturnValueOnce({ id, uploadUrls }),
    [`POST /reports/${id}/uploaded`]: () => problem(503, "Confirmation unavailable"),
    [`DELETE /reports/${id}/draft`]: () => problem(404),
    [`GET /reports/${id}`]: () => ({ id, status: "draft" }),
    [`DELETE /reports/${id}`]: () => new Response(null, { status: 204 }),
    [`POST /reports/${nextId}/uploaded`]: () => ({
      id: nextId,
      status: "queued",
      profileId: memberProfile.id,
    }),
    [`GET /reports/${nextId}`]: never,
  });
  vi.stubGlobal(
    "XMLHttpRequest",
    class {
      upload = {};
      status = 200;
      open = vi.fn();
      setRequestHeader = vi.fn();
      onload?: () => void;
      send() {
        this.onload?.();
      }
    },
  );
  await renderApp("/reports/upload");
  const main = await screen.findByRole("main");
  const switcher = await within(main).findByTestId("profile-switcher-inline");
  await within(switcher).findByText(selfProfile.name);
  pickPdf();
  fireEvent.click(screen.getByTestId("upload-submit"));
  await screen.findByText("Confirmation unavailable");

  await userEvent.click(switcher);
  await userEvent.click(await screen.findByRole("menuitemradio", { name: /Ravi Rao/ }));
  await within(switcher).findByText(memberProfile.name);
  fireEvent.click(screen.getByTestId("upload-submit"));
  await waitFor(() => expect(window.location.pathname).toBe(`/reports/${nextId}`));
  const uploadRequests = requests.filter(
    ({ method, path }) => method === "POST" || method === "DELETE" || path === `/reports/${id}`,
  );
  expect(uploadRequests).toMatchObject([
    { method: "POST", path: "/reports", body: { profileId: selfProfile.id } },
    { method: "POST", path: `/reports/${id}/uploaded` },
    { method: "POST", path: `/reports/${id}/uploaded` },
    { method: "DELETE", path: `/reports/${id}/draft?keep=1` },
    { method: "GET", path: `/reports/${id}` },
    { method: "DELETE", path: `/reports/${id}` },
    { method: "POST", path: "/reports", body: { profileId: memberProfile.id } },
    { method: "POST", path: `/reports/${nextId}/uploaded` },
  ]);
});

test("Upload retries a failed create with the selected file only when pressed again", async () => {
  const create = vi.fn(() => problem(503, "Upload unavailable"));
  const requests = familyNetwork({
    "GET /me/consents": () => ({ policyVersion, consents: [], missing: [] }),
    "POST /reports": create,
  });
  await renderApp("/reports/upload");
  const switcher = await screen.findByTestId("profile-switcher-inline");
  await within(switcher).findByText(selfProfile.name);
  pickPdf();
  const submit = screen.getByTestId("upload-submit");
  fireEvent.click(submit);
  expect(await screen.findByText("Upload unavailable")).toBeTruthy();
  const selected = within(screen.getByRole("region", { name: upload.selected }));
  expect(selected.getByText("manual.pdf")).toBeTruthy();
  expect(submit.hasAttribute("disabled")).toBe(false);
  expect(create).toHaveBeenCalledOnce();

  forget.mockClear();
  const retry = vi.fn(() => problem(503, "Still unavailable"));
  create.mockImplementationOnce(retry);
  fireEvent.click(submit);
  expect(await screen.findByText("Still unavailable")).toBeTruthy();
  const bodies = requests
    .filter(({ method, path }) => method === "POST" && path === "/reports")
    .map(({ body }) => body);
  const body = {
    profileId: selfProfile.id,
    files: [{ name: "manual.pdf", mime: "application/pdf", size: 6 }],
  };
  expect(bodies).toEqual([body, body]);
  expect(forget).toHaveBeenCalledOnce();
  expect(forget).toHaveBeenCalledBefore(retry);
});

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

test("a mixed share warns and prompts only for the readable file", async () => {
  const empty = new File([], "missing.pdf", { type: "application/octet-stream" });
  const report = new File(["sample"], "sample.pdf", { type: "application/pdf" });
  await shareFiles(empty, report);
  expect((await screen.findByRole("alert")).textContent).toBe(upload.errors.unreadable);
  expect(screen.getByRole("heading", { name: upload.sharedPrompt(1) })).toBeTruthy();
  expect(screen.getByText(report.name)).toBeTruthy();
  expect(screen.queryByText(empty.name)).toBeNull();
  expect(screen.queryByLabelText(upload.selected)).toBeNull();
  expect(screen.getByTestId("upload-submit").hasAttribute("disabled")).toBe(true);
});

test("an empty mobile file warns without blocking the readable file", async () => {
  const empty = new File([], "missing.pdf", { type: "application/octet-stream" });
  const report = new File(["sample"], "sample.pdf", { type: "application/pdf" });
  await shareFiles(empty, report);
  fireEvent.click(await screen.findByRole("button", { name: upload.addShared }));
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
  fireEvent.click(await screen.findByRole("button", { name: upload.addShared }));
  expect(await screen.findByText(upload.errors.wrongType)).toBeTruthy();
  expect(screen.queryByText(upload.shared(1))).toBeNull();
});

test("a shared JPEG shows the upload instructions", async () => {
  Object.assign(URL, { createObjectURL: () => "blob:photo", revokeObjectURL: vi.fn() });
  await shareFiles(new File(["photo"], "photo.jpeg", { type: "image/jpeg" }));
  fireEvent.click(await screen.findByRole("button", { name: upload.addShared }));
  expect(await screen.findByText(upload.shared(1))).toBeTruthy();
});

test("retrying a profile error clears the refresh failure before loading profiles", async () => {
  familyNetwork({
    "GET /profiles": () => problem(500),
    "GET /me/consents": () => ({ policyVersion, consents: [], missing: [] }),
  });
  await renderApp("/reports/upload");
  expect(await screen.findByText(messages.en.profiles.page.loadError)).toBeTruthy();
  const heading = screen.getByRole("heading", { level: 1 });
  expect(heading.textContent).toBe(messages.en.reports.upload.title);
  const retry = screen.getByRole("button", { name: messages.en.common.retry });
  const profiles = vi.fn(() => [selfProfile]);
  familyNetwork({
    "GET /profiles": profiles,
    "GET /me/consents": () => ({ policyVersion, consents: [], missing: [] }),
  });
  forget.mockClear();
  fireEvent.click(retry);
  await screen.findByTestId("upload-input");
  expect(forget).toHaveBeenCalledOnce();
  expect(forget).toHaveBeenCalledBefore(profiles);
});
