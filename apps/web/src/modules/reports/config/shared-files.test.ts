import { afterEach, expect, test, vi } from "vitest";
import { sharedFilesLine, takeSharedFiles, validateUploadSearch } from "./shared-files";

test("the upload page keeps the shared flag and drops other search values", () => {
  expect(validateUploadSearch({ shared: 1, other: "x" })).toEqual({ shared: 1 });
  expect(validateUploadSearch({ shared: "1" })).toEqual({ shared: 1 });
  expect(validateUploadSearch({ shared: "yes" })).toEqual({});
});

test("the shared files line counts one file and many files", () => {
  expect(sharedFilesLine(1)).toBe(
    "We added 1 file from another app. Check the profile. Then select Read my report.",
  );
  expect(sharedFilesLine(3)).toMatch(/^We added 3 files from another app\./);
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
  const stored = new Map([["mediwise-share", form]]);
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
  const files = await takeSharedFiles();
  expect(files.map((file) => file.name)).toEqual(["panel.pdf"]);
  expect(stored.size).toBe(0);
});

test("a share from one hour ago cannot be taken", async () => {
  const stored = storeShare(String(now - 3_600_000));
  expect(await takeSharedFiles()).toEqual([]);
  expect(stored.size).toBe(0);
});

test.each([
  ["expired", String(now - 600_001)],
  ["unstamped", undefined],
  ["malformed", "invalid"],
  ["future", String(now + 1)],
])("an invalid share (%s) is discarded", async (_, stamp) => {
  const stored = storeShare(stamp);
  expect(await takeSharedFiles()).toEqual([]);
  expect(stored.size).toBe(0);
});
