import { afterEach, expect, test, vi } from "vitest";
import { clearExpiredShare, takeSharedFiles, validateUploadSearch } from "./shared-files";

test("the upload page keeps the shared flag and drops other search values", () => {
  expect(validateUploadSearch({ shared: 1, other: "x" })).toEqual({ shared: 1 });
  expect(validateUploadSearch({ shared: "1" })).toEqual({ shared: 1 });
  expect(validateUploadSearch({ shared: "yes" })).toEqual({});
});

const now = 1_800_000_000_000;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function storeShare(sharedAt?: string) {
  vi.spyOn(Date, "now").mockReturnValue(now);
  const form = new FormData();
  form.append("files", new File(["Sample panel"], "panel.pdf"));
  if (sharedAt !== undefined) form.set("sharedAt", sharedAt);
  const stored = new Map<string, FormData | string>([["mediwise-share", form]]);
  vi.stubGlobal("caches", {
    match: async (key: string, { cacheName }: { cacheName: string }) => {
      const body = stored.get(cacheName);
      if (key === "/share-target/files" && body) return new Response(body);
    },
    delete: async (name: string) => stored.delete(name),
  });
  return stored;
}

test.each([0, 600_000])("a share aged %i ms can be taken once", async (age) => {
  const stored = storeShare(String(now - age));
  const { files, unreadable } = await takeSharedFiles();
  expect(files.map((file) => file.name)).toEqual(["panel.pdf"]);
  expect(unreadable).toBe(false);
  expect(stored.size).toBe(0);
});

test("a share from one hour ago cannot be taken", async () => {
  const stored = storeShare(String(now - 3_600_000));
  expect(await takeSharedFiles()).toEqual({ files: [], unreadable: false });
  expect(stored.size).toBe(0);
});

test.each([
  ["expired", String(now - 600_001)],
  ["unstamped", undefined],
  ["malformed", "invalid"],
  ["future", String(now + 1)],
])("an invalid share (%s) is discarded", async (_, stamp) => {
  const stored = storeShare(stamp);
  expect(await takeSharedFiles()).toEqual({ files: [], unreadable: false });
  expect(stored.size).toBe(0);
});

test("a missing share stays silent and clears the cache", async () => {
  const stored = storeShare();
  vi.spyOn(caches, "match").mockResolvedValue(undefined);
  expect(await takeSharedFiles()).toEqual({ files: [], unreadable: false });
  expect(stored.size).toBe(0);
});

test("session cleanup deletes a share that cannot be parsed", async () => {
  const stored = storeShare();
  stored.set("mediwise-share", "invalid");
  await clearExpiredShare();
  expect(stored.size).toBe(0);
});

test("session cleanup still deletes an expired share on the upload page", async () => {
  vi.stubGlobal("location", { search: "?shared=1" });
  const stored = storeShare(String(now - 600_001));
  await clearExpiredShare();
  expect(stored.size).toBe(0);
});

test("a failed cache deletion still returns readable files", async () => {
  storeShare(String(now));
  vi.spyOn(caches, "delete").mockRejectedValue(new Error("Deletion failed"));
  const { files, unreadable } = await takeSharedFiles();
  expect(files.map((file) => file.name)).toEqual(["panel.pdf"]);
  expect(unreadable).toBe(false);
});

test("a failed cache read warns on upload", async () => {
  vi.stubGlobal("caches", { match: vi.fn().mockRejectedValue(new Error("Unavailable")) });
  expect(await takeSharedFiles()).toEqual({ files: [], unreadable: true });
});

test.each(["?shared=1", "?next=%2Freports%2Fupload%3Fshared%3D1"])(
  "session cleanup keeps an unparseable share for upload with %s",
  async (search) => {
    vi.stubGlobal("location", { search });
    const stored = storeShare();
    stored.set("mediwise-share", "invalid");
    await clearExpiredShare();
    expect(stored.size).toBe(1);
    expect(await takeSharedFiles()).toEqual({ files: [], unreadable: true });
    expect(stored.size).toBe(0);
  },
);

test("a rejected read skips only that file and warns about the incomplete share", async () => {
  const form = new FormData();
  form.set("sharedAt", String(Date.now()));
  const broken = new File(["missing"], "broken.pdf");
  const slice = broken.slice(0, 1);
  vi.spyOn(slice, "arrayBuffer").mockRejectedValue(new Error("Read failed"));
  vi.spyOn(broken, "slice").mockReturnValue(slice);
  form.append("files", broken);
  form.append("files", new File(["sample"], "sample.pdf"));
  vi.stubGlobal("caches", {
    match: async () => ({ formData: async () => form }),
    delete: async () => true,
  });
  const { files, unreadable } = await takeSharedFiles();
  expect(files.map((file) => file.name)).toEqual(["sample.pdf"]);
  expect(unreadable).toBe(true);
});
