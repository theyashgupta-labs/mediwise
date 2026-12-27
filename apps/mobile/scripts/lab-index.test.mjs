import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { record } from "./lab-index.mjs";

test("the index keeps both platforms and numeric durations after a failure", () => {
  const dir = mkdtempSync(join(tmpdir(), "lab-"));
  try {
    const path = join(dir, "index.json");
    record(path, "abc");
    record(path, "abc", "ios", "launch", "fail", "1500");
    record(path, "abc", "android", "launch", "pass", "200");
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      commit: "abc",
      flows: [
        { platform: "ios", name: "launch", status: "fail", durationMs: 1500 },
        { platform: "android", name: "launch", status: "pass", durationMs: 200 },
      ],
    });
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("an incomplete flow cannot corrupt the index", ({ onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), "lab-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "index.json");
  expect(() => record(path, "")).toThrow(/commit/);
  record(path, "abc");
  for (const flow of [
    ["", "launch", "pass", "100"],
    ["ios", "", "pass", "100"],
    ["ios", "launch", "unknown", "100"],
    ["ios", "launch", "pass", ""],
    ["ios", "launch", "pass", "bad"],
  ]) {
    expect(() => record(path, "abc", ...flow)).toThrow(/flow/);
  }
  expect(JSON.parse(readFileSync(path, "utf8")).flows).toEqual([]);
});
