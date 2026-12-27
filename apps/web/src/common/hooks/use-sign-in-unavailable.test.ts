/** @vitest-environment jsdom */
import { act, renderHook } from "@testing-library/react";
import { expect, test } from "vitest";
import { signInUnavailable, useSignInUnavailable } from "./use-sign-in-unavailable";

test("the shell sees an earlier outage and follows changes until recovery", () => {
  signInUnavailable.set("First detail");
  const { result, unmount } = renderHook(useSignInUnavailable);
  expect(result.current).toBe("First detail");
  act(() => signInUnavailable.set("Updated detail"));
  expect(result.current).toBe("Updated detail");
  act(() => signInUnavailable.set(undefined));
  expect(result.current).toBeUndefined();
  unmount();
});
