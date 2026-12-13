/* A clinic set up from a specialty template starts with example prices and FAQ answers that
 * the clinic never gave. Automation can't be switched on until someone at the clinic confirms
 * they have been checked, and no route can switch it on around the go-live checklist. */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startServer, login, TEST_ADMIN_PASSWORD } from "./helpers/server.js";
import type { Client } from "./helpers/server.js";

const OWNER_PASSWORD = "setup-check-owner-2026";
const CHECK_KEY = "prices_checked";

let server: Awaited<ReturnType<typeof startServer>>;
let admin: Client;
let owner: Client;
let clinicId: number;

before(async () => {
  server = await startServer({ KAPSO_API_KEY: "test-key", KAPSO_WEBHOOK_SECRET: "test-secret" });
  const reg = await fetch(`${server.base}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "owner@setup-check.test", password: OWNER_PASSWORD }),
  });
  assert.equal(reg.status, 201);
  owner = await login(server.base, "owner@setup-check.test", OWNER_PASSWORD);
  const clinic = await owner.ok("POST", "/api/onboarding/clinic", {
    name: "Setup Check Dental",
    doctor: "Dr. Example",
    phone: "+910000000002",
    address: "2 Test Road, Hyderabad",
    vertical: "dental",
  });
  clinicId = clinic.id;

  // Everything else an administrator does before go-live, so only the new check is left.
  admin = await login(server.base, "admin", TEST_ADMIN_PASSWORD);
  await admin.ok("PUT", `/api/clinics/${clinicId}`, {
    ...clinic,
    number_id: "setup-check-number",
    template_approved: true,
    enabled: false,
  });
});

after(async () => {
  await server.stop();
});

async function readiness() {
  return owner.ok("GET", `/api/clinics/${clinicId}/readiness`);
}

test("a template clinic must have its prices and FAQ answers checked before going live", async () => {
  const r = await readiness();
  const item = r.items.find((i: any) => i.key === CHECK_KEY);
  assert.ok(item, "checklist should include the prices check");
  assert.equal(item.phase, "setup");
  assert.equal(item.required, true);
  assert.equal(item.kind, "manual");
  assert.equal(item.done, false);
  assert.equal(r.can_enable, false);
  assert.deepEqual(
    r.items.filter((i: any) => i.phase === "setup" && i.required && !i.done).map((i: any) => i.key),
    [CHECK_KEY],
    "only the prices check should be left in set-up",
  );
});

test("switching automation on is refused until the prices are checked", async () => {
  const res = await owner.status("POST", `/api/clinics/${clinicId}/enable-automation`);
  assert.equal(res.status, 409);
  assert.match(JSON.stringify(res.body), /prices/i);
});

test("the settings form can't switch automation on around the checklist", async () => {
  const clinic = (await owner.ok("GET", "/api/clinics")).find((c: any) => c.id === clinicId);
  const res = await owner.status("PUT", `/api/clinics/${clinicId}`, {
    ...clinic,
    address: "Changed in a refused save",
    enabled: true,
  });
  assert.equal(res.status, 409);
  const after = (await owner.ok("GET", "/api/clinics")).find((c: any) => c.id === clinicId);
  assert.equal(after.enabled, false);
  assert.equal(after.address, clinic.address, "a refused save keeps nothing");
});

test("a receptionist can't confirm the prices check", async () => {
  await owner.ok("POST", "/api/users", {
    username: "reception@setup-check.test",
    password: "setup-check-reception-2026",
    role: "receptionist",
    clinic_id: clinicId,
  });
  const reception = await login(server.base, "reception@setup-check.test", "setup-check-reception-2026");
  const res = await reception.status("PUT", `/api/clinics/${clinicId}/onboarding/${CHECK_KEY}`, { done: true });
  assert.equal(res.status, 403);
});

test("once the owner confirms, automation can be switched on and the confirmation is recorded", async () => {
  const signed = await owner.ok("PUT", `/api/clinics/${clinicId}/onboarding/${CHECK_KEY}`, { done: true });
  const item = signed.items.find((i: any) => i.key === CHECK_KEY);
  assert.equal(item.done, true);
  assert.equal(item.signed_by, "owner@setup-check.test");
  assert.ok(item.signed_at);
  const enabled = await owner.ok("POST", `/api/clinics/${clinicId}/enable-automation`);
  assert.equal(enabled.enabled, true);
});

test("saving settings on a live clinic keeps it live", async () => {
  const clinic = (await owner.ok("GET", "/api/clinics")).find((c: any) => c.id === clinicId);
  const saved = await owner.ok("PUT", `/api/clinics/${clinicId}`, { ...clinic, address: "3 Test Road, Hyderabad" });
  assert.equal(saved.enabled, true);
  const paused = await owner.ok("PUT", `/api/clinics/${clinicId}`, { ...saved, enabled: false });
  assert.equal(paused.enabled, false, "turning automation off is always allowed");
});

test("applying a specialty template again clears the prices check", async () => {
  await owner.ok("POST", `/api/clinics/${clinicId}/apply-preset`, { preset_id: "dermatology" });
  const item = (await readiness()).items.find((i: any) => i.key === CHECK_KEY);
  assert.equal(item.done, false, "new template prices need checking again");
});
