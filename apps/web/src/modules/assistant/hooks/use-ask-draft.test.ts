/** @vitest-environment jsdom */
import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { askDraft, clearAskDraft } from "../config/ask-draft";
import { useAskDraft } from "./use-ask-draft";

afterEach(clearAskDraft);

test("a resolved profile mismatch discards the panel draft even if its owner returns", () => {
  askDraft.set("Panel question", "first");
  const { result, rerender } = renderHook((id: string) => useAskDraft(id, undefined, true), {
    initialProps: "second",
  });
  expect(result.current.draft).toBe("");
  rerender("first");
  expect(result.current.draft).toBe("");
});

test("an edited draft stays hidden without a profile and never crosses a switch", () => {
  const initialProps: { id?: string } = { id: "first" };
  const { result, rerender } = renderHook(
    ({ id }: typeof initialProps) => useAskDraft(id, undefined),
    { initialProps },
  );
  act(() => result.current.setDraft("Edited question"));
  rerender({});
  expect(result.current.draft).toBe("");
  rerender({ id: "first" });
  expect(result.current.draft).toBe("Edited question");
  rerender({ id: "second" });
  expect(result.current.draft).toBe("");
  rerender({ id: "first" });
  expect(result.current.draft).toBe("");
});
