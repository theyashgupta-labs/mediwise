import { readFileSync, readdirSync } from "node:fs";
import { expect, test } from "vitest";

function sources(folder, pattern) {
  return readdirSync(new URL(folder, import.meta.url), { recursive: true })
    .filter((name) => pattern.test(name))
    .map((name) => folder + name);
}

test.each([
  "./ios/App/App.xcodeproj/project.pbxproj",
  "./ios/App/CapApp-SPM/Package.swift",
  "./package.json",
  "../web/package.json",
  ...sources(
    "./ios/App/App/",
    /\.(swift|m|mm|h|c|cpp|plist|storyboard|xib|entitlements|xcconfig)$/i,
  ),
])("%s excludes the reader bench and its runtime", (path) => {
  expect(readFileSync(new URL(path, import.meta.url), "utf8")).not.toMatch(/ReaderBench|LiteRT/i);
});

test("all bench sources reject non-debug builds", () => {
  const files = sources("./ios/ReaderBench/", /\.swift$/);
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) {
    expect(readFileSync(new URL(file, import.meta.url), "utf8"), file).toMatch(
      /^\s*#if\s+!DEBUG\s+#error\("[^"]+"\)\s+#endif\b/,
    );
  }
});
