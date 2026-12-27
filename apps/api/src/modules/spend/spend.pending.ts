import { createHash } from "node:crypto";

type Step =
  | "intro"
  | "summary"
  | "translation"
  | "assistant"
  | "cleared"
  | "paid"
  | "report"
  | "studies"
  | "findings";
type Entry = { tags: string[]; value: unknown; timer: NodeJS.Timeout };
const results = new Map<string, Entry>();
const paid = new Map<string, Entry>();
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

export function purgePendingSaves(...tags: string[]) {
  for (const entries of [results, paid, reports, studies]) {
    for (const [key, entry] of entries) {
      if (tags.some((tag) => entry.tags.includes(tag))) remove(entries, key);
    }
  }
  for (const tag of tags) {
    purges.delete(tag);
    purges.set(tag, ++revision);
    if (purges.size > 1024) {
      const [oldest, version] = purges.entries().next().value!;
      forgottenThrough = version;
      purges.delete(oldest);
    }
  }
}

function storageFor(step: Step) {
  if (step === "paid") return { entries: paid, limit: 10_000 };
  if (step === "report") return { entries: reports, limit: 4 };
  return { entries: step === "studies" ? studies : results, limit: 100 };
}

export function pendingRequest() {
  const started = revision;
  function canKeep(tags: string[]) {
    return tags.every((tag) => started >= (purges.get(tag) ?? forgottenThrough));
  }
  function pendingSave<T>(step: Step, ...inputs: unknown[]) {
    const key = createHash("sha256")
      .update(JSON.stringify([step, ...inputs]))
      .digest("hex");
    const { entries, limit } = storageFor(step);
    let entry = entries.get(key);
    return {
      get value() {
        return entry && entries.get(key) === entry ? (entry.value as T) : undefined;
      },
      drop() {
        if (entry && entries.get(key) === entry) remove(entries, key);
        entry = undefined;
      },
      keep(value: T, userId: string, ...dependencies: string[]) {
        const tags = [userId, ...dependencies];
        if (!canKeep(tags)) return;
        if (entry || entries.has(key)) return;
        if (entries.size >= limit) remove(entries, entries.keys().next().value!);
        const timer = setTimeout(() => entries.delete(key), hour).unref();
        entry = { tags, value, timer };
        entries.set(key, entry);
      },
    };
  }
  return Object.assign(pendingSave, { canKeep });
}

export function pendingSave<T>(step: Step, ...inputs: unknown[]) {
  return pendingRequest()<T>(step, ...inputs);
}
