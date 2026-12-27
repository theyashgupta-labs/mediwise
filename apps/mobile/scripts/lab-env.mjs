import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { apiEnv, webEnv } from "../../e2e/local-env.ts";
import { checkLocal } from "./lab-seed.mjs";

for (const url of [apiEnv.DATABASE_URL, apiEnv.SUPABASE_URL, webEnv.VITE_API_URL]) checkLocal(url);
const [, , mode, email] = process.argv;
function pnpm(env, ...args) {
  execFileSync("corepack", ["pnpm", ...args], {
    env: { ...process.env, ...env },
    stdio: "inherit",
  });
}
switch (mode) {
  case "build":
    if (!webEnv.VITE_SUPABASE_URL) throw new Error("Missing VITE_SUPABASE_URL.");
    checkLocal(webEnv.VITE_SUPABASE_URL);
    pnpm(
      { ...webEnv, VITE_LANDING_URL: webEnv.VITE_APP_ORIGIN },
      "turbo",
      "run",
      "sync",
      "--filter",
      "@mediwise/mobile",
      "--force",
    );
    break;
  case "port": {
    const { port } = new URL(apiEnv.SUPABASE_URL);
    if (!port || port === "0") throw new Error("Missing Supabase port.");
    process.stdout.write(port);
    break;
  }
  case "grant":
    if (!email?.trim()) throw new Error("Missing lab email.");
    pnpm(
      apiEnv,
      "--filter",
      "@mediwise/api",
      "exec",
      "tsx",
      "--conditions=development",
      "src/db/grant-credits.ts",
      email,
      "1",
      "device-lab",
    );
    break;
  case "api": {
    if (!process.argv[3]) throw new Error("Missing API ready file.");
    pnpm(apiEnv, "--filter", "@mediwise/api", "db:migrate");
    Object.assign(process.env, apiEnv, { CORS_ORIGINS: "https://localhost,capacitor://localhost" });
    const apiRequire = createRequire(new URL("../../api/package.json", import.meta.url));
    const { serve } = apiRequire("@hono/node-server");
    const { app } = await import("../../api/src/app.ts");
    const { startWorker } = await import("../../api/src/jobs/worker.ts");
    const server = serve(
      { fetch: app.fetch, hostname: "127.0.0.1", port: Number(apiEnv.PORT) },
      () => {
        writeFileSync(process.argv[3], "ready");
      },
    );
    const worker = startWorker();
    process.once("SIGTERM", async () => {
      await worker.stop();
      server.close(() => process.exit(0));
    });
    break;
  }
  default:
    throw new Error("Unknown lab command");
}
