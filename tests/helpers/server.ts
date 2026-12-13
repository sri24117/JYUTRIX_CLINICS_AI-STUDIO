/* Shared helpers for tests that start the real server as a child process. */
import assert from "node:assert/strict";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export const TEST_ADMIN_PASSWORD = "access-test-password-12345";
export const productionTestEnv = {
  APP_MODE: "production",
  ADMIN_PASSWORD: TEST_ADMIN_PASSWORD,
  PUBLIC_URL: "https://clinic.example.test",
  KAPSO_API_KEY: "test-only-api-key",
  KAPSO_WEBHOOK_SECRET: "test-only-webhook-secret",
  REMINDER_TEMPLATE: "test_reminder",
  TEMPLATE_LANGUAGE: "en_US",
  RETENTION_DAYS: "90",
  TRUST_PROXY_HOPS: "0",
  CLERK_PUBLISHABLE_KEY: "",
  CLERK_SECRET_KEY: "",
};

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

export async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  label: string,
  ms = 12_000,
): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v as T;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

export async function startServer(
  env: Record<string, string> = {},
): Promise<{ base: string; log: () => string; stop: () => Promise<void> }> {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  let output = "";
  const child = spawn(process.execPath, ["--import", "tsx", "server.ts"], {
    cwd: ROOT,
    env: {
      ...process.env,
      APP_MODE: "demo",
      DATABASE_URL: "",
      ADMIN_PASSWORD: TEST_ADMIN_PASSWORD,
      PORT: String(port),
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (d) => (output += d));
  child.stderr?.on("data", (d) => (output += d));
  try {
    await waitFor(async () => {
      try {
        return (await fetch(`${base}/health`)).ok;
      } catch {
        return false;
      }
    }, "server to start");
  } catch (err) {
    child.kill();
    throw new Error(`${(err as Error).message}\n${output}`);
  }
  return {
    base,
    log: () => output,
    stop: () =>
      new Promise<void>((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once("exit", () => resolve());
        child.kill();
      }),
  };
}

export type Client = {
  status(
    method: string,
    url: string,
    body?: unknown,
    headers?: Record<string, string>,
  ): Promise<{ status: number; body: any }>;
  ok(method: string, url: string, body?: unknown): Promise<any>;
  cookie: string;
  csrf: string;
};

export async function login(base: string, username: string, password: string): Promise<Client> {
  const res = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  const data: any = await res.json().catch(() => ({}));
  if (res.status !== 200) {
    throw new Error(`Login as ${username} failed: ${res.status} ${JSON.stringify(data)}`);
  }
  const cookie = (res.headers.getSetCookie?.() || [String(res.headers.get("set-cookie") || "")])
    .map((c) => c.split(";")[0])
    .join("; ");
  const csrf = String(data.csrf || "");
  const client: Client = {
    cookie,
    csrf,
    async status(method, url, body, headers = {}) {
      const r = await fetch(`${base}${url}`, {
        method,
        headers: { "Content-Type": "application/json", Cookie: cookie, "X-CSRF-Token": csrf, ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: r.status, body: await r.json().catch(() => ({})) };
    },
    async ok(method, url, body) {
      const r = await client.status(method, url, body);
      assert.ok(r.status >= 200 && r.status < 300, `${method} ${url} -> ${r.status} ${JSON.stringify(r.body)}`);
      return r.body;
    },
  };
  return client;
}
