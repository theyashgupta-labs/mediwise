/** @vitest-environment jsdom */
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { validateUploadSearch } from "../config/shared-files";
import { useSharedFiles } from "./use-shared-files";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function openShare(names: string[], age = 0) {
  const form = new FormData();
  form.set("sharedAt", String(Date.now() - age));
  for (const name of names) form.append("files", new File(["report"], name));
  const match = vi.fn(async () => ({ formData: async () => form }));
  const clear = vi.fn(async () => true);
  vi.stubGlobal("caches", { match, delete: clear });

  const root = createRootRoute();
  const app = createRoute({ getParentRoute: () => root, id: "_app" });
  const upload = createRoute({
    getParentRoute: () => app,
    path: "reports/upload",
    validateSearch: validateUploadSearch,
  });
  const router = createRouter({
    routeTree: root.addChildren([app.addChildren([upload])]),
    history: createMemoryHistory({ initialEntries: ["/reports/upload?shared=1"] }),
  });
  await router.load();
  const add = vi.fn();
  const { result } = renderHook(() => useSharedFiles(add), {
    reactStrictMode: true,
    wrapper: ({ children }) => (
      <RouterContextProvider router={router}>{children}</RouterContextProvider>
    ),
  });
  await waitFor(() => expect(router.history.location.href).toBe("/reports/upload"));
  return { result, add, match, clear };
}

test("StrictMode reads and clears the share once and waits for Add", async () => {
  const names = ["one.pdf", "two.pdf"];
  const { result, add, match, clear } = await openShare(names);
  expect(match).toHaveBeenCalledTimes(1);
  expect(clear).toHaveBeenCalledTimes(1);
  expect(result.current.pending.map((file) => file.name)).toEqual(names);
  expect(result.current.unreadable).toBe(false);
  expect(add).not.toHaveBeenCalled();
});

test.each([
  { kind: "empty", names: [], age: 0 },
  { kind: "expired", names: ["old.pdf"], age: 600_001 },
])("an $kind share leaves no files to confirm", async ({ names, age }) => {
  const { result, add } = await openShare(names, age);
  expect(result.current.pending).toEqual([]);
  expect(result.current.count).toBe(0);
  expect(result.current.unreadable).toBe(false);
  expect(add).not.toHaveBeenCalled();
});
