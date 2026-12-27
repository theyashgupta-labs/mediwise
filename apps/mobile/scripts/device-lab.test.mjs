import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

test("the lab bounds each health request even when the API accepts a connection but never responds", () => {
  const script = readFileSync(new URL("./device-lab.sh", import.meta.url), "utf8");
  const probe = script.split("\n").find((line) => line.includes("http://127.0.0.1:3101/health"));
  expect(probe).toMatch(/curl .*--max-time [1-9] /);
  expect(probe).toContain("-fsS");
});
