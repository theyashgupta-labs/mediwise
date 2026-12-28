/** @vitest-environment jsdom */
import { QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import { Hono } from "hono";
import { createElement } from "react";
import { toast } from "sonner";
import { afterEach, expect, test, vi } from "vitest";
import { getT } from "@/common/hooks/use-locale";
import { startNewAccount } from "@/common/utils/account-generation";
import { reportsMessages } from "@/config/messages/reports";
import { queryClient } from "@/config/query-client";
import {
  fakeNetwork,
  memberProfile,
  never,
  problem,
  resetApp,
  selfProfile,
} from "@/test/render-app";
import { useUploadReport } from "./use-upload-report";

afterEach(resetApp);

const id = "00000000-0000-4000-8000-000000000123";
const draft = { id, uploadUrls: ["https://storage.example/report.pdf"] };
const file = new File(["x"], "report.pdf", { type: "application/pdf" });
const input = { profileId: selfProfile.id, files: [file] };
const confirm = `POST /reports/${id}/uploaded`;
const retryConfirm = `${confirm}?profileId=${selfProfile.id}`;
const remove = `DELETE /reports/${id}`;
const removeDraft = `${remove}/draft`;
const stop = `${removeDraft}?keep=1`;
const deleteRoute = new Hono().delete("/reports/:id", (c) => c.body(null, 204));

function deleteReply(status = 204) {
  if (status !== 204) return problem(status);
  return deleteRoute.request(`/reports/${id}`, { method: "DELETE" });
}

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
    [remove]: () => deleteReply(),
    [removeDraft]: () => problem(404),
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
    [confirm]: () => problem(409, title),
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
    [confirm]: () => problem(422, title),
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
    [remove]: () => {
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
    [remove]: never,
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
    [confirm]: () => problem(403, title),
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

test("upload confirmation does not retry after an account switch", async () => {
  let attempts = 0;
  const requests = network(200, {
    [confirm]: () => {
      if (++attempts === 1) startNewAccount();
      return { id, status: "queued" };
    },
  });
  const { result } = renderUpload();
  await act(async () => {
    await expect(result.current.mutateAsync(input)).rejects.toThrow(getT().common.requestFailed);
  });
  expect(requests()).toEqual(["POST /reports", confirm]);
});

test.each(["network", "server"])(
  "a %s failure repeats confirmation for the same upload once",
  async (failure) => {
    let attempts = 0;
    const requests = network(200, {
      [confirm]: () => {
        if (++attempts === 1) {
          if (failure === "network") throw new TypeError("Response lost");
          return new Response(null, { status: 503 });
        }
        return { id, status: "queued" };
      },
    });
    const { result } = renderUpload();
    await act(async () => {
      await expect(result.current.mutateAsync(input)).resolves.toBe(id);
    });
    expect(requests()).toEqual(["POST /reports", confirm, confirm]);
  },
);

test("a second confirmation that rejects the files removes the draft", async () => {
  const title = "This report has more than 100 pages. Upload 100 pages or fewer.";
  let attempts = 0;
  const requests = network(200, {
    [confirm]: () => {
      if (++attempts === 1) throw new TypeError("Response lost");
      return new Response(JSON.stringify({ title }), { status: 422 });
    },
  });
  const { result } = renderUpload();
  await act(async () => {
    await expect(result.current.mutateAsync(input)).rejects.toMatchObject({
      status: 422,
      message: title,
    });
  });
  expect(requests()).toEqual(["POST /reports", confirm, confirm, remove]);
});

test("two lost confirmations keep the report and invalidate reports and credits", async () => {
  const requests = network(200, {
    [confirm]: () => {
      throw new TypeError("Offline");
    },
  });
  queryClient.setQueryData(["reports", "list", selfProfile.id], []);
  queryClient.setQueryData(["me"], { credits: 1 });
  const { result } = renderUpload();
  await act(async () => {
    await expect(result.current.mutateAsync(input)).rejects.toThrow(getT().common.requestFailed);
  });
  expect(requests()).toEqual(["POST /reports", confirm, confirm]);
  expect(queryClient.getQueryState(["reports", "list", selfProfile.id])?.isInvalidated).toBe(true);
  expect(queryClient.getQueryState(["me"])?.isInvalidated).toBe(true);
});

test("a 500 from confirmation leaves the report in place", async () => {
  const requests = network(200, {
    [confirm]: () => problem(500),
  });
  const { result } = renderUpload();
  await act(async () => {
    await expect(result.current.mutateAsync(input)).rejects.toMatchObject({ status: 500 });
  });
  expect(requests()).toEqual(["POST /reports", confirm, confirm]);
});

test.each([
  { failure: "a network error", profile: selfProfile },
  ...[500, 503, 401, 429].map((failure) => ({ failure, profile: selfProfile })),
])(
  "retrying after $failure on the $profile.relation profile confirms the original report",
  async ({ failure, profile }) => {
    const initial = network(200, {
      [confirm]: () => {
        if (typeof failure === "number") return problem(failure);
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
    const repeated = typeof failure !== "number" || failure >= 500;
    expect(initial()).toEqual(
      repeated ? ["POST /reports", confirm, confirm] : ["POST /reports", confirm],
    );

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
const replacesOriginal = `${replacementConfirm}?replaces=${id}`;

function replacementNetwork(handlers: Parameters<typeof fakeNetwork>[0] = {}) {
  return network(200, {
    "POST /reports": () => ({ ...draft, id: replacementId }),
    [replacementConfirm]: () => ({ id: replacementId, status: "queued" }),
    ...handlers,
  });
}

async function failedConfirmation() {
  const requests = network(200, { [confirm]: () => problem(500) });
  const { result } = renderHook(useUploadReport, {
    wrapper: ({ children }) =>
      createElement(QueryClientProvider, { client: queryClient }, children),
  });
  await act(async () => {
    await expect(result.current.upload.mutateAsync(input)).rejects.toMatchObject({ status: 500 });
  });
  expect(requests()).toEqual(["POST /reports", confirm, confirm]);
  return result;
}

test("a manual retry repeats a lost confirmation with the same profile", async () => {
  const result = await failedConfirmation();
  let attempts = 0;
  const requests = network(500, {
    [confirm]: () => {
      if (++attempts === 1) throw new TypeError("Response lost");
      return { id, status: "queued" };
    },
  });
  await act(async () => {
    await expect(result.current.upload.mutateAsync(input)).resolves.toBe(id);
  });
  expect(requests()).toEqual([retryConfirm, retryConfirm]);
});

const getOriginal = `GET /reports/${id}`;
const retryable = { id, status: "failed", canRetry: true };

async function expectChecked(requests: () => string[], before: string[]) {
  await vi.waitFor(() => expect(requests()).toEqual([...before, getOriginal]));
}

const memberInput = { ...input, profileId: memberProfile.id };

function expectKeptToast(kept: boolean) {
  const title =
    "Your earlier upload stays in your reports. It uses 1 credit only if we can read it.";
  expect(toast.getToasts()).toMatchObject(kept ? [{ type: "info", title }] : []);
}

test.each([204, 409])(
  "a profile change uses only draft cleanup when it returns %i",
  async (status) => {
    const result = await failedConfirmation();
    const requests = replacementNetwork({
      [removeDraft]: () => deleteReply(status),
    });
    await act(async () => {
      await expect(result.current.upload.mutateAsync(memberInput)).resolves.toBe(replacementId);
    });
    expect(requests()).toEqual([
      stop,
      "POST /reports",
      status === 204 ? replacesOriginal : replacementConfirm,
    ]);
    expectKeptToast(status === 409);
  },
);

test.each([
  { status: "draft", deletion: 204 },
  { status: "queued", deletion: 204 },
  { status: "failed", deletion: 204 },
  { status: "draft", deletion: 404 },
  { status: "queued", deletion: 409 },
])(
  "a profile change checks the $status report and creates a new one after DELETE returns $deletion",
  async ({ status, deletion }) => {
    const result = await failedConfirmation();
    const create = vi.fn(() => ({ ...draft, id: replacementId }));
    const requests = replacementNetwork({
      [getOriginal]: () => ({ id, status }),
      [remove]: () => deleteReply(deletion),
      "POST /reports": create,
    });
    await act(async () => {
      await expect(result.current.upload.mutateAsync(memberInput)).resolves.toBe(replacementId);
    });
    expect(requests()).toEqual([stop, getOriginal, remove, "POST /reports", replacementConfirm]);
    expectKeptToast(deletion === 409);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.objectContaining({ profileId: memberProfile.id }) }),
    );
  },
);

test.each(["done", 404, 409])(
  "a profile change creates a new report without deletion when GET returns %s",
  async (status) => {
    const result = await failedConfirmation();
    const requests = replacementNetwork({
      [getOriginal]: () => (typeof status === "number" ? problem(status) : { id, status }),
    });
    await act(async () => {
      await expect(result.current.upload.mutateAsync(memberInput)).resolves.toBe(replacementId);
    });
    expect(requests()).toEqual([stop, getOriginal, "POST /reports", replacementConfirm]);
    expectKeptToast(status === "done");
  },
);

test.each([
  { change: "profile", replacement: memberInput, status: 503 },
  {
    change: "files",
    replacement: { ...input, files: [new File(["y"], "next.pdf", { type: file.type })] },
    status: 402,
  },
])(
  "a $change change shows no credit toast when creation fails",
  async ({ replacement, status }) => {
    const result = await failedConfirmation();
    const requests = replacementNetwork({
      [removeDraft]: () => problem(409),
      "POST /reports": () => problem(status),
    });
    await act(async () => {
      await expect(result.current.upload.mutateAsync(replacement)).rejects.toMatchObject({
        status,
      });
    });
    expect(requests()).toEqual([stop, "POST /reports"]);
    expectKeptToast(false);
  },
);

test.each(["done", "queued", "draft"])(
  "returning to the first profile retries confirmation of a %s report after a 402",
  async (status) => {
    const result = await failedConfirmation();
    const changed = network(200, {
      [getOriginal]: () => ({ id, status }),
      [remove]: () => deleteReply(status === "queued" ? 409 : 204),
      "POST /reports": () => problem(402),
    });
    await act(async () => {
      await expect(result.current.upload.mutateAsync(memberInput)).rejects.toMatchObject({
        status: 402,
      });
    });
    expect(changed()).toEqual(
      status === "done"
        ? [stop, getOriginal, "POST /reports"]
        : [stop, getOriginal, remove, "POST /reports"],
    );

    const retry = replacementNetwork({
      [confirm]: () => (status === "draft" ? problem(404) : { id, status }),
    });
    await act(async () => {
      const attempt = result.current.upload.mutateAsync(input);
      await expect(attempt).resolves.toBe(status === "draft" ? replacementId : id);
    });
    expect(retry()).toEqual(
      status === "draft" ? [retryConfirm, "POST /reports", replacementConfirm] : [retryConfirm],
    );
  },
);

test.each(["GET", "DELETE"])(
  "a profile change repeats cleanup after a 503 from %s",
  async (method) => {
    const result = await failedConfirmation();
    const first = network(200, {
      [getOriginal]: () => (method === "GET" ? problem(503) : { id, status: "draft" }),
      [remove]: () => problem(503),
    });
    await act(async () => {
      await expect(result.current.upload.mutateAsync(memberInput)).rejects.toMatchObject({
        status: 503,
        message: "Request failed",
      });
    });
    expect(first()).toEqual(method === "GET" ? [stop, getOriginal] : [stop, getOriginal, remove]);

    const retry = replacementNetwork({ [getOriginal]: () => ({ id, status: "draft" }) });
    await act(async () => {
      await expect(result.current.upload.mutateAsync(memberInput)).resolves.toBe(replacementId);
    });
    expect(retry()).toEqual([stop, getOriginal, remove, "POST /reports", replacementConfirm]);

    const laterId = "00000000-0000-4000-8000-000000000128";
    const laterConfirm = `POST /reports/${laterId}/uploaded`;
    const later = network(200, {
      "POST /reports": () => ({ ...draft, id: laterId }),
      [laterConfirm]: () => ({ id: laterId, status: "queued" }),
    });
    const files = [new File(["y"], "next.pdf", { type: file.type })];
    await act(async () => {
      const next = result.current.upload.mutateAsync({ ...input, files });
      await expect(next).resolves.toBe(laterId);
    });
    expect(later()).toEqual(["POST /reports", laterConfirm]);
  },
);

test.each([removeDraft, remove])(
  "a profile change shows an error after ten seconds when %s stalls",
  async (stalled) => {
    const result = await failedConfirmation();
    const requests = network(200, {
      [getOriginal]: () => ({ id, status: "draft" }),
      [stalled]: never,
    });
    const expected = stalled === removeDraft ? [stop] : [stop, getOriginal, remove];
    vi.useFakeTimers();
    await act(async () => {
      const attempt = result.current.upload
        .mutateAsync(memberInput)
        .catch((error: unknown) => error);
      await vi.waitFor(() => expect(requests()).toEqual(expected));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await Promise.race([attempt, "still pending"])).toEqual(
        new Error(reportsMessages(getT()).upload.errors.failed),
      );
    });
    expect(requests()).toEqual(expected);
    expectNotStopped();
    cleanup();
    await retryStop();
  },
);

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
  const retry = network(500, { [confirm]: () => problem(503) });
  await act(async () => {
    await expect(result.current.upload.mutateAsync(input)).rejects.toMatchObject({ status: 503 });
  });
  expect(retry()).toEqual([retryConfirm, retryConfirm]);

  let finish: () => void;
  const ready = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const again = network(500, {
    [confirm]: async () => {
      await ready;
      return { id, status: "queued" };
    },
  });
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
  const requests = replacementNetwork({ [confirm]: () => problem(404) });
  await act(async () => {
    await expect(result.current.upload.mutateAsync(input)).resolves.toBe(replacementId);
  });
  expect(requests()).toEqual([retryConfirm, "POST /reports", replacementConfirm]);
});

test("a 409 on retry deletes the draft before creating a new report", async () => {
  const result = await failedConfirmation();
  const requests = replacementNetwork({ [confirm]: () => problem(409) });
  await act(async () => {
    await expect(result.current.upload.mutateAsync(input)).resolves.toBe(replacementId);
  });
  expect(requests()).toEqual([retryConfirm, remove, "POST /reports", replacementConfirm]);
});

test.each([403, 422])(
  "a %i on retry deletes the draft and lets the next upload start again",
  async (status) => {
    const result = await failedConfirmation();
    const requests = replacementNetwork({ [confirm]: () => problem(status) });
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

test.each([204, 409])(
  "a new selection uploads without another delete when draft cleanup returns %i",
  async (status) => {
    const result = await failedConfirmation();
    const requests = replacementNetwork({
      [removeDraft]: () => deleteReply(status),
    });
    const files = [new File(["x"], file.name, { type: file.type })];
    act(() => result.current.upload.reset());
    await act(async () => {
      const next = result.current.upload.mutateAsync({ ...input, files });
      await expect(next).resolves.toBe(replacementId);
    });
    expect(requests()).toEqual([
      stop,
      "POST /reports",
      status === 204 ? replacesOriginal : replacementConfirm,
    ]);
    expectKeptToast(status === 409);

    const later = network(200, { [confirm]: () => ({ id, status: "queued" }) });
    await act(async () => {
      await expect(result.current.upload.mutateAsync(input)).resolves.toBe(id);
    });
    expect(later()).toEqual(["POST /reports", confirm]);
  },
);

test.each([
  { status: "draft", format: "JSON" },
  { status: "queued", format: "JSON" },
  { status: "done", format: "JSON" },
  { status: "draft", format: "plain text" },
])(
  "a new selection checks the $status report after a $format 404 from draft cleanup",
  async ({ status, format }) => {
    const result = await failedConfirmation();
    const requests = replacementNetwork({
      [removeDraft]: () =>
        format === "JSON" ? problem(404) : new Response("404 Not Found", { status: 404 }),
      [getOriginal]: () => ({ id, status }),
    });
    const files = [new File(["x"], file.name, { type: file.type })];
    act(() => result.current.upload.reset());
    await act(async () => {
      const next = result.current.upload.mutateAsync({ ...input, files });
      await expect(next).resolves.toBe(replacementId);
    });
    expect(requests()).toEqual([
      stop,
      getOriginal,
      ...(status === "done" ? [] : [remove]),
      "POST /reports",
      replacementConfirm,
    ]);
    expectKeptToast(status === "done");

    const later = network(200, { [confirm]: () => ({ id, status: "queued" }) });
    await act(async () => {
      await expect(result.current.upload.mutateAsync(input)).resolves.toBe(id);
    });
    expect(later()).toEqual(["POST /reports", confirm]);
  },
);

test("a changed selection shares the ten-second cleanup limit with the report lookup", async () => {
  const result = await failedConfirmation();
  const requests = replacementNetwork({
    [removeDraft]: async () => {
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      return problem(404);
    },
    [getOriginal]: never,
  });
  const files = [new File(["y"], "next.pdf", { type: file.type })];
  vi.useFakeTimers();
  await act(async () => {
    const next = result.current.upload.mutateAsync({ ...input, files });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(requests()).toEqual([stop, getOriginal]);
    await vi.advanceTimersByTimeAsync(10);
    expect(requests()).toEqual([stop, getOriginal, "POST /reports", replacementConfirm]);
    await expect(next).resolves.toBe(replacementId);
  });
  expectNotStopped();
  await retryStop();
});

test("a changed selection waits at most ten seconds for draft cleanup", async () => {
  const result = await failedConfirmation();
  const requests = replacementNetwork({
    [removeDraft]: never,
  });
  const files = [new File(["y"], "next.pdf", { type: file.type })];
  vi.useFakeTimers();
  await act(async () => {
    const next = result.current.upload.mutateAsync({ ...input, files });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(requests()).toEqual([stop]);
    await vi.advanceTimersByTimeAsync(10);
    expect(requests()).toEqual([stop, "POST /reports", replacementConfirm]);
    await expect(next).resolves.toBe(replacementId);
  });
  expectNotStopped();
  await retryStop();
});

async function failedReplacement(status: "queued" | "draft") {
  const result = await failedConfirmation();
  const requests = network(200, {
    [removeDraft]: () => deleteReply(status === "draft" ? 204 : 409),
    [getOriginal]: () => problem(404),
    "POST /reports": () => {
      if (status === "queued") return problem(402);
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
  if (status === "draft") await expectChecked(requests, [stop, "POST /reports"]);
  else expect(requests()).toEqual([stop, "POST /reports"]);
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

test("the original files get a new report after a stopped draft is gone", async () => {
  const result = await failedReplacement("draft");
  const retry = replacementNetwork();
  await act(async () => {
    await expect(result.current.upload.mutateAsync(input)).resolves.toBe(replacementId);
  });
  expect(retry()).toEqual(["POST /reports", replacesOriginal]);
});

test.each([404, 409])("a %i ends draft cleanup after a failed file upload", async (status) => {
  const first = network(500, { [remove]: () => problem(status) });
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
    [remove]: () => deleteReply(),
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

const changed = { ...input, files: [new File(["y"], "next.pdf", { type: file.type })] };

function expectNotStopped() {
  expect(toast.getToasts()).toMatchObject([
    { title: "We could not stop your earlier upload. It can use 1 credit." },
  ]);
}

async function retryStop() {
  vi.useRealTimers();
  const retry = replacementNetwork({ [removeDraft]: () => deleteReply() });
  const { result } = renderUpload();
  await act(async () => {
    await expect(result.current.mutateAsync(changed)).resolves.toBe(replacementId);
  });
  expect(retry()).toEqual([stop, "POST /reports", replacesOriginal]);
}

test.each([changed, memberInput])(
  "a failed stop warns and retries after a remount for $profileId",
  async (replacement) => {
    const result = await failedConfirmation();
    const status = replacement.profileId === memberProfile.id ? 503 : 500;
    const requests = replacementNetwork({ [removeDraft]: () => problem(status) });
    await act(async () => {
      const attempt = result.current.upload.mutateAsync(replacement);
      if (status === 503) await expect(attempt).rejects.toMatchObject({ status });
      else await expect(attempt).resolves.toBe(replacementId);
    });
    expect(requests()).toEqual(
      status === 503 ? [stop] : [stop, "POST /reports", replacementConfirm],
    );
    expectNotStopped();
    cleanup();
    await retryStop();
  },
);

test("a retried stop that finds a saved report adds no toast", async () => {
  const result = await failedConfirmation();
  replacementNetwork({ [removeDraft]: () => problem(503) });
  await act(async () => {
    await expect(result.current.upload.mutateAsync(changed)).resolves.toBe(replacementId);
  });
  expectNotStopped();
  const retry = replacementNetwork({ [removeDraft]: () => problem(409) });
  await act(async () => {
    await expect(result.current.upload.mutateAsync(input)).resolves.toBe(replacementId);
  });
  expect(retry()).toEqual([stop, "POST /reports", replacementConfirm]);
  expectNotStopped();
});

test("confirmation sends stopped IDs once without a separate lookup or delete", async () => {
  const result = await failedConfirmation();
  const requests = replacementNetwork({ [removeDraft]: () => deleteReply() });
  await act(async () => {
    await expect(result.current.upload.mutateAsync(memberInput)).resolves.toBe(replacementId);
  });
  expect(requests()).toEqual([stop, "POST /reports", replacesOriginal]);
  expectKeptToast(false);
  const later = replacementNetwork();
  await act(async () => {
    await expect(result.current.upload.mutateAsync(input)).resolves.toBe(replacementId);
  });
  expect(later()).toEqual(["POST /reports", replacementConfirm]);
});

test.each([
  { outcome: "retryable", reply: () => retryable },
  { outcome: "done", reply: () => ({ ...retryable, status: "done" }) },
  { outcome: "cannot retry", reply: () => ({ ...retryable, canRetry: false }) },
  { outcome: "missing", reply: () => problem(404) },
  {
    outcome: "offline",
    reply: () => {
      throw new TypeError("Offline");
    },
  },
])("a $outcome lookup preserves the stopped ID for confirmation", async ({ outcome, reply }) => {
  const result = await failedConfirmation();
  const requests = network(200, {
    [removeDraft]: () => deleteReply(),
    "POST /reports": () => problem(402),
    [getOriginal]: reply,
  });
  await act(async () => {
    await expect(result.current.upload.mutateAsync(changed)).rejects.toMatchObject({ status: 402 });
  });
  await expectChecked(requests, [stop, "POST /reports"]);
  const title = reportsMessages(getT()).upload.earlierUploadStopped;
  const expected = outcome === "retryable" ? [{ id: "earlier-upload-stopped", title }] : [];
  expect(toast.getToasts()).toMatchObject(expected);
  const retry = replacementNetwork();
  await act(async () => {
    await expect(result.current.upload.mutateAsync(changed)).resolves.toBe(replacementId);
  });
  expect(retry()).toEqual(["POST /reports", replacesOriginal]);
  expect(toast.getToasts()).toMatchObject(expected);
});

test("a report check that finishes after a successful replacement shows no toast", async () => {
  const result = await failedConfirmation();
  let respond = () => {};
  const pending = new Promise((resolve) => {
    respond = () => resolve(undefined);
  });
  const requests = network(200, {
    [removeDraft]: () => deleteReply(),
    "POST /reports": () => problem(402),
    [getOriginal]: async () => {
      await pending;
      return retryable;
    },
  });
  await act(async () => {
    await expect(result.current.upload.mutateAsync(changed)).rejects.toMatchObject({ status: 402 });
  });
  await expectChecked(requests, [stop, "POST /reports"]);
  expect(toast.getToasts()).toEqual([]);
  const retry = replacementNetwork();
  await act(async () => {
    await expect(result.current.upload.mutateAsync(changed)).resolves.toBe(replacementId);
  });
  expect(retry()).toEqual(["POST /reports", replacesOriginal]);
  await act(async () => {
    respond();
    await pending;
  });
  expect(toast.getToasts()).toEqual([]);
});

test.each([402, 429, 503, "put", "confirm"])(
  "a replacement failure at %s keeps the stopped upload and refreshes reports",
  async (failure) => {
    const result = await failedConfirmation();
    const key = ["reports", "list", selfProfile.id];
    queryClient.setQueryData(key, []);
    const refresh = vi.fn(async () => []);
    const observer = new QueryObserver(queryClient, { queryKey: key, queryFn: refresh });
    const unsubscribe = observer.subscribe(() => {});
    const requests = network(failure === "put" ? 500 : 200, {
      [removeDraft]: () => deleteReply(),
      [getOriginal]: () => retryable,
      "POST /reports": () =>
        typeof failure === "number" ? problem(failure) : { ...draft, id: replacementId },
      [replacementConfirm]: () => problem(503),
      [`DELETE /reports/${replacementId}`]: () => deleteReply(),
    });
    await act(async () => {
      const attempt = result.current.upload.mutateAsync(changed);
      if (failure === "put") {
        await expect(attempt).rejects.toThrow(
          reportsMessages(getT()).upload.errors.notUploaded("next.pdf"),
        );
      } else {
        await expect(attempt).rejects.toMatchObject({
          status: failure === "confirm" ? 503 : failure,
        });
      }
    });
    unsubscribe();
    expect(refresh).toHaveBeenCalled();
    await expectChecked(requests, [
      stop,
      "POST /reports",
      ...(failure === "put" ? [`DELETE /reports/${replacementId}`] : []),
      ...(failure === "confirm" ? [replacesOriginal, replacesOriginal] : []),
    ]);
    expect(toast.getToasts()).toMatchObject([
      {
        title:
          "Your earlier upload stays in your reports. To read it, open it within 1 hour and select Read it again.",
      },
    ]);
    const retry = replacementNetwork();
    cleanup();
    const fresh = renderUpload();
    await act(async () => {
      await expect(fresh.result.current.mutateAsync(changed)).resolves.toBe(replacementId);
    });
    expect(retry()).toEqual(["POST /reports", replacesOriginal]);
  },
);

test("the third upload sends both earlier IDs in one confirmation", async () => {
  const result = await failedConfirmation();
  const second = replacementNetwork({
    [removeDraft]: () => deleteReply(),
    [getOriginal]: () => retryable,
    [replacementConfirm]: () => problem(503),
  });
  await act(async () => {
    await expect(result.current.upload.mutateAsync(changed)).rejects.toMatchObject({ status: 503 });
  });
  await expectChecked(second, [stop, "POST /reports", replacesOriginal, replacesOriginal]);
  const last = "00000000-0000-4000-8000-000000000129";
  const accepted = `POST /reports/${last}/uploaded`;
  const other = `/reports/${replacementId}`;
  const third = network(200, {
    [`DELETE ${other}/draft`]: () => deleteReply(),
    "POST /reports": () => ({ ...draft, id: last }),
    [accepted]: () => ({ id: last, status: "queued" }),
  });
  await act(async () => {
    await expect(result.current.upload.mutateAsync(input)).resolves.toBe(last);
  });
  expect(third()).toEqual([
    `DELETE ${other}/draft?keep=1`,
    "POST /reports",
    `${accepted}?replaces=${id}%2C${replacementId}`,
  ]);
});

test("a manual confirmation retry sends the profile and the stopped report together", async () => {
  const result = await failedConfirmation();
  const second = replacementNetwork({
    [removeDraft]: () => deleteReply(),
    [getOriginal]: () => retryable,
    [replacementConfirm]: () => problem(503),
  });
  await act(async () => {
    await expect(result.current.upload.mutateAsync(changed)).rejects.toMatchObject({ status: 503 });
  });
  await expectChecked(second, [stop, "POST /reports", replacesOriginal, replacesOriginal]);
  const retry = replacementNetwork();
  await act(async () => {
    await expect(result.current.upload.mutateAsync(changed)).resolves.toBe(replacementId);
  });
  expect(retry()).toEqual([`${replacementConfirm}?profileId=${selfProfile.id}&replaces=${id}`]);
});

test("more than twenty stopped uploads still allow confirmation", async () => {
  const result = await failedConfirmation();
  const stopped = [id];
  let previous = id;
  for (let i = 0; i < 20; i++) {
    const next = `00000000-0000-4000-8000-0000000002${10 + i}`;
    const checks = stopped.map((reportId) => `GET /reports/${reportId}`);
    const requests = network(200, {
      ...Object.fromEntries(checks.map((path) => [path, () => problem(404)])),
      [`DELETE /reports/${previous}/draft`]: () => deleteReply(),
      "POST /reports": () => ({ ...draft, id: next }),
      [`POST /reports/${next}/uploaded`]: () => problem(429),
    });
    await act(async () => {
      const files = [new File(["x"], file.name, { type: file.type })];
      await expect(result.current.upload.mutateAsync({ ...input, files })).rejects.toMatchObject({
        status: 429,
      });
    });
    await vi.waitFor(() => expect(requests().slice(3)).toEqual(checks), { interval: 5 });
    stopped.push(next);
    previous = next;
  }
  const requests = replacementNetwork({
    [`DELETE /reports/${previous}/draft`]: () => deleteReply(),
  });
  await act(async () => {
    await expect(result.current.upload.mutateAsync(input)).resolves.toBe(replacementId);
  });
  const replaces = stopped.slice(-20).join("%2C");
  expect(requests().at(-1)).toBe(`${replacementConfirm}?replaces=${replaces}`);
});

test("a switch aborts the open PUT without deleting or confirming the draft", async () => {
  const requests = network(200, { [confirm]: () => ({ id }) });
  const abort = vi.fn();
  vi.stubGlobal(
    "XMLHttpRequest",
    class {
      upload = {};
      status = 200;
      onabort?: () => void;
      onload?: () => void;
      open = vi.fn();
      setRequestHeader = vi.fn();
      abort() {
        abort();
        this.onabort?.();
      }
      send() {
        startNewAccount();
        this.onload?.();
      }
    },
  );
  const { result } = renderUpload();
  await act(async () => {
    await expect(result.current.mutateAsync(input)).rejects.toMatchObject({
      name: "AccountChangedError",
    });
  });
  expect(abort).toHaveBeenCalledOnce();
  expect(requests()).toEqual(["POST /reports"]);
});

test.each(["confirmation", "delete", "stop", "replacement"])(
  "a new account never retries the previous account's %s",
  async (step) => {
    const { result } = renderUpload();
    network(step === "delete" ? 500 : 200, {
      [confirm]: () => problem(500),
      [remove]: () => problem(500),
    });
    await act(async () => {
      await expect(result.current.mutateAsync(input)).rejects.toThrow();
      if (step === "stop" || step === "replacement") {
        network(200, {
          [removeDraft]: () => (step === "stop" ? problem(500) : deleteReply()),
          "POST /reports": () => problem(402),
          [`GET /reports/${id}`]: () => ({ status: "done" }),
        });
        await expect(result.current.mutateAsync(changed)).rejects.toThrow();
      }
    });
    startNewAccount();
    const next = step === "stop" ? renderUpload().result : result;
    await act(async () => {
      const requests = network(200, {
        [confirm]: () => ({ id }),
        [retryConfirm]: () => ({ id }),
        [removeDraft]: () => deleteReply(),
      });
      await next.current.mutateAsync(input);
      expect(requests()).toEqual(["POST /reports", confirm]);
    });
  },
);

test("a switch while stopping a draft suppresses the warning and the next create", async () => {
  const { result } = renderUpload();
  network(200, { [confirm]: () => problem(500) });
  await act(async () => {
    await expect(result.current.mutateAsync(input)).rejects.toThrow();
    const requests = network(200, {
      [removeDraft]: () => {
        startNewAccount();
        return problem(500);
      },
      "POST /reports": () => problem(402),
    });
    await expect(result.current.mutateAsync(changed)).rejects.toThrow();
    expect(toast.getToasts()).toEqual([]);
    expect(requests()).toEqual([stop]);
  });
});
