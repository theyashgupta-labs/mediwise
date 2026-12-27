import { afterEach, expect, test, vi } from "vitest";

vi.mock("node:child_process", () => {
  function status(args) {
    const values = {
      API_URL: "http://127.0.0.1:54321",
      DB_URL: "postgres://127.0.0.1:54322/test",
      ANON_KEY: "local-anon",
      SERVICE_ROLE_KEY: "local-service",
      JWT_SECRET: "local-test-secret-that-is-long-enough-for-hs256",
    };
    if (args.includes("env")) {
      return Object.entries(values)
        .map(([key, value]) => `${key}="${value}"`)
        .join("\n");
    }
    return JSON.stringify(values);
  }

  return {
    spawnSync(command, args, { encoding }) {
      if (command !== "supabase" || args[0] !== "status") throw new Error("Unexpected command");
      const text = status(args);
      const stdout = encoding === "utf8" ? text : Buffer.from(text);
      const stderr = encoding === "utf8" ? "" : Buffer.alloc(0);
      return { pid: 123, status: 0, signal: null, stdout, stderr, output: [null, stdout, stderr] };
    },
    execFileSync() {
      throw new Error("Unexpected command");
    },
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
