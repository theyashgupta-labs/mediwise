import { afterEach, beforeEach, expect, test, vi } from "vitest";

const edge = vi.hoisted(() => ({
  getBucket: vi.fn(),
  error: null as Error | null,
  streamError: null as Error | null,
  chunks: [] as Uint8Array[],
  calls: [] as unknown[][],
}));

vi.mock("./supabase.js", () => {
  const answer =
    (name: string, data: unknown) =>
    (...args: unknown[]) => {
      edge.calls.push([name, ...args]);
      return Promise.resolve({ data: edge.error ? null : data, error: edge.error });
    };
  return {
    supabase: {
      storage: {
        getBucket: edge.getBucket,
        createBucket: answer("createBucket", { name: "reports" }),
        from: (bucket: string) => ({
          createSignedUploadUrl: answer(`${bucket}.createSignedUploadUrl`, { token: "t" }),
          createSignedUrl: answer(`${bucket}.createSignedUrl`, { signedUrl: "https://signed/0" }),
          createSignedUrls: answer(`${bucket}.createSignedUrls`, [
            { path: "u/r/0.pdf", signedUrl: "https://signed/0?token=t", error: null },
            { path: "u/r/1.jpg", signedUrl: null, error: "Object not found" },
          ]),
          list: answer(`${bucket}.list`, [{ name: "a.pdf" }]),
          remove: answer(`${bucket}.remove`, []),
          upload: async (path: string, body: ReadableStream<Uint8Array>, options: unknown) => {
            expect(body).toBeInstanceOf(ReadableStream);
            const bytes = Buffer.from(await new Response(body).arrayBuffer());
            return answer(`${bucket}.upload`, { path: "a.pdf" })(path, bytes, options);
          },
          download: (path: string) => ({
            asStream() {
              let index = 0;
              const stream = new ReadableStream<Uint8Array>({
                pull(controller) {
                  const chunk = edge.chunks[index++];
                  if (chunk) controller.enqueue(chunk);
                  else if (edge.streamError) controller.error(edge.streamError);
                  else controller.close();
                },
              });
              return answer(`${bucket}.download`, stream)(path);
            },
          }),
        }),
      },
    },
  };
});

const storage = await import("./storage.js");

afterEach(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  edge.getBucket.mockReset().mockResolvedValue({ data: null, error: null });
  edge.error = null;
  edge.streamError = null;
  edge.chunks = ["%P", "DF"].map((text) => new TextEncoder().encode(text));
  edge.calls = [];
});

test("the reports bucket is created private only when it is missing", async () => {
  await storage.ensureReportsBucket();
  edge.getBucket.mockResolvedValue({ data: { name: "reports" }, error: null });
  await storage.ensureReportsBucket();

  expect(edge.calls).toEqual([["createBucket", "reports", { public: false }]]);
});

test("a failed create succeeds when a second lookup finds the reports bucket", async () => {
  edge.getBucket
    .mockResolvedValueOnce({ data: null, error: new Error("lookup failed") })
    .mockResolvedValueOnce({ data: { name: "reports" }, error: null });
  edge.error = new Error("create failed");

  await storage.ensureReportsBucket();

  expect(edge.calls).toEqual([["createBucket", "reports", { public: false }]]);
  expect(edge.getBucket.mock.calls).toEqual([["reports"], ["reports"]]);
});

test("a missing reports bucket after a failed create preserves the create error", async () => {
  edge.error = new Error("create failed");

  await expect(storage.ensureReportsBucket()).rejects.toBe(edge.error);
  expect(edge.getBucket.mock.calls).toEqual([["reports"], ["reports"]]);
});

test("each call goes to the reports bucket and returns its data", async () => {
  expect(await storage.createSignedUploadUrl("a.pdf")).toEqual({ token: "t" });
  expect(await storage.list("user/")).toEqual([{ name: "a.pdf" }]);
  expect(await storage.remove(["a.pdf"])).toEqual([]);
  expect(await storage.upload("a.pdf", Buffer.from("x"), "application/pdf")).toEqual({
    path: "a.pdf",
  });
  expect((await storage.download("a.pdf")).toString()).toBe("%PDF");

  expect(edge.calls).toContainEqual([
    "reports.upload",
    "a.pdf",
    Buffer.from("x"),
    {
      contentType: "application/pdf",
      upsert: true,
      duplex: "half",
      headers: { "content-length": "1" },
    },
  ]);
  expect(edge.calls).toContainEqual(["reports.download", "a.pdf"]);
});

