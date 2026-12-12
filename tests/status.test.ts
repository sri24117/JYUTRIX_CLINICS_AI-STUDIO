/* The public health check reveals nothing about the setup, and the status panel describes the bot honestly. */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { TEST_ADMIN_PASSWORD, login, startServer } from "./helpers/server.js";

let server: Awaited<ReturnType<typeof startServer>>;

before(async () => {
  // An OpenAI key must not change what the status panel claims: the TypeScript app has no OpenAI matching.
  server = await startServer({ OPENAI_API_KEY: "sk-test" });
});

after(async () => {
  await server.stop();
});

test("health shows only status", async () => {
  const res = await fetch(`${server.base}/health`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: "ok" });
});

test("status reports rules-only AI", async () => {
  const admin = await login(server.base, "admin", TEST_ADMIN_PASSWORD);
  const status = await admin.ok("GET", "/api/status");
  assert.equal(status.ai_mode, "Approved rules and FAQs only");
});
