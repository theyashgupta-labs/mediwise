import { createHash } from "node:crypto";

type Step = "intro" | "summary" | "translation" | "assistant" | "report";
type Entry = { value: unknown; timer: NodeJS.Timeout };
const results = new Map<string, Entry>();
const reports = new Map<string, Entry>();
const hour = 3_600_000;

function remove(entries: Map<string, Entry>, key: string) {
  clearTimeout(entries.get(key)?.timer);
  entries.delete(key);
}

export function pendingSave<T>(step: Step, ...inputs: unknown[]) {
  const key = createHash("sha256")
    .update(JSON.stringify([step, ...inputs]))
    .digest("hex");
  const entries = step === "report" ? reports : results;
  const limit = step === "report" ? 4 : 100;
  let entry = entries.get(key);
  return {
    value: entry?.value as T | undefined,
    drop() {
      if (entry && entries.get(key) === entry) remove(entries, key);
    },
    keep(value: T) {
      if (entry || entries.has(key)) return;
      if (entries.size >= limit) remove(entries, entries.keys().next().value!);
      const timer = setTimeout(() => entries.delete(key), hour).unref();
      entry = { value, timer };
      entries.set(key, entry);
    },
  };
}
