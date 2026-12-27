import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

test("empty chunks and invalid byte limits fail the size check", ({ onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), "bundle-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, "scripts/bundle-size.mjs");
  mkdirSync(join(dir, "scripts"));
  copyFileSync(new URL("./bundle-size.mjs", import.meta.url), script);
  const dist = join(dir, "apps/web/dist");
  mkdirSync(join(dist, ".vite"), { recursive: true });
  const chunk = { src: "index.html", file: "app.js" };
  writeFileSync(join(dist, ".vite/manifest.json"), JSON.stringify({ "index.html": chunk }));
  const run = (content, size) => {
    writeFileSync(join(dist, "app.js"), content);
    const limits = { "web index.html": size, "web first load": 100 };
    writeFileSync(join(dir, "scripts/bundle-size.json"), JSON.stringify(limits));
    return spawnSync(process.execPath, [script]).status;
  };
  expect(run("app", 100)).toBe(0);
  expect(run("", 100)).toBe(1);
  expect(run("app", "invalid")).toBe(1);
});
