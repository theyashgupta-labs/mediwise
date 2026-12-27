/** @vitest-environment jsdom */
import { QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { getT } from "@/common/hooks/use-locale";
import { reportsMessages } from "@/config/messages/reports";
import { queryClient } from "@/config/query-client";
import { fakeNetwork, memberProfile, resetApp, selfProfile } from "@/test/render-app";
import { useUploadReport } from "./use-upload-report";

afterEach(resetApp);

const id = "00000000-0000-4000-8000-000000000123";
const draft = { id, uploadUrls: ["https://storage.example/report.pdf"] };
const file = new File(["x"], "report.pdf", { type: "application/pdf" });
const input = { profileId: selfProfile.id, files: [file] };
const confirm = `POST /reports/${id}/uploaded`;
const retryConfirm = `${confirm}?profileId=${selfProfile.id}`;
const deletePath = `DELETE /reports/${id}`;
const remove = `${deletePath}?draft=true`;

function renderUpload() {
  return renderHook(() => useUploadReport().upload, {
    wrapper: ({ children }) =>
      createElement(QueryClientProvider, { client: queryClient }, children),
  });
}

function network(putStatus: number, handlers: Parameters<typeof fakeNetwork>[0] = {}) {
  vi.stubGlobal(
    "XMLHttpRequest",
    class {
      upload = {};
      status = putStatus;
      onload?: () => void;
      onerror?: () => void;
      abort = vi.fn();
      open = vi.fn();
      setRequestHeader = vi.fn();
      send() {
        if (this.status === 0) this.onerror?.();
        else this.onload?.();
      }
    },
  );
  const requests = fakeNetwork({
    "POST /reports": () => draft,
    [deletePath]: () => new Response(null, { status: 204 }),
    ...handlers,
  });
  return () => requests.map(({ method, path }) => `${method} ${path}`);
}

test("a failed file upload deletes the draft without confirming it", async () => {
  const requests = network(500);
  const { result } = renderUpload();
  await act(async () => {
    await expect(result.current.mutateAsync(input)).rejects.toThrow(
      reportsMessages(getT()).upload.errors.notUploaded(file.name),
    );
  });
  expect(requests()).toEqual(["POST /reports", remove]);
});

test("a 409 from confirmation deletes the draft and preserves the error", async () => {
  const title = "Some files did not finish uploading";
  const requests = network(200, {
    [confirm]: () => new Response(JSON.stringify({ title }), { status: 409 }),
  });
  const { result } = renderUpload();
  await act(async () => {
    await expect(result.current.mutateAsync(input)).rejects.toMatchObject({
      status: 409,
      message: title,
    });
  });
  expect(requests()).toEqual(["POST /reports", confirm, remove]);
});

test("a 422 from confirmation deletes the draft and preserves the error", async () => {
  const title = reportsMessages(getT()).upload.errors.wrongType;
  const requests = network(200, {
    [confirm]: () => new Response(JSON.stringify({ title }), { status: 422 }),
  });
  const { result } = renderUpload();
  await act(async () => {
    await expect(result.current.mutateAsync(input)).rejects.toMatchObject({
      status: 422,
      message: title,
    });
  });
  expect(requests()).toEqual(["POST /reports", confirm, remove]);
});

test("the next upload retries a failed offline deletion even after a remount", async () => {
  const first = network(0, {
    [deletePath]: () => {
      throw new TypeError("Offline");
    },
  });
  const upload = renderUpload();
  await act(async () => {
    await expect(upload.result.current.mutateAsync(input)).rejects.toThrow(
      reportsMessages(getT()).upload.errors.offline(file.name),
    );
  });
  upload.unmount();

  const nextId = "00000000-0000-4000-8000-000000000124";
  const nextConfirm = `POST /reports/${nextId}/uploaded`;
  const next = network(200, {
    "POST /reports": () => ({ ...draft, id: nextId }),
    [nextConfirm]: () => ({ id: nextId, status: "queued" }),
  });
  const { result } = renderUpload();
  await act(async () => {
    await expect(result.current.mutateAsync(input)).resolves.toBe(nextId);
  });
  expect(first()).toEqual(["POST /reports", remove]);
  expect(next()).toEqual([remove, "POST /reports", nextConfirm]);
});

test("a stalled deletion releases the upload error within ten seconds and retries on the next upload", async () => {
  const first = network(500, {
    [deletePath]: () => new Promise<Response>(() => {}),
  });
  const { result } = renderUpload();
  vi.useFakeTimers();
  await act(async () => {
    const outcome = result.current.mutateAsync(input).catch((error: unknown) => error);
    await vi.waitFor(() => expect(first()).toEqual(["POST /reports", remove]));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await Promise.race([outcome, "still pending"])).toEqual(
      new Error(reportsMessages(getT()).upload.errors.notUploaded(file.name)),
    );
  });
  vi.runOnlyPendingTimers();
  vi.useRealTimers();

  const nextId = "00000000-0000-4000-8000-000000000125";
  const nextConfirm = `POST /reports/${nextId}/uploaded`;
  const next = network(200, {
    "POST /reports": () => ({ ...draft, id: nextId }),
    [nextConfirm]: () => ({ id: nextId, status: "queued" }),
  });
  await act(async () => {
    await expect(result.current.mutateAsync(input)).resolves.toBe(nextId);
  });
  expect(next()).toEqual([remove, "POST /reports", nextConfirm]);
});

