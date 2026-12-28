/** @vitest-environment jsdom */
import { QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { createElement } from "react";
import { toast } from "sonner";
import { afterEach, expect, test } from "vitest";
import { startNewAccount } from "@/common/utils/account-generation";
import { queryClient } from "@/config/query-client";
import { fakeNetwork, problem, resetApp } from "@/test/render-app";
import { useFlagQuestion } from "./use-questions";

afterEach(resetApp);

test("a dropped flag answer shows no toast", async () => {
  fakeNetwork({
    "POST /questions/sample/flag": () => {
      startNewAccount();
      return { id: "sample" };
    },
  });
  const { result } = renderHook(() => useFlagQuestion("profile"), {
    wrapper: ({ children }) =>
      createElement(QueryClientProvider, { client: queryClient }, children),
  });
  await act(async () => {
    await expect(result.current.mutateAsync("sample")).rejects.toThrow();
  });
  expect(toast.getToasts()).toEqual([]);
  fakeNetwork({ "POST /questions/sample/flag": () => problem(403, "Sample refusal") });
  await act(async () => {
    await expect(result.current.mutateAsync("sample")).rejects.toMatchObject({ status: 403 });
  });
  expect(toast.getToasts()).toMatchObject([{ type: "error", title: "Sample refusal" }]);
});
