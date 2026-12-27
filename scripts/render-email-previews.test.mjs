import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

test("previews require templates and a new screenshot", ({ onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), "emails-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, "scripts/render-email-previews.mjs");
  mkdirSync(join(dir, "scripts"));
  copyFileSync(new URL("./render-email-previews.mjs", import.meta.url), script);
  const templates = join(dir, "supabase/templates");
  mkdirSync(templates, { recursive: true });
  const run = () =>
    spawnSync(process.execPath, [script], { env: { CHROME: "/usr/bin/true" }, encoding: "utf8" });
  expect(run().stderr).toContain("No email templates");
  writeFileSync(join(templates, "test.html"), '<a href="{{ .ConfirmationURL }}">Test</a>');
  writeFileSync(join(dir, "docs/design/emails/test.png"), "old");
  const result = run();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("screenshot");
});