test("a 403 from confirmation deletes the draft and preserves the error", async () => {
  const title = "Permission denied";
  const requests = network(200, {
    [confirm]: () => new Response(JSON.stringify({ title }), { status: 403 }),
  });
  const { result } = renderUpload();
  await act(async () => {
    await expect(result.current.mutateAsync(input)).rejects.toMatchObject({
      status: 403,
      message: title,
    });
  });
  expect(requests()).toEqual(["POST /reports", confirm, remove]);
});

test("a 500 from confirmation leaves the report in place", async () => {
  const requests = network(200, {
    [confirm]: () => new Response(null, { status: 500 }),
  });
  const { result } = renderUpload();
  await act(async () => {
    await expect(result.current.mutateAsync(input)).rejects.toMatchObject({ status: 500 });
  });
  expect(requests()).toEqual(["POST /reports", confirm]);
});

test.each([
  { failure: "a network error", profile: selfProfile },
  { failure: "a network error", profile: memberProfile },
  ...[500, 503, 401, 429].map((failure) => ({ failure, profile: selfProfile })),
])(
  "retrying after $failure on the $profile.relation profile confirms the original report",
  async ({ failure, profile }) => {
    const initial = network(200, {
      [confirm]: () => {
        if (typeof failure === "number") return new Response(null, { status: failure });
        throw new TypeError("Offline");
      },
    });
    const { result } = renderUpload();
    await act(async () => {
      const first = result.current.mutateAsync(input);
      if (typeof failure === "number") {
        await expect(first).rejects.toMatchObject({ status: failure });
      } else {
        await expect(first).rejects.toThrow(getT().common.requestFailed);
      }
    });
    expect(initial()).toEqual(["POST /reports", confirm]);

    const nextId = "00000000-0000-4000-8000-000000000126";
    const retry = network(200, {
      "POST /reports": () => ({ ...draft, id: nextId }),
      [confirm]: () => ({ id, status: "queued" }),
      [`POST /reports/${nextId}/uploaded`]: () => ({ id: nextId, status: "queued" }),
    });
    await act(async () => {
      const reportId = await result.current.mutateAsync({ profileId: profile.id, files: [file] });
      expect(retry()).toEqual([`${confirm}?profileId=${profile.id}`]);
      expect(reportId).toBe(id);
    });
  },
);

const replacementId = "00000000-0000-4000-8000-000000000127";
const replacementConfirm = `POST /reports/${replacementId}/uploaded`;

function replacementNetwork(handlers: Parameters<typeof fakeNetwork>[0] = {}) {
  return network(200, {
    "POST /reports": () => ({ ...draft, id: replacementId }),
    [replacementConfirm]: () => ({ id: replacementId, status: "queued" }),
    ...handlers,
  });
}

async function failedConfirmation() {
  network(200, { [confirm]: () => new Response(null, { status: 500 }) });
  const { result } = renderHook(useUploadReport, {
    wrapper: ({ children }) =>
      createElement(QueryClientProvider, { client: queryClient }, children),
  });
  await act(async () => {
    await expect(result.current.upload.mutateAsync(input)).rejects.toMatchObject({ status: 500 });
  });
  return result;
}

test.each(["processing", "done", "failed"])(
  "a retry returns the original id for a %s report and completes the upload",
  async (status) => {
    const result = await failedConfirmation();
    const requests = replacementNetwork({ [confirm]: () => ({ id, status }) });
    await act(async () => {
      await expect(result.current.upload.mutateAsync(input)).resolves.toBe(id);
    });
    expect(requests()).toEqual([retryConfirm]);
    await act(async () => {
      await expect(result.current.upload.mutateAsync(input)).resolves.toBe(replacementId);
    });
    expect(requests()).toEqual([retryConfirm, "POST /reports", replacementConfirm]);
  },
);

