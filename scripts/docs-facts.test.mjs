import { readdirSync, readFileSync } from "node:fs";
import { expect, test } from "vitest";
import {
  maxFileBytes,
  maxFiles,
  maxTotalBytes,
  reportMimes,
  reportStatuses,
} from "../packages/shared/src/index.ts";

function read(path) {
  return readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
}

const product = read("docs/PRODUCT.md");
const decisions = read("docs/DECISIONS.md");
const upload = product.split("\n").find((line) => line.startsWith("3. Upload"));

function checkUpload(text) {
  const formats = reportMimes.map((mime) =>
    mime === "image/webp" ? "WebP" : mime.split("/")[1].toUpperCase(),
  );
  const mb = 1024 * 1024;
  const list = new Intl.ListFormat("en-GB").format(formats);
  const limits = `${maxFileBytes / mb} MB each, ${maxTotalBytes / mb} MB total`;
  expect(text).toContain(`Upload: up to ${maxFiles} files in any mix of ${list} (${limits})`);
}

test("the upload instructions match the shared file limits and formats", () => {
  checkUpload(upload);
});

test("the upload check rejects a stale file count", () => {
  const stale = upload.replace(`Upload: up to ${maxFiles} files`, "Upload: up to 999 files");
  expect(() => checkUpload(stale)).toThrow();
});

test("the reports row lists every report status", () => {
  const reports = product.split("\n").find((line) => line.startsWith("- `reports`"));
  expect(reports).toContain(`status (${reportStatuses.join(", ")})`);
});

test("the dependency decision lists the pinned majors", () => {
  const major = (path, name) => JSON.parse(read(path)).devDependencies[name].split(".")[0];
  const ts = major("package.json", "typescript");
  const eslint = major("package.json", "eslint");
  const node = major("apps/api/package.json", "@types/node");
  const pins = `TypeScript ${ts}, ESLint ${eslint} and @types/node ${node} are pinned`;
  expect(decisions).toContain(pins);
});

test("the CI decision matches the shard count and each job timeout", () => {
  const workflow = read(".github/workflows/check.yml");
  const count = Number(workflow.match(/shard=.*\/(\d+)/)[1]);
  const jobs = [...workflow.matchAll(/^  e2e_\d+:\n((?:    .*\n)+)/gm)];
  expect(jobs).toHaveLength(count);
  for (const [, job] of jobs) {
    const minutes = job.match(/timeout-minutes: (\d+)/)[1];
    const schedule = `in ${count} shards, one per job, with a ${minutes}-minute cap per job`;
    expect(decisions).toContain(schedule);
  }
});

test("the decisions match the PDF text threshold and worker attempt limit", () => {
  const chars = read("apps/api/src/lib/poppler.ts").match(/const minPageChars = (\d+)/)[1];
  const attempts = read("apps/api/src/jobs/worker.ts").match(/const maxAttempts = (\d+)/)[1];
  expect(decisions).toContain(`fewer than ${chars} non-whitespace characters`);
  expect(decisions).toContain(`up to ${attempts} processing attempts per job`);
});

function checkVault(path, text) {
  const retired = text.match(/with-env\.sh|env[- ]vault/i);
  if (retired) throw new Error(`${path} still uses ${retired[0]}`);
}

const skippedDirs = [
  "node_modules",
  "test-results",
  "playwright-report",
  "blob-report",
  "coverage",
  "dist",
];

function checkVaultCode(dir) {
  const entries = readdirSync(new URL(`../${dir}/`, import.meta.url), { withFileTypes: true });
  for (const entry of entries) {
    const path = `${dir}/${entry.name}`;
    if (path === "scripts/docs-facts.test.mjs") continue;
    if (entry.isDirectory()) {
      if (!skippedDirs.includes(entry.name)) checkVaultCode(path);
    } else if (entry.isFile() && /\.(ts|js|mjs|sh)$/.test(path)) {
      checkVault(path, read(path));
    }
  }
}

test("the README, documentation, end-to-end tests and scripts omit retired vault names", () => {
  checkVault("README.md", read("README.md"));
  const files = readdirSync(new URL("../docs/", import.meta.url), { recursive: true });
  for (const file of files) {
    if (file.endsWith(".md")) checkVault(`docs/${file}`, read(`docs/${file}`));
  }
  checkVaultCode("apps/e2e");
  checkVaultCode("scripts");
});

test("the vault check rejects each retired name", () => {
  for (const name of ["with-env.sh", "env-vault", "Env Vault"]) {
    expect(() => checkVault("example.md", `Use ${name}.`)).toThrow("example.md");
  }
});
