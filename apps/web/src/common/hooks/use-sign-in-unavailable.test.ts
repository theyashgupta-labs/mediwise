/** @vitest-environment jsdom */
import { act, renderHook } from "@testing-library/react";
import { expect, test } from "vitest";
import { signInUnavailable, useSignInUnavailable } from "./use-sign-in-unavailable";

test("every clear counts even when the message is already empty", () => {
  const before = signInUnavailable.clearCount();
  signInUnavailable.set("Unavailable");
  expect(signInUnavailable.clearCount()).toBe(before);
  signInUnavailable.set(undefined);
  signInUnavailable.set(undefined);
  expect(signInUnavailable.clearCount()).toBe(before + 2);
});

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
