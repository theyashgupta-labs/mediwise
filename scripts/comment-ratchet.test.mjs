import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { checkCommentCount } from "./comment-ratchet.mjs";

test("a zero baseline still requires production source files", ({ onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), "comments-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "only.test.ts"), "");
  expect(checkCommentCount(dir, 0)).toBe(1);
  writeFileSync(join(dir, "source.ts"), "export {};");
  expect(checkCommentCount(dir, 0)).toBe(0);
});
