import { beforeEach, expect, test, vi } from "vitest";
import { deleteMe, exportMe } from "./me.service.js";

const edge = vi.hoisted(() => ({
  list: vi.fn(),
  snapshot: vi.fn(),
  current: vi.fn(),
  sign: vi.fn(),
  order: [] as string[],
  queued: ["earlier"],
  files: Array.from({ length: 1001 }, (_, i) => String(i)),
  remove: vi.fn(),
  deleteUser: vi.fn(),
}));

vi.mock("./me.repo.js", () => ({
  exportByOwner: edge.snapshot,
  listFilePathsByOwner: edge.current,
  deleteAllByOwner: async () => {
    edge.order.push("rows");
    edge.queued.push(...edge.files);
  },
}));

vi.mock("../../lib/supabase.js", () => ({
  supabase: {
    auth: { admin: { deleteUser: edge.deleteUser } },
  },
}));

vi.mock("../../lib/storage.js", () => ({
  remove: edge.remove,
  createSignedDownloadUrls: edge.sign,
}));

vi.mock("../storage-deletions/storage-deletions.repo.js", () => ({
  listRemovablePaths: edge.list,
  finishDeletions: async () => {},
}));

beforeEach(() => {
  edge.order.length = 0;
  edge.queued = ["earlier"];
  edge.remove.mockReset();
  edge.deleteUser.mockReset().mockImplementation(async () => {
    edge.order.push("auth");
    return { error: null };
  });
  edge.snapshot.mockResolvedValue({ data: {}, files: [original] });
  edge.current.mockReset();
  edge.sign
    .mockReset()
    .mockImplementation(async (files: { path: string }[]) =>
      files.map((file) => ({ ...file, url: `https://signed.example/${file.path}` })),
    );
  edge.list.mockImplementation(async (after?: string) =>
    edge.queued.slice(after ? edge.queued.indexOf(after) + 1 : 0).slice(0, 1000),
  );
});

const original = {
  id: "f1",
  reportId: "r1",
  name: "report.pdf",
  path: "old.pdf",
  skipReason: null,
};
const trimmed = { ...original, path: "trimmed.pdf" };
const download = { reportId: "r1", name: "report.pdf", url: "https://signed.example/trimmed.pdf" };

test("the export includes the trimmed PDF when storage can no longer sign the original", async () => {
  edge.sign.mockResolvedValueOnce([]);
  edge.current.mockResolvedValue([trimmed]);
  expect((await exportMe("owner", true)).files).toEqual([download]);
});

test("the export replaces a signed original when the trim finishes during signing", async () => {
  edge.current.mockResolvedValue([trimmed]);
  expect((await exportMe("owner", true)).files).toEqual([download]);
});

test("the export never signs a file marked as duplicate in the first snapshot", async () => {
  const duplicate = { ...original, skipReason: "duplicate" };
  edge.snapshot.mockResolvedValue({ data: {}, files: [duplicate] });
  edge.current.mockResolvedValue([duplicate]);
  expect((await exportMe("owner", true)).files).toEqual([]);
  expect(edge.sign).not.toHaveBeenCalled();
});

test("the export discards the link for a file marked as duplicate during signing", async () => {
  edge.current.mockResolvedValue([{ ...original, skipReason: "duplicate" }]);
  expect((await exportMe("owner", true)).files).toEqual([]);
});

test("the export omits a file marked as identity during signing", async () => {
  edge.current.mockResolvedValue([{ ...original, skipReason: "identity" }]);
  expect((await exportMe("owner", true)).files).toEqual([]);
});

test("the export signs unchanged paths once and omits a missing object", async () => {
  const missing = { ...original, id: "f2", path: "missing.pdf" };
  edge.snapshot.mockResolvedValue({ data: {}, files: [trimmed, missing] });
  edge.current.mockResolvedValue([trimmed, missing]);
  edge.sign.mockResolvedValueOnce([{ ...trimmed, ...download }]);
  expect((await exportMe("owner", true)).files).toEqual([download]);
  expect(edge.sign).toHaveBeenCalledTimes(1);
});

test("the export excludes a later upload to the same report when retrying a trim", async () => {
  edge.current.mockResolvedValue([{ ...original, id: "f2", path: "later.pdf" }, trimmed]);
  expect((await exportMe("owner", true)).files).toEqual([download]);
});

test("the export rechecks every file when another trim finishes during a retry", async () => {
  const second = { ...original, id: "f2", path: "second.pdf" };
  edge.snapshot.mockResolvedValue({ data: {}, files: [original, second] });
  edge.current
    .mockResolvedValueOnce([trimmed, second])
    .mockResolvedValue([{ ...trimmed, path: "final.pdf" }]);
  expect((await exportMe("owner", true)).files).toEqual([
    { ...download, url: "https://signed.example/final.pdf" },
  ]);
});

test("account deletion still deletes the auth user when the queue cannot be read", async () => {
  edge.list.mockRejectedValueOnce(new Error("offline"));
  await deleteMe("owner");
  expect(edge.order).toEqual(["rows", "auth"]);
});

test("account deletion commits rows and revokes sign-in before file cleanup", async () => {
  edge.remove.mockImplementation(async (paths: string[]) => {
    edge.order.push(String(paths.length));
    if (paths.includes("earlier")) throw new Error("offline");
  });
  await deleteMe("owner");
  expect(edge.order).toEqual(["rows", "auth", "1000", "1000", "2"]);
  const paths = ["earlier", ...edge.files];
  expect(edge.remove.mock.calls.flat(2)).toEqual([...paths.slice(0, 1000), ...paths]);
});

test("deleting an account revokes sign-in even when storage never responds", async () => {
  vi.useFakeTimers();
  try {
    edge.queued = [];
    edge.remove.mockReturnValue(new Promise<void>(() => {}));
    let failure: unknown;
    void deleteMe("owner").catch((error: unknown) => {
      failure = error;
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(failure).toBeUndefined();
    expect(edge.order).toEqual(["rows", "auth"]);
    expect(edge.remove).toHaveBeenCalledWith(edge.files.slice(0, 1000));
    expect(edge.deleteUser).toHaveBeenCalledWith("owner");
  } finally {
    vi.useRealTimers();
  }
});

test("account deletion drains storage before reporting a sign-in failure", async () => {
  edge.deleteUser.mockRejectedValueOnce(new Error("offline"));
  await expect(deleteMe("owner")).rejects.toMatchObject({ status: 502 });
  expect(edge.remove.mock.calls.flat(2)).toEqual(["earlier", ...edge.files]);
});
