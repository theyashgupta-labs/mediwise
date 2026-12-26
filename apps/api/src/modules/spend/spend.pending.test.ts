import { expect, onTestFinished, test, vi } from "vitest";
import { pendingSave } from "./spend.pending.js";

test("a paid rejection belongs to one step, owner and input until saved", () => {
  const intro = () => pendingSave<string[] | null>("intro", "alice", "profile", "hash");
  intro().keep(null);

  expect(intro().value).toBeNull();
  expect(pendingSave("summary", "alice", "profile", "hash").value).toBeUndefined();
  expect(pendingSave("intro", "bob", "profile", "hash").value).toBeUndefined();
  expect(pendingSave("intro", "alice", "profile", "changed").value).toBeUndefined();
  intro().drop();
  expect(intro().value).toBeUndefined();
});

test("another failed save does not extend the hour or remove a newer result", () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const answer = () => pendingSave<string>("assistant", "alice", "question");
  answer().keep("first");
  vi.advanceTimersByTime(3_599_999);
  const retry = answer();
  expect(retry.value).toBe("first");
  retry.keep("first");
  vi.advanceTimersByTime(1);
  expect(answer().value).toBeUndefined();

  answer().keep("second");
  retry.drop();
  expect(answer().value).toBe("second");
  answer().drop();
});

test("the fifth pending report evicts the oldest report only", () => {
  const report = (job: number) => pendingSave<number>("report", job, "report");
  const intro = pendingSave<string>("intro", "alice", "other");
  intro.keep("paid");
  for (let i = 1; i <= 5; i++) report(i).keep(i);

  expect(report(1).value).toBeUndefined();
  for (let i = 2; i <= 5; i++) {
    expect(report(i).value).toBe(i);
    report(i).drop();
  }
  const kept = pendingSave<string>("intro", "alice", "other");
  expect(kept.value).toBe("paid");
  kept.drop();
});
