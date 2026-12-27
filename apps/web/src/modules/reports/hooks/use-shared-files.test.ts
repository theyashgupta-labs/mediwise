/** @vitest-environment jsdom */
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { validateUploadSearch } from "../config/shared-files";
import { useSharedFiles } from "./use-shared-files";

afterEach(() => vi.unstubAllGlobals());

test("dismissing a partial share warning preserves the count of readable files", async () => {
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
  const form = new FormData();
  form.set("sharedAt", String(Date.now()));
  form.append("files", new File([], "missing.pdf"));
  form.append("files", new File(["sample"], "sample.pdf"));
  vi.stubGlobal("caches", {
    match: async () => ({ formData: async () => form }),
    delete: async () => true,
  });
  const added: File[] = [];
  const { result, unmount } = renderHook(() => useSharedFiles((files) => added.push(...files)), {
    wrapper: ({ children }) => createElement(RouterContextProvider, { router }, children),
  });
  await waitFor(() => expect(result.current.unreadable).toBe(true));
  expect(added.map((file) => file.name)).toEqual(["sample.pdf"]);
  act(() => result.current.dismiss());
  expect(result.current.unreadable).toBe(false);
  expect(result.current.count).toBe(1);
  unmount();
});
