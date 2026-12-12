/* One clinic's staff can't reach another clinic's data, and sign-in and CSRF checks are enforced.
 * Runs against the real server over HTTP. Clinic A is the demo clinic (id 1). */
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { TEST_ADMIN_PASSWORD, login, startServer } from "./helpers/server.js";
import type { Client } from "./helpers/server.js";

const PASSWORD = "clinic-staff-password-2026";

let server: Awaited<ReturnType<typeof startServer>>;
let admin: Client;
let ownerB: Client;
let receptionA: Client;
let clinicB = 0;
let receptionAId = 0;
let apptA = 0;
let threadA = 0;

before(async () => {
  server = await startServer();
  admin = await login(server.base, "admin", TEST_ADMIN_PASSWORD);

  const b = await admin.ok("POST", "/api/clinics", {
    name: "Clinic B",
    doctor: "Dr. B",
    phone: "+919000000002",
    address: "B street, Hyderabad",
  });
  clinicB = b.id;

  await admin.ok("POST", "/api/users", { username: "ownerA", password: PASSWORD, role: "owner", clinic_id: 1 });
  const ra = await admin.ok("POST", "/api/users", {
    username: "receptionA",
    password: PASSWORD,
    role: "receptionist",
    clinic_id: 1,
  });
  receptionAId = ra.id;
  await admin.ok("POST", "/api/users", { username: "ownerB", password: PASSWORD, role: "owner", clinic_id: clinicB });

  const slots = await admin.ok("GET", "/api/availability?clinic_id=1");
  assert.ok(slots.length > 0, "clinic 1 should have an open slot");
  const appt = await admin.ok("POST", "/api/appointments", {
    clinic_id: 1,
    name: "Patient A",
    contact: "919000000222",
    scheduled_at: slots[0].iso,
  });
  apptA = appt.id;

  const demo = await admin.ok("POST", "/api/demo/message", { clinic_id: 1, contact: "919000000111", text: "Hi" });
  threadA = demo.thread_id;

  ownerB = await login(server.base, "ownerB", PASSWORD);
  receptionA = await login(server.base, "receptionA", PASSWORD);
});

after(async () => {
  await server.stop();
});

describe("clinic B's owner cannot reach clinic A", () => {
  const cases: [string, string, () => string, number][] = [
    ["list appointments", "GET", () => "/api/appointments?clinic_id=1", 404],
    ["change an appointment", "PATCH", () => `/api/appointments/${apptA}`, 404],
    ["list threads", "GET", () => "/api/threads?clinic_id=1", 404],
    ["read messages", "GET", () => `/api/threads/${threadA}/messages`, 404],
    ["delete a patient", "DELETE", () => `/api/threads/${threadA}/patient`, 404],
    ["read the audit log", "GET", () => "/api/audit?clinic_id=1", 404],
    ["read reports", "GET", () => "/api/reports/performance?clinic_id=1", 404],
    ["disable a clinic A user", "POST", () => `/api/users/${receptionAId}/disable`, 403],
  ];
  for (const [name, method, url, expected] of cases) {
    test(name, async () => {
      const res = await ownerB.status(method, url(), method === "GET" ? undefined : {});
      assert.equal(res.status, expected, JSON.stringify(res.body));
    });
  }

  test("user list shows no clinic A staff", async () => {
    const users: { clinic_id: number }[] = await ownerB.ok("GET", "/api/users");
    assert.ok(users.length > 0);
    assert.ok(users.every((u) => u.clinic_id !== 1), JSON.stringify(users));
  });
});

test("receptionist cannot delete a patient", async () => {
  const res = await receptionA.status("DELETE", `/api/threads/${threadA}/patient`, {});
  assert.equal(res.status, 403, JSON.stringify(res.body));
  const threads: { id: number }[] = await admin.ok("GET", "/api/threads?clinic_id=1");
  assert.ok(threads.some((t) => t.id === threadA), "the thread should still exist");
});

describe("sign-in and CSRF", () => {
  test("a wrong password is refused", async () => {
    const res = await fetch(`${server.base}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "ownerA", password: "not-the-password" }),
    });
    assert.equal(res.status, 401);
  });

  test("a signed-out request is refused", async () => {
    const res = await fetch(`${server.base}/api/auth/me`);
    assert.equal(res.status, 401);
  });

  test("a signed-in POST without the CSRF header is refused", async () => {
    const ownerA = await login(server.base, "ownerA", PASSWORD);
    const res = await fetch(`${server.base}/api/auth/logout`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: ownerA.cookie },
      body: "{}",
    });
    assert.equal(res.status, 403);
  });

  test("password change signs out other sessions", async () => {
    const s1 = await login(server.base, "ownerA", PASSWORD);
    const s2 = await login(server.base, "ownerA", PASSWORD);
    await s1.ok("POST", "/api/auth/password", { current: PASSWORD, new: "a-brand-new-password-2026" });
    const res = await s2.status("GET", "/api/auth/me");
    assert.equal(res.status, 401);
  });
});
