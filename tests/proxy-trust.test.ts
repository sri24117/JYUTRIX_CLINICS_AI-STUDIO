/* Rate limits must key on the address the reverse proxy saw, not on what the client typed.
 * Each request simulates one proxy in front of the app: the client sends a spoofed
 * X-Forwarded-For entry, and the proxy appends the real address (203.0.113.7) at the end. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "./helpers/server.js";

async function post(base: string, url: string, body: unknown, forwardedFor: string) {
  const res = await fetch(`${base}${url}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-For": forwardedFor },
    body: JSON.stringify(body),
  });
  await res.arrayBuffer();
  return res.status;
}

test("login limit holds when X-Forwarded-For is spoofed", async () => {
  const server = await startServer();
  try {
    const statuses: number[] = [];
    for (let i = 1; i <= 31; i++) {
      statuses.push(
        await post(server.base, "/api/auth/login", { username: "admin", password: "wrong-password" }, `198.51.100.${i}, 203.0.113.7`),
      );
    }
    assert.deepEqual(statuses.slice(0, 30), Array(30).fill(401));
    assert.equal(statuses[30], 429);
    // A different real client behind the same proxy has its own limit. This fails if the app
    // keyed every request on the proxy's own address (TRUST_PROXY_HOPS=0 behind Caddy).
    const otherClient = await post(
      server.base,
      "/api/auth/login",
      { username: "admin", password: "wrong-password" },
      "198.51.100.200, 203.0.113.8",
    );
    assert.equal(otherClient, 401);
  } finally {
    await server.stop();
  }
});

test("widget lead limit holds when X-Forwarded-For is spoofed", async () => {
  const server = await startServer();
  try {
    const statuses: number[] = [];
    for (let i = 1; i <= 11; i++) {
      statuses.push(
        await post(server.base, "/api/public/widget/1/lead", { name: "Test Lead", contact: "9876543210", consent: true }, `198.51.100.${i}, 203.0.113.7`),
      );
    }
    assert.ok(statuses.slice(0, 10).every((s) => s === 200 || s === 201), JSON.stringify(statuses));
    assert.equal(statuses[10], 429);
  } finally {
    await server.stop();
  }
});

test("two proxy hops limit by the real client", async () => {
  const server = await startServer({ TRUST_PROXY_HOPS: "2" });
  try {
    let last = 0;
    for (let i = 1; i <= 31; i++) {
      last = await post(
        server.base,
        "/api/auth/login",
        { username: "admin", password: "wrong-password" },
        `198.51.100.${i}, 203.0.113.7, 10.0.0.2`,
      );
    }
    assert.equal(last, 429);
  } finally {
    await server.stop();
  }
});
