import { expect, test, vi } from "vitest";
import { commandPassed, evaluate } from "./eval-pattern.mjs";

test("a batch needs a task and at least one scored check per successful session", () => {
  const next = () => ({ ok: true, cost: 0, scores: {} });
  expect(evaluate(next, vi.fn(), { ids: [] })).toBe(false);
  expect(evaluate(next, vi.fn(), { ids: ["E1"] })).toBe(false);
  const unscored = () => ({ ...next(), scores: { lint: "NOT SCORED" } });
  expect(evaluate(unscored, vi.fn(), { ids: ["E1"] })).toBe(false);
});

test("a signal cannot count as an expected failing test", () => {
  const result = { status: null, signal: "SIGKILL" };
  expect(() => commandPassed(result)).toThrow(/SIGKILL/);
  expect(commandPassed({ status: 1 })).toBe(false);
  expect(commandPassed({ status: 0 })).toBe(true);
});

test("a replay requires one successful attempt for each task", () => {
  const options = { ids: ["W1"], replay: true };
  const pass = () => ({ cost: 0, ok: true, scores: { route: true } });
  const fail = () => ({ ...pass(), scores: { route: false } });
  expect(evaluate(pass, vi.fn(), options)).toBe(true);
  expect(evaluate(fail, vi.fn(), options)).toBe(false);
  expect(evaluate(pass, vi.fn(), { ...options, spent: 5 })).toBe(false);
});

test.each([126, 127])("a missing or unusable command cannot score with exit %i", (status) => {
  expect(() => commandPassed({ status })).toThrow(/command/i);
});
