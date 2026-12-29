import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { runStatic } from "./eval-static.mjs";

test("empty candidate patches get no score", async ({ onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), "static-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "E1-1.diff"), "");
  writeFileSync(join(dir, "E1-1.json"), JSON.stringify({ base: "aaaaaaa", passed: true }));
  const log = vi.fn();
  const gh = () => {
    throw new Error("Unexpected dispatch");
  };
  expect(await runStatic(dir, { gh, log })).toBe(false);
  expect(log).toHaveBeenCalledWith("E1-1 NOT SCORED");
});
