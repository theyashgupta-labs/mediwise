import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

test("the lab bounds each health request even when the API accepts a connection but never responds", () => {
  const script = readFileSync(new URL("./device-lab.sh", import.meta.url), "utf8");
  const probe = script.split("\n").find((line) => line.includes("http://127.0.0.1:3101/health"));
  expect(probe).toMatch(/curl .*--max-time [1-9] /);
  expect(probe).toContain("-fsS");
});

test("a failed media query cannot launch a share with partial output", () => {
  const script = readFileSync(new URL("./device-lab.sh", import.meta.url), "utf8");
  const share = script.match(/^send_share\(\) \{.*?^\}/ms)[0];
  const result = spawnSync("bash", [
    "-c",
    `set -euo pipefail
    adb() {
      if [[ $2 == content ]]; then
        echo "_id=42, _display_name=sample-2025.pdf"
        return 1
      fi
      echo launched
    }
    ${share}
    send_share || exit 1`,
  ]);
  expect(result.status).toBe(1);
  expect(result.stdout.toString()).toBe("");
});

test("the lab requires HOME before it creates a workspace", () => {
  const script = readFileSync(new URL("./device-lab.sh", import.meta.url), "utf8");
  const setup = script.match(/^setup\(\) \{.*?^\}/ms)[0];
  const probe = `set -eu\nmkdir() { exit 2; }\n${setup}\nsetup`;
  const result = spawnSync("/bin/bash", ["-c", probe], {
    env: { HOME: "", PATH: "/missing" },
    encoding: "utf8",
  });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("HOME");
});

test("Maestro success requires a report with a test case", ({ onTestFinished }) => {
  const script = readFileSync(new URL("./device-lab.sh", import.meta.url), "utf8");
  const step = script.match(/^run_step\(\) \{.*?^\}/ms)[0];
  const cwd = mkdtempSync(join(tmpdir(), "flow-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const probe = `set -euo pipefail
    private=$PWD platform=ios device=mock work=$PWD email=mock
    maestro() { echo "$xml" > report.xml; }
    ${step}
    run_step launch || exit 1`;
  const run = (xml) => spawnSync("bash", ["-c", probe], { cwd, env: { xml } }).status;
  expect(run("<testsuite/>")).toBe(1);
  expect(run("<testsuite><testcase/></testsuite>")).toBe(0);
});
