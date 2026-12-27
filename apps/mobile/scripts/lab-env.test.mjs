import { afterEach, expect, test, vi } from "vitest";

vi.mock("node:child_process", () => {
  function status(command) {
    if (!/\bsupabase status\b/.test(command)) throw new Error("Unexpected command");
    const values = {
      API_URL: "http://127.0.0.1:54321",
      DB_URL: "postgres://127.0.0.1:54322/test",
      ANON_KEY: "local-anon",
      SERVICE_ROLE_KEY: "local-service",
      JWT_SECRET: "local-test-secret-that-is-long-enough-for-hs256",
    };
    if (/\benv\b/.test(command)) {
      return Object.entries(values)
        .map(([key, value]) => `${key}="${value}"`)
        .join("\n");
    }
    return JSON.stringify(values);
  }

  return {
    execSync: status,
    execFileSync: (file, args) => status([file, ...args].join(" ")),
  };
});

const argv = process.argv;

afterEach(() => {
  process.argv = argv;
  vi.resetModules();
});

test.each([
  ["build", "VITE_SUPABASE_URL"],
  ["port", "Supabase port"],
  ["grant", "email"],
  ["api", "ready file"],
])("lab %s rejects missing inputs before setup", async (mode, message) => {
  process.argv = ["node", "lab-env.mjs", mode];
  const { apiEnv, webEnv } = await import("../../e2e/local-env.ts");
  if (mode === "build") webEnv.VITE_SUPABASE_URL = "";
  if (mode === "port") apiEnv.SUPABASE_URL = "http://localhost";
  await expect(import("./lab-env.mjs")).rejects.toThrow(message);
});
