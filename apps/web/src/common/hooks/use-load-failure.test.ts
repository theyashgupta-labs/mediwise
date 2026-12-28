/** @vitest-environment jsdom */
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { ProblemError } from "@/common/utils/problem-error";
import { useLoadFailure } from "./use-load-failure";
import { signInUnavailable } from "./use-sign-in-unavailable";

function renderRefresh(initialProps: Error | null) {
  return renderHook((error: Error | null) => useLoadFailure("one", { data: {}, error }), {
    initialProps,
  });
}

afterEach(() => {
  cleanup();
  signInUnavailable.set(undefined);
});

test.each([
  ["network", undefined],
  [408, undefined],
  [500, undefined],
  [503, undefined],
  [401, "error"],
  [403, "error"],
  [404, "notFound"],
  [429, "error"],
] as const)("a failed refresh with %s selects the expected page", (status, expected) => {
  const error = status === "network" ? new Error("Offline") : new ProblemError("Failed", status);
  const { result } = renderRefresh(error);
  expect(result.current).toBe(expected);
});

test("a refusal hides cached data through further failures until a successful load", () => {
  const { result, rerender } = renderRefresh(new ProblemError("Forbidden", 403));
  expect(result.current).toBe("error");
  rerender(new ProblemError("Failed", 500));
  expect(result.current).toBe("error");
  rerender(new Error("Offline"));
  expect(result.current).toBe("error");
  rerender(null);
  expect(result.current).toBeUndefined();
  rerender(new ProblemError("Failed", 500));
  expect(result.current).toBeUndefined();
});

test("a refusal does not hide cached data for another id", () => {
  const { result, rerender } = renderHook(
    (id: string) => {
      const error = new ProblemError("Failed", id === "one" ? 404 : 500);
      return useLoadFailure(id, { data: {}, error });
    },
    { initialProps: "one" },
  );
  expect(result.current).toBe("notFound");
  rerender("two");
  expect(result.current).toBeUndefined();
});

test("a sign-in outage treats a failed refresh as a refusal until a successful load", () => {
  signInUnavailable.set("Unavailable");
  const { result, rerender } = renderRefresh(null);
  expect(result.current).toBeUndefined();
  rerender(new Error("Offline"));
  expect(result.current).toBe("error");
  act(() => signInUnavailable.set(undefined));
  expect(result.current).toBe("error");
  rerender(null);
  expect(result.current).toBeUndefined();
});

test.each([
  [new Error("Offline"), "error"],
  [new ProblemError("Failed", 500), "error"],
  [new ProblemError("Missing", 404), "notFound"],
] as const)("a first load without data handles %s", (error, expected) => {
  const { result } = renderHook(() => useLoadFailure("one", { data: undefined, error }));
  expect(result.current).toBe(expected);
});