test("repeated confirmation attempts keep the files at full progress", async () => {
  const result = await failedConfirmation();
  const retry = network(500, { [confirm]: () => new Response(null, { status: 503 }) });
  await act(async () => {
    await expect(result.current.upload.mutateAsync(input)).rejects.toMatchObject({ status: 503 });
  });
  expect(retry()).toEqual([retryConfirm]);

  let finish: () => void;
  const response = new Promise<Response>((resolve) => {
    finish = () => resolve(Response.json({ id, status: "queued" }));
  });
  const again = network(500, { [confirm]: () => response });
  let attempt: Promise<string>;
  await act(async () => {
    attempt = result.current.upload.mutateAsync(input);
    await vi.waitFor(() => expect(again()).toEqual([retryConfirm]));
  });
  expect(result.current.progress).toEqual([1]);
  await act(async () => {
    finish();
    await expect(attempt).resolves.toBe(id);
  });
});

test("a retry creates a new report when confirmation returns 404", async () => {
  const result = await failedConfirmation();
  const requests = replacementNetwork({ [confirm]: () => new Response(null, { status: 404 }) });
  await act(async () => {
    await expect(result.current.upload.mutateAsync(input)).resolves.toBe(replacementId);
  });
  expect(requests()).toEqual([retryConfirm, "POST /reports", replacementConfirm]);
});

test("a 409 on retry deletes the draft before creating a new report", async () => {
  const result = await failedConfirmation();
  const requests = replacementNetwork({ [confirm]: () => new Response(null, { status: 409 }) });
  await act(async () => {
    await expect(result.current.upload.mutateAsync(input)).resolves.toBe(replacementId);
  });
  expect(requests()).toEqual([retryConfirm, remove, "POST /reports", replacementConfirm]);
});

test.each([403, 422])(
  "a %i on retry deletes the draft and lets the next upload start again",
  async (status) => {
    const result = await failedConfirmation();
    const requests = replacementNetwork({ [confirm]: () => new Response(null, { status }) });
    await act(async () => {
      await expect(result.current.upload.mutateAsync(input)).rejects.toMatchObject({ status });
    });
    expect(requests()).toEqual([retryConfirm, remove]);
    await act(async () => {
      await expect(result.current.upload.mutateAsync(input)).resolves.toBe(replacementId);
    });
    expect(requests()).toEqual([retryConfirm, remove, "POST /reports", replacementConfirm]);
  },
);

test.each([204, 404, 409, 500])(
  "a new selection starts a fresh upload after draft cleanup returns %i",
  async (status) => {
    const result = await failedConfirmation();
    const requests = replacementNetwork({
      [deletePath]: () => new Response(null, { status }),
    });
    const files = [new File(["x"], file.name, { type: file.type })];
    act(() => result.current.upload.reset());
    await act(async () => {
      const next = result.current.upload.mutateAsync({ ...input, files });
      await expect(next).resolves.toBe(replacementId);
    });
    expect(requests()).toEqual([remove, "POST /reports", replacementConfirm]);

    const later = network(200, { [confirm]: () => ({ id, status: "queued" }) });
    await act(async () => {
      await expect(result.current.upload.mutateAsync(input)).resolves.toBe(id);
    });
    expect(later()).toEqual(["POST /reports", confirm]);
  },
);

test("a changed selection waits at most ten seconds for draft cleanup", async () => {
  const result = await failedConfirmation();
  const requests = replacementNetwork({
    [deletePath]: () => new Promise<Response>(() => {}),
  });
  const files = [new File(["y"], "next.pdf", { type: file.type })];
  vi.useFakeTimers();
  await act(async () => {
    const next = result.current.upload.mutateAsync({ ...input, files });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(requests()).toEqual([remove]);
    await vi.advanceTimersByTimeAsync(10);
    expect(requests()).toEqual([remove, "POST /reports", replacementConfirm]);
    await expect(next).resolves.toBe(replacementId);
  });
});

async function failedReplacement(status: "queued" | "draft") {
  const result = await failedConfirmation();
  const requests = network(200, {
    [deletePath]: () => new Response(null, { status: status === "draft" ? 204 : 409 }),
    "POST /reports": () => {
      if (status === "queued") return new Response(null, { status: 402 });
      throw new TypeError("Offline");
    },
  });
  const extra = new File(["y"], "extra.pdf", { type: file.type });
  act(() => result.current.upload.reset());
  await act(async () => {
    const next = result.current.upload.mutateAsync({ ...input, files: [file, extra] });
    if (status === "queued") {
      await expect(next).rejects.toMatchObject({ status: 402 });
    } else {
      await expect(next).rejects.toThrow(getT().common.requestFailed);
    }
  });
  expect(requests()).toEqual([remove, "POST /reports"]);
  act(() => result.current.upload.reset());
  return result;
}

