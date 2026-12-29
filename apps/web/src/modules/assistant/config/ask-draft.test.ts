import { afterEach, expect, test } from "vitest";
import { askDraft, clearAskDraft } from "./ask-draft";

afterEach(clearAskDraft);

test("the panel stores the draft with its profile and discards unowned text", () => {
  askDraft.set("Sample question", "first");
  expect(askDraft.get()).toEqual({ value: "Sample question", profileId: "first" });
  askDraft.set("Other question", undefined);
  expect(askDraft.get()).toBeUndefined();
});
