import { readFileSync, renameSync, writeFileSync } from "node:fs";

export function record(path, commit, platform, name, status, durationMs) {
  if (!commit?.trim()) throw new Error("Missing commit.");
  const append = arguments.length > 2;
  if (
    append &&
    (!["ios", "android"].includes(platform) ||
      !name?.trim() ||
      !["pass", "fail", "skipped"].includes(status) ||
      !/^\d+$/.test(durationMs) ||
      !Number.isSafeInteger(Number(durationMs)))
  )
    throw new Error("Invalid flow result.");
  const result = append ? JSON.parse(readFileSync(path, "utf8")) : { commit, flows: [] };
  if (append) result.flows.push({ platform, name, status, durationMs: Number(durationMs) });
  writeFileSync(path + ".tmp", JSON.stringify(result, null, 2) + "\n");
  renameSync(path + ".tmp", path);
}
if (import.meta.main) record(...process.argv.slice(2));