test("returning to the original files after a 402 confirms only the queued report", async () => {
  const result = await failedReplacement("queued");
  const retry = network(500, { [confirm]: () => ({ id, status: "queued" }) });
  await act(async () => {
    await expect(result.current.upload.mutateAsync(input)).resolves.toBe(id);
  });
  expect(retry()).toEqual([retryConfirm]);
});

test("the original files get a new report after the deleted draft returns 404", async () => {
  const result = await failedReplacement("draft");
  const retry = replacementNetwork({ [confirm]: () => new Response(null, { status: 404 }) });
  await act(async () => {
    await expect(result.current.upload.mutateAsync(input)).resolves.toBe(replacementId);
  });
  expect(retry()).toEqual([retryConfirm, "POST /reports", replacementConfirm]);
});

test("a 409 ends draft cleanup after a failed file upload", async () => {
  const first = network(500, { [deletePath]: () => new Response(null, { status: 409 }) });
  const { result } = renderUpload();
  await act(async () => {
    await expect(result.current.mutateAsync(input)).rejects.toThrow();
  });
  expect(first()).toEqual(["POST /reports", remove]);
  const next = replacementNetwork();
  await act(async () => {
    await expect(result.current.mutateAsync(input)).resolves.toBe(replacementId);
  });
  expect(next()).toEqual(["POST /reports", replacementConfirm]);
});

test("a successful upload returns the report id without deleting the report", async () => {
  const requests = network(200, {
    [confirm]: () => ({ id, status: "queued" }),
  });
  const { result } = renderUpload();
  await act(async () => {
    await expect(result.current.mutateAsync(input)).resolves.toBe(id);
  });
  expect(requests()).toEqual(["POST /reports", confirm]);
});

async function failedPhotoUpload() {
  const files = ["first.jpg", "second.jpg"].map(
    (name) => new File(["photo"], name, { type: "image/jpeg" }),
  );
  const uploads: {
    fail: () => void;
    progress: (loaded: number) => void;
    aborted: () => boolean;
  }[] = [];
  let selected = files;
  fakeNetwork({
    "POST /reports": () => ({
      id,
      uploadUrls: selected.map((photo) => `https://storage.example/${photo.name}`),
    }),
    [deletePath]: () => new Response(null, { status: 204 }),
  });
  vi.stubGlobal(
    "XMLHttpRequest",
    class {
      upload: { onprogress?: (event: ProgressEvent) => void } = {};
      onerror?: () => void;
      onabort?: () => void;
      open = vi.fn();
      setRequestHeader = vi.fn();
      abort = vi.fn(() => this.onabort?.());
      send() {
        const { onprogress } = this.upload;
        if (!onprogress) throw new Error("Missing upload progress handler");
        uploads.push({
          fail: () => this.onerror?.(),
          progress: (loaded) =>
            onprogress(new ProgressEvent("progress", { lengthComputable: true, loaded, total: 4 })),
          aborted: () => this.abort.mock.calls.length > 0,
        });
      }
    },
  );
  const { result } = renderHook(useUploadReport, {
    wrapper: ({ children }) =>
      createElement(QueryClientProvider, { client: queryClient }, children),
  });
  await act(async () => {
    const attempt = result.current.upload.mutateAsync({ ...input, files });
    await vi.waitFor(() => expect(uploads).toHaveLength(2));
    uploads[0]?.fail();
    await expect(attempt).rejects.toThrow(
      reportsMessages(getT()).upload.errors.offline("first.jpg"),
    );
  });
  const second = uploads[1];
  if (!second) throw new Error("Missing second upload");

  async function retry(count: number) {
    selected = files.slice(0, count);
    await act(async () => {
      if (count < files.length) result.current.upload.reset();
      result.current.upload.mutate({ ...input, files: selected });
      await vi.waitFor(() => expect(uploads).toHaveLength(2 + count));
      uploads[2]?.progress(1);
      uploads[3]?.progress(2);
    });
  }

  return { result, second, retry };
}

test("late progress from a removed photo does not crash a one-photo retry", async () => {
  const { result, second, retry } = await failedPhotoUpload();
  await retry(1);
  expect(result.current.progress).toEqual([0.25]);
  act(() => second.progress(3));
  expect(result.current.progress).toEqual([0.25]);
});

test("late progress from a failed attempt leaves both retry fractions unchanged", async () => {
  const { result, second, retry } = await failedPhotoUpload();
  await retry(2);
  expect(result.current.progress).toEqual([0.25, 0.5]);
  act(() => second.progress(3));
  expect(result.current.progress).toEqual([0.25, 0.5]);
});

test("a failed photo upload aborts the other open upload", async () => {
  const { second } = await failedPhotoUpload();
  expect(second.aborted()).toBe(true);
});
