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

test("a new enquiry workspace uses approved information and routes booking requests to staff", async () => {
  const email = "owner@workspace-check.test";
  const registration = await fetch(`${server.base}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: OWNER_PASSWORD }),
  });
  assert.equal(registration.status, 201);
  await registration.json();
  const workspaceOwner = await login(server.base, email, OWNER_PASSWORD);
  const options = await workspaceOwner.ok("GET", "/api/onboarding/options");
  assert.ok(options.business_types.some((b: any) => b.id === "custom"));
  const input = {
    business_type: "home_services", booking_mode: "enquiries",
    name: "Example Installations", phone: "+919999000030", timezone: "Europe/London",
    open: "08:00", close: "17:00", closed_days: [6],
    faq_question: "Do you work on weekends?", faq_answer: "We are available on Saturdays.",
    services: ["Lighting installation", "Fan installation"],
  };
  assert.equal((await workspaceOwner.status("POST", "/api/onboarding/clinic", { ...input, timezone: "Narnia" })).status, 422);
  const workspace = await workspaceOwner.ok("POST", "/api/onboarding/clinic", input);
  assert.equal(workspace.business_type, input.business_type);
  assert.equal(workspace.booking_mode, input.booking_mode);
  assert.equal(workspace.timezone, input.timezone);
  assert.equal(workspace.enabled, false);
  assert.equal(workspace.address, "");
  assert.equal(workspace.faqs.length, 1);
  assert.deepEqual((await workspaceOwner.ok("GET", `/api/services?clinic_id=${workspace.id}`)).map((s: any) => s.name), input.services);
  assert.equal((await workspaceOwner.status("POST", "/api/onboarding/clinic", input)).status, 409);
  await admin.ok("PUT", `/api/clinics/${workspace.id}`, { ...workspace, number_id: "workspace-test-number" });
  const ready = await workspaceOwner.ok("PUT", `/api/clinics/${workspace.id}/onboarding/${CHECK_KEY}`, { done: true });
  assert.ok(ready.can_enable);
  assert.ok(!ready.items.some((i: any) => i.key === "template"));
  await workspaceOwner.ok("POST", `/api/clinics/${workspace.id}/enable-automation`);
  const message = (text: string) => workspaceOwner.ok("POST", "/api/demo/message", {
    clinic_id: workspace.id, contact: "919999000031", name: "Fictional customer", text,
  });
  assert.equal((await message(input.faq_question)).reply, input.faq_answer);
  const reply = await message("BOOK");
  assert.match(reply.reply, /sent your request to our team/i);
  assert.equal(reply.mode, "human");
  assert.deepEqual(await workspaceOwner.ok("GET", `/api/appointments?clinic_id=${workspace.id}`), []);
});

test("an administrator can configure a queue with business hours and its own capacity", async () => {
  const created = await admin.ok("POST", "/api/onboarding/clinic", {
    business_type: "beauty", booking_mode: "tokens", name: "Example Salon", phone: "+919999000032",
    open: "11:00", close: "17:00", max_tokens: 12, avg_minutes: 20, services: ["Haircut"],
  });
  assert.deepEqual(created.token_sessions, [
    { id: "main", label: "Walk-in queue", start: "11:00", end: "17:00", max_tokens: 12, avg_minutes: 20 },
  ]);
  assert.equal(created.staff_label, "Stylist");
});
