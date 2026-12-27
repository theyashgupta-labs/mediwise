import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import config from "./capacitor.config";

test("MediWise serves bundled assets and hides the splash screen after three seconds", () => {
  expect(config).toEqual({
    appId: "me.theyashgupta.mediwise",
    appName: "MediWise",
    webDir: "www",
    server: { errorPath: "load-error.html" },
    plugins: {
      SplashScreen: { launchShowDuration: 3000, launchAutoHide: true },
    },
  });
});

test("a failed navigation has a local error page with a labelled retry link", () => {
  const page = readFileSync(new URL("./public/load-error.html", import.meta.url), "utf8");
  expect(page).toContain("MediWise could not load.");
  expect(page).toContain('<a href="/">Try again</a>');
  expect(page).toContain("width=device-width");
  expect(page).toMatch(/a\s*\{[^}]*min-height: 48px/);
  expect(page).toMatch(/a\s*\{[^}]*min-width: 48px/);
  expect(page).not.toMatch(/https?:\/\//);
});

test("the local retry page respects the saved Hindi preference", () => {
  const page = readFileSync(new URL("./public/load-error.html", import.meta.url), "utf8");
  expect(page).toContain('localStorage.getItem("locale") === "hi"');
  expect(page).toContain("MediWise नहीं खुल सका।");
  expect(page).toContain("फिर से कोशिश करें");
});
