import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

const plist = readFileSync(new URL("./ios/App/App/Info.plist", import.meta.url), "utf8").replace(
  />\s+</g,
  "><",
);

const project = readFileSync(
  new URL("./ios/App/App.xcodeproj/project.pbxproj", import.meta.url),
  "utf8",
);

const prompts = new Map(
  [...plist.matchAll(/<key>([^<]*UsageDescription)<\/key><string>([^<]*)<\/string>/g)].map(
    ([, key, value]) => [key, value],
  ),
);

function readStrings(locale) {
  const file = new URL(`./ios/App/App/${locale}.lproj/InfoPlist.strings`, import.meta.url);
  const lines = readFileSync(file, "utf8").trim().split("\n");
  const entries = lines.map((line) => {
    const [, key, value] = line.trim().match(/^"([^"]+)"\s*=\s*"([^"]*)";$/);
    return [key, value];
  });
  expect(entries.map(([key]) => key).sort()).toEqual([...prompts.keys()].sort());
  return new Map(entries);
}

function missingHindi(strings) {
  return [...prompts.keys()].filter(
    (key) => !/\p{Script=Devanagari}/u.test(strings.get(key) ?? ""),
  );
}

test("each iOS permission has its original English text and a Hindi translation", () => {
  expect(readStrings("en")).toEqual(prompts);
  const hindi = readStrings("hi");
  expect(missingHindi(hindi)).toEqual([]);
  expect(hindi.get("NSCameraUsageDescription")).toBe(
    "MediWise आपकी रिपोर्ट की फ़ोटो लेने के लिए कैमरे का इस्तेमाल करता है।",
  );
  expect(hindi.get("NSPhotoLibraryUsageDescription")).toBe(
    "MediWise को रिपोर्ट की सिर्फ़ वही फ़ोटो मिलती हैं जो आप चुनते हैं।",
  );
});

test("a missing Hindi permission prompt identifies the affected key", () => {
  const strings = readStrings("hi");
  const [key] = prompts.keys();
  strings.delete(key);
  expect(missingHindi(strings)).toEqual([key]);
});

test("iOS bundles both permission translations in one resource", () => {
  const source = project.replace(/ *\/\*.*?\*\//g, "");
  const objects = [...source.matchAll(/([A-F0-9]{24}) = \{([^{}]+)\};/g)];
  function findObject(type, field) {
    return objects.find(([, , body]) => body.includes(`isa = ${type};`) && body.includes(field));
  }

  const [, group, body] = findObject("PBXVariantGroup", "name = InfoPlist.strings;");
  for (const locale of ["en", "hi"]) {
    const [, id] = findObject("PBXFileReference", `path = ${locale}.lproj/InfoPlist.strings;`);
    expect(body).toContain(`${id},`);
  }
  const [, build] = findObject("PBXBuildFile", `fileRef = ${group};`);
  expect(findObject("PBXResourcesBuildPhase", "files =")[2]).toContain(`${build},`);
  expect(findObject("PBXGroup", "path = App;")[2]).toContain(`${group},`);
  expect(source).toMatch(/knownRegions = \([^)]*\bhi,/);
});

test("iOS explains camera and photo library access", () => {
  expect(plist).toContain(
    "<key>NSCameraUsageDescription</key><string>MediWise uses the camera to take a photo of your report.</string>",
  );
  expect(plist).toContain(
    "<key>NSPhotoLibraryUsageDescription</key><string>MediWise gets only the report photos that you select.</string>",
  );
});

test("iOS opens auth and report links in MediWise", () => {
  expect(plist).toContain(
    "<key>CFBundleURLTypes</key><array><dict><key>CFBundleURLSchemes</key><array><string>$(PRODUCT_BUNDLE_IDENTIFIER)</string></array></dict></array>",
  );
});

test.each([
  ["Debug", "me.theyashgupta.mediwise.test", "MediWise Test"],
  ["Release", "me.theyashgupta.mediwise", "MediWise"],
])("iOS %s uses its own bundle id and display name", (config, id, name) => {
  const target = project
    .split("isa = XCBuildConfiguration;")
    .find(
      (block) =>
        block.includes("PRODUCT_BUNDLE_IDENTIFIER =") && block.includes(`name = ${config};`),
    );
  expect(target).toContain(`PRODUCT_BUNDLE_IDENTIFIER = ${id};`);
  expect(target).toContain(`APP_DISPLAY_NAME = "${name}";`);
  expect(plist).toContain("<key>CFBundleDisplayName</key><string>$(APP_DISPLAY_NAME)</string>");
});
