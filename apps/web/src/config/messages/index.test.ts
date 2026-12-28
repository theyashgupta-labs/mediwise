import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import ts from "typescript";
import { expect, test, vi } from "vitest";
import { messages as full } from "@/test/messages";
import { messages } from ".";
import { assistantMessages } from "./assistant";
import { dashboardMessages } from "./dashboard";
import { episodesMessages } from "./episodes";
import { markersMessages } from "./markers";
import { paymentsMessages } from "./payments";
import { profilesMessages } from "./profiles";
import { reportMessages } from "./report";
import { reportsMessages } from "./reports";
import { trendsMessages } from "./trends";
import { yearReviewMessages } from "./year-review";

const accessors = {
  assistant: assistantMessages,
  dashboard: dashboardMessages,
  episodes: episodesMessages,
  markers: markersMessages,
  payments: paymentsMessages,
  profiles: profilesMessages,
  report: reportMessages,
  reports: reportsMessages,
  trends: trendsMessages,
  yearReview: yearReviewMessages,
};

const namespaces = Object.keys(accessors) as (keyof typeof accessors)[];

test.each(namespaces)("%s stays out of the eager tree and follows the active catalog", (key) => {
  expect(messages.en).not.toHaveProperty(key);
  const select = accessors[key];
  expect(select(messages.en)).toBe(full.en[key]);
  expect(select(messages.hi)).toBe(full.hi[key]);
});

vi.resetModules();
const fresh = await import(".");
const { hi } = await import("./hi");

test("a Hindi request uses English until the Hindi catalog arrives", async () => {
  for (const key of namespaces) {
    expect(accessors[key](fresh.messages.hi)).toBe(full.en[key]);
  }
  await fresh.loadHindi();
  for (const key of namespaces) {
    expect(accessors[key](fresh.messages.hi)).toBe(hi[key]);
  }
});

const src = join(import.meta.dirname, "../..");

function localFile(from: string, specifier: string) {
  if (specifier.endsWith(".css")) return;
  if (!specifier.startsWith(".") && !specifier.startsWith("@/")) return;
  const base = specifier.startsWith("@/")
    ? join(src, specifier.slice(2))
    : join(dirname(from), specifier);
  for (const suffix of [".ts", ".tsx", "/index.ts", "/index.tsx", ""]) {
    if (existsSync(base + suffix)) return base + suffix;
  }
  throw new Error(`Cannot resolve ${specifier} from ${from}`);
}

function splitComponents(file: ts.SourceFile) {
  const names = new Set<string>();
  const path = relative(src, file.fileName);
  if (!path.startsWith("routes/") || path === "routes/__root.tsx") return names;
  function visit(node: ts.Node) {
    if (
      ts.isPropertyAssignment(node) &&
      ["component", "notFoundComponent", "errorComponent"].includes(node.name.getText(file)) &&
      ts.isIdentifier(node.initializer)
    ) {
      names.add(node.initializer.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return names;
}

function entryPaths() {
  const paths = new Map<string, string>();
  const visited = new Set<string>();
  function walk(path: string, binding: string, parent: string) {
    const id = `${path}#${binding}`;
    if (visited.has(id)) return;
    visited.add(id);
    const name = relative(src, path);
    const chain = parent ? `${parent} -> ${name}` : name;
    paths.set(name, chain);
    const file = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest);
    const split = splitComponents(file);
    for (const item of file.statements) {
      if (!ts.isImportDeclaration(item) && !ts.isExportDeclaration(item)) continue;
      if (!item.moduleSpecifier || !ts.isStringLiteral(item.moduleSpecifier)) continue;
      const target = localFile(path, item.moduleSpecifier.text);
      if (!target) continue;
      if (ts.isExportDeclaration(item)) {
        if (item.isTypeOnly) continue;
        const group = item.exportClause;
        if (!group || !ts.isNamedExports(group)) {
          walk(target, "*", chain);
          continue;
        }
        for (const spec of group.elements) {
          if (spec.isTypeOnly || (binding !== "*" && spec.name.text !== binding)) continue;
          walk(target, (spec.propertyName ?? spec.name).text, chain);
        }
        continue;
      }
      const clause = item.importClause;
      if (clause?.isTypeOnly) continue;
      if (!clause) walk(target, "*", chain);
      if (clause?.name && !split.has(clause.name.text)) walk(target, "default", chain);
      const group = clause?.namedBindings;
      if (!group) continue;
      if (ts.isNamespaceImport(group)) {
        walk(target, "*", chain);
        continue;
      }
      for (const spec of group.elements) {
        if (spec.isTypeOnly || split.has(spec.name.text)) continue;
        walk(target, (spec.propertyName ?? spec.name).text, chain);
      }
    }
  }
  walk(join(src, "main.tsx"), "*", "");
  return paths;
}

const paths = entryPaths();

test("startup, guards, loaders and search validators cannot import lazy messages", () => {
  for (const path of [
    "routes/__root.tsx",
    "modules/auth/api.ts",
    "modules/assistant/config/ask-search.ts",
    "layouts/load-app.ts",
    "modules/dashboard/hooks/use-dashboard.ts",
    "modules/episodes/hooks/use-episodes.ts",
    "modules/reports/config/search.ts",
    "modules/reports/config/shared-files.ts",
    "modules/reports/hooks/use-reports.ts",
    "modules/reports/api.ts",
    "modules/profiles/hooks/use-profile-selection.ts",
    "modules/trends/config/search.ts",
    "modules/trends/hooks/use-trends.ts",
    "modules/year-review/hooks/use-year-review.ts",
    "config/messages/en/index.ts",
  ]) {
    expect(paths.has(path), path).toBe(true);
  }
  const forbidden = ["config/messages/hi/index.ts"];
  for (const key of namespaces) {
    const file = key === "yearReview" ? "year-review" : key;
    forbidden.push(`config/messages/${file}.ts`, `config/messages/en/${file}.ts`);
  }
  expect(forbidden.map((path) => paths.get(path)).filter(Boolean)).toEqual([]);
});

test("unchecked values use singular report and plural history wording", () => {
  expect(full.en.reports.export.unreadValues).toBe(
    "We could not check every value on this report.",
  );
  expect(full.hi.reports.export.unreadValues).toBe("हम इस रिपोर्ट का हर मान नहीं जाँच सके।");
  for (const text of [full.en.dashboard.attention, full.en.trends.watch]) {
    expect(text.unreadValues).toBe("We could not check every value on your reports.");
  }
  for (const text of [full.hi.dashboard.attention, full.hi.trends.watch]) {
    expect(text.unreadValues).toBe("हम आपकी रिपोर्टों का हर मान नहीं जाँच सके।");
  }
});
