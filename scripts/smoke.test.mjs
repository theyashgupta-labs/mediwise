import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";

function smoke(fault) {
  const dir = mkdtempSync(join(tmpdir(), "smoke-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, "curl"),
    `#!/bin/bash
case "$*" in
  */health)
    while [[ $# -gt 0 && $1 != -D ]]; do shift; done
    : > "$2"
    echo '{"status":"ok"}' > "$4"
    echo 200 ;;
  */share/*) echo 404 ;;
  */auth/*)
    if [[ $fault == token ]]; then echo '{}'; else echo '{"access_token":"abc"}'; fi ;;
  */me) echo '{"email":"demo@example.invalid"}'; if [[ $fault == me ]]; then exit 18; fi ;;
  *POST*)
    if [[ $fault == profile ]]; then echo '{}'; else echo '{"id":"sample"}'; fi ;;
  */reports*)
    if [[ $fault == empty ]]; then exit 0; fi
    if [[ $fault == reports ]]; then echo '{}'; else echo '{"items":[]}'; fi ;;
  */export.csv) printf '\\357\\273\\277Type,'; if [[ $fault == csv ]]; then exit 18; fi ;;
  *DELETE*) exit 0 ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o700 },
  );
  if (fault === "headers") {
    writeFileSync(join(dir, "grep"), "#!/bin/sh\nexit 2\n", { mode: 0o700 });
  }
  if (fault === "credentials") {
    writeFileSync(
      join(dir, "jq"),
      `#!/bin/bash
if [[ $1 == -n ]]; then exit 2; fi
PATH="$original" exec jq "$@"
`,
      { mode: 0o700 },
    );
  }
  return spawnSync("bash", [join(import.meta.dirname, "smoke.sh")], {
    encoding: "utf8",
    env: {
      PATH: dir + ":" + process.env.PATH,
      original: process.env.PATH,
      API_URL: "https://api.invalid",
      SUPABASE_URL: "https://auth.invalid",
      SUPABASE_ANON_KEY: "fake",
      SMOKE_EMAIL: "demo@example.invalid",
      SMOKE_PASSWORD: "fake",
      fault,
    },
  });
}

test("complete responses pass the smoke test", () => {
  const result = smoke("");
  expect(result.status, result.stderr).toBe(0);
});

test.each([
  ["headers", "headers"],
  ["credentials", "Prepare sign in"],
  ["token", "sign in"],
  ["profile", "POST /profiles"],
  ["reports", "GET /reports"],
  ["empty", "GET /reports"],
  ["me", "GET /me"],
  ["csv", "export.csv"],
])("an incomplete %s response stops the smoke test", (fault, step) => {
  const result = smoke(fault);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(step);
  expect(result.stdout).not.toContain("smoke test passed");
});
