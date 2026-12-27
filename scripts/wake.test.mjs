import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

test("a grep read error cannot confirm zero requests", () => {
  const script = readFileSync(new URL("./wake.test.sh", import.meta.url), "utf8");
  const hits = script.match(/^hits\(\) \{.*?^\}/ms)[0];
  const probe = `lab=mock
    die() { exit 1; }
    grep() { echo 0; return "$status"; }
    ${hits}
    hits /health 0 || exit 1`;
  const run = (status) => spawnSync("bash", ["-c", probe], { env: { status } }).status;
  expect(run("1")).toBe(0);
  expect(run("2")).toBe(1);
});
