import { expect, onTestFinished, test, vi } from "vitest";
import { pendingRequest, pendingSave, purgePendingSaves } from "./spend.pending.js";

test("a paid rejection belongs to one step, owner and input until saved", () => {
  const intro = () => pendingSave<string[] | null>("intro", "alice", "profile", "hash");
  intro().keep(null, "alice");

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
  answer().keep("first", "alice");
  vi.advanceTimersByTime(3_599_999);
  const retry = answer();
  expect(retry.value).toBe("first");
  retry.keep("first", "alice");
  vi.advanceTimersByTime(1);
  expect(answer().value).toBeUndefined();

  answer().keep("second", "alice");
  retry.drop();
  expect(answer().value).toBe("second");
  answer().drop();
});

test("101 paid questions do not evict a kept assistant answer", () => {
  const userId = "busy";
  const answer = pendingSave<string>("assistant", userId, "question");
  answer.keep("saved answer", userId);
  for (let i = 0; i < 101; i++) {
    pendingSave<boolean>("paid", userId, "profile", String(i), "Which report?").keep(true, userId);
  }

  expect(answer.value).toBe("saved answer");
  purgePendingSaves(userId);
});

test("purging an account removes its paid question", () => {
  const userId = "deleted";
  const paid = () => pendingSave<boolean>("paid", userId, "profile", "id", "Which report?");
  paid().keep(true, userId);
  expect(paid().value).toBe(true);

  purgePendingSaves(userId);
  expect(paid().value).toBeUndefined();
});

test("the fifth pending report evicts the oldest report only", () => {
  const report = (job: number) => pendingSave<number>("report", job, "report");
  const intro = pendingSave<string>("intro", "alice", "other");
  intro.keep("paid", "alice");
  for (let i = 1; i <= 5; i++) report(i).keep(i, "alice");

  expect(report(1).value).toBeUndefined();
  for (let i = 2; i <= 5; i++) {
    expect(report(i).value).toBe(i);
    report(i).drop();
  }
  const kept = pendingSave<string>("intro", "alice", "other");
  expect(kept.value).toBe("paid");
  kept.drop();
});

test("the oldest of 21 pending study jobs stays until the 101st job evicts it", () => {
  const studies = (job: number) => pendingSave<number>("studies", job, "report");
  for (let i = 1; i <= 21; i++) studies(i).keep(i, "alice");
  expect(studies(1).value).toBe(1);

  for (let i = 22; i <= 100; i++) studies(i).keep(i, "alice");
  expect(studies(1).value).toBe(1);
  studies(101).keep(101, "alice");
  expect(studies(1).value).toBeUndefined();
  for (let i = 2; i <= 101; i++) {
    expect(studies(i).value).toBe(i);
    studies(i).drop();
  }
});

test("a purge removes only the owner's entries and blocks their unfinished saves", () => {
  const answer = (userId: string) => pendingSave<string>("assistant", userId, "question");
  const unfinished = pendingSave<string>("report", "job", "report");
  answer("alice").keep("old", "alice");
  answer("bob").keep("other", "bob");

  purgePendingSaves("alice");
  unfinished.keep("late", "alice");
  expect(answer("alice").value).toBeUndefined();
  expect(pendingSave("report", "job", "report").value).toBeUndefined();
  expect(answer("bob").value).toBe("other");

  answer("alice").keep("new", "alice");
  expect(answer("alice").value).toBe("new");
  answer("alice").drop();
  answer("bob").drop();
});

test("a purge blocks only unfinished requests with a matching tag", () => {
  const request = pendingRequest();
  purgePendingSaves("removed", "reports:family");
  request("summary", "episode").keep("late", "alice", "family", "episode", "removed");
  request("intro", "family").keep("late", "alice", "family", "reports:family");
  request("report", "other").keep("paid", "alice", "family", "other");

  expect(pendingSave("summary", "episode").value).toBeUndefined();
  expect(pendingSave("intro", "family").value).toBeUndefined();
  const other = pendingSave("report", "other");
  expect(other.value).toBe("paid");
  other.drop();
});

test("forgetting an old purge cannot allow an earlier save to survive", () => {
  const answer = () => pendingSave<string>("assistant", "alice", "old question");
  const unfinished = answer();
  purgePendingSaves("alice");
  for (let i = 0; i < 1024; i++) purgePendingSaves(String(i));

  unfinished.keep("late", "alice");
  expect(answer().value).toBeUndefined();
});
