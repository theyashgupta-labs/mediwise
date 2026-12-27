import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";

const sampleDelete = "https://api.invalid/profiles/sample\n";

function smoke(fault) {
  const dir = mkdtempSync(join(tmpdir(), "smoke-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const deletes = join(dir, "deletes");
  writeFileSync(deletes, "");
  writeFileSync(
    join(dir, "curl"),
    `#!/bin/bash
case "$*" in
  *DELETE*)
    echo "\${!#}" >> "$deletes"
    if [[ $fault == deleteTerm ]]; then
      kill -TERM "$smoke_pid" "$$"
      echo complete >> "$deletes"
    fi
    if [[ $fault == cleanup || $fault == delete ]]; then exit 22; fi ;;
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
    if [[ $fault == profile ]]; then echo '{}'; else echo '{"id":"sample"}'; fi
    if [[ $fault == postTerm ]]; then kill -TERM "$smoke_pid"; fi
    if [[ $fault == post ]]; then exit 18; fi ;;
  */reports*)
    if [[ $fault == empty ]]; then exit 0; fi
    if [[ $fault == reports || $fault == cleanup ]]; then echo '{}'; else echo '{"items":[]}'; fi ;;
  */export.csv)
    if [[ $fault == term ]]; then kill -TERM "$PPID"; fi
    printf '\\357\\273\\277Type,'; if [[ $fault == csv ]]; then exit 18; fi ;;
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
  const script = join(import.meta.dirname, "smoke.sh");
  const result = spawnSync("bash", ["-c", 'export smoke_pid=$$; exec bash "$0"', script], {
    encoding: "utf8",
    env: {
      PATH: dir + ":" + process.env.PATH,
      original: process.env.PATH,
      API_URL: "https://api.invalid",
      SUPABASE_URL: "https://auth.invalid",
      SUPABASE_ANON_KEY: "fake",
      SMOKE_EMAIL: "demo@example.invalid",
      SMOKE_PASSWORD: "fake",
      deletes,
      fault,
    },
  });
  return { ...result, deletes: readFileSync(deletes, "utf8") };
}

test("complete responses pass the smoke test", () => {
  const result = smoke("");
  expect(result.status, result.stderr).toBe(0);
  expect(result.deletes).toBe(sampleDelete);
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
  expect(result.deletes).toBe(["reports", "empty", "csv"].includes(fault) ? sampleDelete : "");
});

test.each(["cleanup", "delete"])("a failed %s request reports the profile path once", (fault) => {
  const result = smoke(fault);
  expect(result.status).toBe(1);
  if (fault === "cleanup") expect(result.stderr).toContain("FAIL  GET /reports");
  expect(result.stderr).toContain("FAIL  DELETE /profiles/sample");
  expect(result.deletes).toBe(sampleDelete);
});

test("TERM after profile creation deletes the profile once", () => {
  const result = smoke("term");
  expect(result.status).toBe(143);
  expect(result.deletes).toBe(sampleDelete);
});

test("TERM during POST deletes the returned profile once", () => {
  const result = smoke("postTerm");
  expect(result.status).toBe(143);
  expect(result.deletes).toBe(sampleDelete);
});

test("a failed POST with a valid id deletes the returned profile once", () => {
  const result = smoke("post");
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("FAIL  POST /profiles");
  expect(result.deletes).toBe(sampleDelete);
});

test("DELETE completes once when the script and curl receive TERM", () => {
  const result = smoke("deleteTerm");
  expect(result.status).toBe(0);
  expect(result.deletes).toBe(sampleDelete + "complete\n");
});
