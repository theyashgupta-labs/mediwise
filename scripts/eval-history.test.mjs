import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { runHistory } from "./eval-history.mjs";

test("history replay fails without a record for the selected task", ({ onTestFinished }) => {
  const replay = mkdtempSync(join(tmpdir(), "history-"));
  onTestFinished(() => rmSync(replay, { recursive: true, force: true }));
  expect(() => runHistory({ only: "H1", replay })).toThrow(/No records for H1/);
});
