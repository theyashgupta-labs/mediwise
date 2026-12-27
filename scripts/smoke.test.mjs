import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";

const sampleDelete = "https://api.invalid/profiles/sample\n";

function smoke(fault, signal = "") {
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
    if [[ $fault == DELETE ]]; then kill -s "$signal" -- "-$smoke_pid" || exit 2; fi
    if [[ $fault == cleanup || $fault == delete ]]; then exit 22; fi
    if [[ -n $signal ]]; then echo complete >> "$deletes"; fi ;;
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
    if [[ $fault == POST ]]; then kill -s "$signal" -- "-$smoke_pid" || exit 2; fi
    if [[ $fault == profile ]]; then echo '{}'; else echo '{"id":"sample"}'; fi
    if [[ $fault == post ]]; then exit 18; fi ;;
  */reports*)
    if [[ $fault == empty || $fault == rm ]]; then exit 0; fi
    if [[ $fault == reports || $fault == cleanup ]]; then echo '{}'; else echo '{"items":[]}'; fi ;;
  */export.csv)
    if [[ $fault == export ]]; then kill -s "$signal" -- "-$smoke_pid" || exit 2; fi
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
  if (fault === "rm") {
    writeFileSync(
      join(dir, "rm"),
      `#!/bin/bash
kill -s "$signal" -- "-$smoke_pid" || exit 2
PATH="$original" exec rm "$@"
`,
      { mode: 0o700 },
    );
  }
  const script = join(import.meta.dirname, "smoke.sh");
  const result = spawnSync("bash", ["-c", 'export smoke_pid=$$; exec bash "$0"', script], {
    detached: true,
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
      signal,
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

test("a failed POST with a valid id deletes the returned profile once", () => {
  const result = smoke("post");
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("FAIL  POST /profiles");
  expect(result.deletes).toBe(sampleDelete);
});

test.each(
  Object.entries({ INT: 130, TERM: 143, HUP: 129 }).flatMap(([signal, status]) => [
    [signal, "POST", status],
    [signal, "export", status],
    [signal, "DELETE", 0],
    [signal, "rm", 1],
  ]),
)("%s during %s does not lose the profile", (signal, moment, status) => {
  const result = smoke(moment, signal);
  expect(result.status, result.stderr).toBe(status);
  expect(result.deletes).toBe(sampleDelete + "complete\n");
});
