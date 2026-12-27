import { afterEach, expect, test, vi } from "vitest";

vi.mock("node:child_process", () => ({
  execFileSync() {
    throw new Error("Unexpected command");
  },
}));

vi.mock("../../e2e/local-env.ts", () => ({
  apiEnv: { DATABASE_URL: "postgres://localhost/test", SUPABASE_URL: "http://localhost" },
  webEnv: { VITE_API_URL: "http://localhost:3101" },
}));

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
  await expect(import("./lab-env.mjs")).rejects.toThrow(message);
});