test("download releases whole chunks and leaves shared views intact", async () => {
  const shared = new Uint8Array([0, 255, 128, 0]);
  edge.chunks.push(shared.subarray(1, 3));
  const data = await storage.download("a.pdf");
  expect(data).toEqual(Buffer.from("%PDF\xff\x80", "latin1"));
  expect(edge.chunks.map((chunk) => chunk.byteLength)).toEqual([0, 0, 2]);
  expect(shared).toEqual(new Uint8Array([0, 255, 128, 0]));
});

test("a streamed upload sends only the bytes in the supplied view", async () => {
  const data = Buffer.from([42, 0, 255, 128, 42]);
  await storage.upload("a.pdf", data.subarray(1, 4), "application/pdf");
  expect(edge.calls).toEqual([
    [
      "reports.upload",
      "a.pdf",
      Buffer.from([0, 255, 128]),
      {
        contentType: "application/pdf",
        upsert: true,
        duplex: "half",
        headers: { "content-length": "3" },
      },
    ],
  ]);
});

test("download rejects when the stream fails before the file is complete", async () => {
  edge.streamError = new Error("interrupted");
  await expect(storage.download("a.pdf")).rejects.toBe(edge.streamError);
  expect(edge.chunks.map((chunk) => chunk.byteLength)).toEqual([0, 0]);
});

test("download URLs last 5 minutes, carry the file name and skip a file that storage does not have", async () => {
  const files = [
    { path: "u/r/0.pdf", name: "Blood test 2025.pdf" },
    { path: "u/r/1.jpg", name: "page.jpg" },
  ];

  expect(await storage.createSignedDownloadUrls(files)).toEqual([
    {
      path: "u/r/0.pdf",
      name: "Blood test 2025.pdf",
      url: "https://signed/0?token=t&download=Blood%20test%202025.pdf",
    },
  ]);
  expect(edge.calls).toEqual([["reports.createSignedUrls", ["u/r/0.pdf", "u/r/1.jpg"], 300]]);
});

test("no files makes no storage call", async () => {
  expect(await storage.createSignedDownloadUrls([])).toEqual([]);
  expect(edge.calls).toEqual([]);
});

test("a storage error is thrown, never returned as data", async () => {
  edge.error = new Error("bucket not found");

  await expect(storage.list("user/")).rejects.toThrow("bucket not found");
  await expect(storage.download("a.pdf")).rejects.toBe(edge.error);
  await expect(storage.upload("a.pdf", Buffer.from("x"), "application/pdf")).rejects.toBe(
    edge.error,
  );
});

test("the signature read requests only the first 1024 bytes of a signed object", async () => {
  const fetch = vi.fn().mockResolvedValue(new Response("%PDF-", { status: 206 }));
  vi.stubGlobal("fetch", fetch);

  expect(await storage.readFileHeader("a.pdf")).toEqual(Buffer.from("%PDF-"));
  expect(edge.calls).toEqual([["reports.createSignedUrl", "a.pdf", 300]]);
  expect(fetch).toHaveBeenCalledWith("https://signed/0", {
    headers: { Range: "bytes=0-1023" },
    signal: expect.any(AbortSignal),
  });
});

test("a failed range request throws instead of returning the error body", async () => {
  vi.stubGlobal("fetch", async () => new Response("unavailable", { status: 503 }));
  await expect(storage.readFileHeader("a.pdf")).rejects.toThrow();
});

test("a server that ignores the range cannot make the reader consume the whole file", async () => {
  const cancel = vi.fn();
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.alloc(2048));
    },
    cancel,
  });
  vi.stubGlobal("fetch", async () => new Response(body));
  expect(await storage.readFileHeader("a.pdf")).toHaveLength(1024);
  expect(cancel).toHaveBeenCalledOnce();
});
