/** @vitest-environment jsdom */
import { beforeEach, expect, test } from "vitest";
import {
  AccountChangedError,
  identifyAccount,
  startNewAccount,
  watchAccount,
} from "./account-generation";

beforeEach(() => {
  startNewAccount();
});

test("sign-out without an identified account leaves work in progress active", () => {
  const { signal, check } = watchAccount();
  startNewAccount(null);
  expect(signal.aborted).toBe(false);
  expect(check).not.toThrow();
});

test("sign-out of an identified account aborts work in progress", () => {
  identifyAccount("sample-user");
  const { signal, check } = watchAccount();
  startNewAccount(null);
  expect(signal.aborted).toBe(true);
  expect(check).toThrow(AccountChangedError);
});
