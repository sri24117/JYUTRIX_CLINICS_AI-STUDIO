/* Production must never run without a database: in memory, every restart would lose all data. */
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { freePort, productionTestEnv } from "./helpers/server.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function runServer(env: Record<string, string>): Promise<{ code: number | null; output: string }> {
  return new Promise(async (resolve) => {
    const port = await freePort();
    let output = "";
    const child = spawn(process.execPath, ["--import", "tsx", "server.ts"], {
      cwd: ROOT,
      env: { ...process.env, PORT: String(port), ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.on("data", (d) => (output += d));
    child.stderr?.on("data", (d) => (output += d));
    // If the server wrongly starts, stop it so the test fails instead of hanging.
    const timer = setTimeout(() => child.kill(), 15_000);
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

test("production refuses to start without DATABASE_URL", async () => {
  const { code, output } = await runServer({
    APP_MODE: "production",
    DATABASE_URL: "",
    ADMIN_PASSWORD: "startup-test-password-12345",
  });
  assert.ok(code !== null && code !== 0, `expected the server to exit with an error, got ${code}\n${output}`);
  assert.match(output, /DATABASE_URL is required when APP_MODE=production/);
});

test("production reports missing integration configuration before connecting to PostgreSQL", async () => {
  const { code, output } = await runServer({
    ...productionTestEnv,
    DATABASE_URL: "postgresql://unused@localhost:1/unused",
    KAPSO_API_KEY: "",
    KAPSO_WEBHOOK_SECRET: "",
  });
  assert.equal(code, 1);
  assert.match(output, /Missing production environment variables: KAPSO_API_KEY, KAPSO_WEBHOOK_SECRET/);
});

test("production exits when PostgreSQL is unavailable at startup", async () => {
  const port = await freePort();
  const { code, output } = await runServer({
    ...productionTestEnv,
    DATABASE_URL: `postgresql://unused@127.0.0.1:${port}/unused`,
  });
  assert.equal(code, 1);
  assert.match(output, /ECONNREFUSED/);
});
