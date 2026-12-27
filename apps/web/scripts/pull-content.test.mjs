import { afterEach, expect, test, vi } from "vitest";

vi.mock("node:fs", async (original) => ({
  ...(await original()),
  writeFileSync() {
    throw new Error("Disk full");
  },
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
});

test("a local snapshot write failure stops the build", async () => {
  vi.stubEnv("CMS_URL", "https://cms.invalid");
  const page = {
    title: "Sample",
    description: null,
    html: '<span id="washington"></span>',
    updatedAt: "2026-01-01T00:00:00Z",
  };
  const pages = { terms: page, privacy: page, refunds: page, contact: page };
  vi.stubGlobal("fetch", async () => Response.json({ pages }));
  await expect(import("./pull-content.ts")).rejects.toThrow("Disk full");
});

test("a CMS outage still permits the committed snapshot", async () => {
  vi.stubEnv("CMS_URL", "https://cms.invalid");
  vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }));
  await expect(import("./pull-content.ts")).resolves.toBeDefined();
});
