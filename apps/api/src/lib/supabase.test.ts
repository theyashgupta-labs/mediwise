import { createClient } from "@supabase/supabase-js";
import { once } from "node:events";
import { createServer } from "node:http";
import { expect, onTestFinished, test, vi } from "vitest";
import { supabase } from "./supabase.js";

vi.mock("@supabase/supabase-js", async (importOriginal) => {
  const original = await importOriginal<typeof import("@supabase/supabase-js")>();
  return { createClient: vi.fn(original.createClient) };
});

const clientFetch = vi.mocked(createClient).mock.calls[0]![2]?.global?.fetch ?? fetch;

async function stalledServer(sendHeaders: boolean) {
  const server = createServer((_, response) => {
    if (sendHeaders) response.write("partial");
    const timer = setTimeout(() => response.end("done"), 500);
    response.on("close", () => clearTimeout(timer));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing server port");
  return `http://127.0.0.1:${address.port}`;
}

function shortenTimeout() {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const limit = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(100));
  onTestFinished(() => limit.mockRestore());
  return limit;
}

test("a Supabase storage download aborts at the network after 120 seconds", async () => {
  const deadline = new AbortController();
  const limit = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  onTestFinished(() => limit.mockRestore());
  const aborted = vi.fn();
  const network = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    signal?.addEventListener("abort", aborted);
    deadline.abort();
    return Promise.resolve(new Response("report"));
  });
  onTestFinished(() => network.mockRestore());

  await supabase.storage.from("reports").download("sample.pdf");

  expect(limit).toHaveBeenCalledWith(120_000);
  expect(aborted).toHaveBeenCalledOnce();
});

test.each([
  ["GET", "object/report"],
  ["POST", "object/report"],
  ["DELETE", "object/reports"],
  ["POST", "object/list/reports"],
  ["POST", "object/sign/report"],
])("storage %s %s aborts after 120 seconds if headers stall", async (method, path) => {
  const origin = await stalledServer(false);
  const limit = shortenTimeout();
  const signal = new AbortController().signal;
  const request = clientFetch(origin + "/storage/v1/" + path, { method, signal });

  await expect(request).rejects.toMatchObject({ name: "TimeoutError" });
  expect(limit).toHaveBeenCalledWith(120_000);
});

test("storage aborts after 120 seconds if the response body stalls", async () => {
  const origin = await stalledServer(true);
  const limit = shortenTimeout();
  const response = await clientFetch(origin + "/storage/v1/object/report");

  await expect(response.text()).rejects.toMatchObject({
    name: expect.stringMatching(/^(Abort|Timeout)Error$/),
  });
  expect(limit).toHaveBeenCalledWith(120_000);
});

test("storage honors cancellation by the caller", async () => {
  const origin = await stalledServer(false);
  const reason = new Error("Cancelled");
  const signal = AbortSignal.abort(reason);

  await expect(clientFetch(origin + "/storage/v1/object/list", { signal })).rejects.toBe(reason);
});

test("auth requests have no storage time limit", async () => {
  const origin = await stalledServer(false);
  const limit = shortenTimeout();
  const response = await clientFetch(origin + "/auth/v1/user");

  await expect(response.text()).resolves.toBe("done");
  expect(limit).not.toHaveBeenCalled();
});

test("sign-in deletion can finish its preliminary lookup without the read deadline", async () => {
  const user = { id: "00000000-0000-4000-8000-000000000001" };
  const limit = vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
  onTestFinished(() => limit.mockRestore());
  const network = vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
    init?.signal?.throwIfAborted();
    return Response.json(user);
  });
  onTestFinished(() => network.mockRestore());

  const result = await supabase.auth.admin.deleteUser(user.id);
  expect(result.error).toBeNull();
  expect(network.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "DELETE"]);
});
