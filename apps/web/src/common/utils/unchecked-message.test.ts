import { expect, test } from "vitest";
import { uncheckedMessage } from "./unchecked-message";

test("only a range warning alone replaces the page warning", () => {
  const text = { unchecked: "Page.", unreadRanges: "Range." };
  expect(uncheckedMessage(text)).toBe("Page.");
  expect(uncheckedMessage(text, "range")).toBe("Range.");
  expect(uncheckedMessage(text, "both")).toBe("Range. Page.");
});
