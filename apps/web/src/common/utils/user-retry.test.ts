import { expect, test, vi } from "vitest";
import { userRetry } from "./user-retry";

test("each user retry notifies current subscribers before returning", () => {
  const listener = vi.fn();
  const unsubscribe = userRetry.subscribe(listener);
  try {
    userRetry.notify();
    expect(listener).toHaveBeenCalledOnce();
    userRetry.notify();
    expect(listener).toHaveBeenCalledTimes(2);
  } finally {
    unsubscribe();
  }
  userRetry.notify();
  expect(listener).toHaveBeenCalledTimes(2);
});
