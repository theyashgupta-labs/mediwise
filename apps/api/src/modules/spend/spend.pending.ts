import { createHash } from "node:crypto";

type Step = "intro" | "summary" | "translation" | "assistant" | "report" | "studies";
type Entry = { userId: string; value: unknown; timer: NodeJS.Timeout };
const results = new Map<string, Entry>();
const reports = new Map<string, Entry>();
const studies = new Map<string, Entry>();
const hour = 3_600_000;
const purges = new Map<string, number>();
let revision = 0;
let forgottenThrough = 0;

function remove(entries: Map<string, Entry>, key: string) {
  clearTimeout(entries.get(key)?.timer);
  entries.delete(key);
}

export function purgePendingSaves(userId: string) {
  for (const entries of [results, reports, studies]) {
    for (const [key, entry] of entries) {
      if (entry.userId === userId) remove(entries, key);
    }
  }
  purges.delete(userId);
  purges.set(userId, ++revision);
  if (purges.size > 1024) {
    const [oldest, version] = purges.entries().next().value!;
    forgottenThrough = version;
    purges.delete(oldest);
  }
}

export function pendingRequest() {
  const started = revision;
  return function pendingSave<T>(step: Step, ...inputs: unknown[]) {
    const key = createHash("sha256")
      .update(JSON.stringify([step, ...inputs]))
      .digest("hex");
    const entries = step === "report" ? reports : step === "studies" ? studies : results;
    const limit = step === "report" ? 4 : step === "studies" ? 20 : 100;
    let entry = entries.get(key);
    return {
      get value() {
        return entry && entries.get(key) === entry ? (entry.value as T) : undefined;
      },
      drop() {
        if (entry && entries.get(key) === entry) remove(entries, key);
        entry = undefined;
      },
      keep(value: T, userId: string) {
        if (started < (purges.get(userId) ?? forgottenThrough)) return;
        if (entry || entries.has(key)) return;
        if (entries.size >= limit) remove(entries, entries.keys().next().value!);
        const timer = setTimeout(() => entries.delete(key), hour).unref();
        entry = { userId, value, timer };
        entries.set(key, entry);
      },
    };
  };
}

export function pendingSave<T>(step: Step, ...inputs: unknown[]) {
  return pendingRequest()<T>(step, ...inputs);
}
