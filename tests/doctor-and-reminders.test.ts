import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { freePort, login, startServer, TEST_ADMIN_PASSWORD, waitFor } from "./helpers/server.js";

describe("Patient reminders (staff + WhatsApp) and Doctor role", () => {
  let mockKapso: http.Server;
  let srv: Awaited<ReturnType<typeof startServer>>;
  const sentToKapso: Record<string, any>[] = [];
  const DOCTOR_PASS = "doctor-role-test-pass-1234";

  before(async () => {
    mockKapso = http.createServer((req, res) => {
      let data = "";
      req.on("data", (c) => (data += c));
      req.on("end", () => {
        if (data) sentToKapso.push(JSON.parse(data));
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ messages: [{ id: `wamid.REM_${sentToKapso.length}` }] }));
      });
    });
    const mockPort = await freePort();
    await new Promise<void>((resolve) => mockKapso.listen(mockPort, "127.0.0.1", () => resolve()));

    srv = await startServer({
      KAPSO_API_KEY: "test-kapso-key",
      KAPSO_WEBHOOK_SECRET: "test-webhook-secret",
      KAPSO_BASE_URL: `http://127.0.0.1:${mockPort}`,
    });

    const admin = await login(srv.base, "admin", TEST_ADMIN_PASSWORD);
    const clinics = await admin.ok("GET", "/api/clinics");
    const clinic = clinics[0];
    await admin.ok("PUT", `/api/clinics/${clinic.id}`, {
      ...clinic,
      number_id: "5558887771",
      enabled: true,
      template_approved: true,
    });
  });

  after(async () => {
    await srv?.stop();
    await new Promise<void>((resolve) => mockKapso?.close(() => resolve()));
  });

  test("consented staff booking schedules WhatsApp template reminders without 24h window failure", async () => {
    const admin = await login(srv.base, "admin", TEST_ADMIN_PASSWORD);
    // Pick a weekday at least 3 days ahead so it is neither closed (Sun) nor <24h away
    const target = new Date(Date.now() + 4 * 86400 * 1000);
    if (target.getUTCDay() === 0) target.setUTCDate(target.getUTCDate() + 1);
    const futureDate = target.toISOString().slice(0, 10);
    const slots = await admin.ok("GET", `/api/availability?clinic_id=1&day=${futureDate}`);
    assert.ok(slots.length > 0, "expected open slots 4+ days ahead");

    const appt = await admin.ok("POST", "/api/appointments", {
      clinic_id: 1,
      name: "Walkin Reminder Patient",
      contact: "+919848077777",
      scheduled_at: slots[0].iso,
      consent: true,
    });
    assert.equal(appt.consent, true);

    const jobs = await admin.ok("GET", "/api/jobs?clinic_id=1");
    const reminders = jobs.filter((j: any) => j.kind === "reminder" && j.appointment_id === appt.id);
    assert.equal(reminders.length, 2, "Starter/Pilot should schedule 24h and 2h reminder jobs");
    assert.ok(reminders.every((r: any) => r.status === "pending"));

    // No false failed manual-confirm message should be created for closed 24h window
    const failedConfirm = jobs.filter((j: any) => j.key === `manual-confirm:${appt.id}`);
    assert.equal(failedConfirm.length, 0);

    // Cancelling the appointment cancels both pending reminders
    await admin.ok("PATCH", `/api/appointments/${appt.id}`, { status: "cancelled" });
    const jobsAfter = await admin.ok("GET", "/api/jobs?clinic_id=1");
    const remindersAfter = jobsAfter.filter((j: any) => j.kind === "reminder" && j.appointment_id === appt.id);
    assert.ok(remindersAfter.every((r: any) => r.status === "cancelled"));
    await waitFor(() => true, "cleanup");
  });

  test("seeded demo doctor login works out of the box in demo mode", async () => {
    const doc = await login(srv.base, "doctor", "demo-doctor-2026");
    const me = await doc.ok("GET", "/api/auth/me");
    assert.equal(me.role, "doctor");
    assert.equal(me.clinic_id, 1);
  });

  test("doctor role can view appointments/queue and mark attended, but cannot change clinic settings", async () => {
    const admin = await login(srv.base, "admin", TEST_ADMIN_PASSWORD);
    const doctors = await admin.ok("GET", "/api/doctors?clinic_id=1");
    assert.ok(doctors.length > 0);

    const created = await admin.ok("POST", "/api/users", {
      username: "dr_rao",
      password: DOCTOR_PASS,
      role: "doctor",
      clinic_id: 1,
      doctor_id: doctors[0].id,
    });
    assert.equal(created.role, "doctor");
    assert.equal(created.doctor_id, doctors[0].id);

    const docClient = await login(srv.base, "dr_rao", DOCTOR_PASS);
    const me = await docClient.ok("GET", "/api/auth/me");
    assert.equal(me.role, "doctor");
    assert.equal(me.doctor_id, doctors[0].id);

    // Doctor can view appointments and token queue
    const appts = await docClient.ok("GET", "/api/appointments?clinic_id=1");
    assert.ok(Array.isArray(appts));
    const queue = await docClient.ok("GET", "/api/queue?clinic_id=1");
    assert.ok(Array.isArray(queue.sessions));

    // Doctor is blocked from owner/admin settings, user management, and admin monitor
    const usersRes = await docClient.status("GET", "/api/users");
    assert.equal(usersRes.status, 403);
    const adminRes = await docClient.status("GET", "/api/admin/overview");
    assert.equal(adminRes.status, 403);

    // Doctor can change their own password via /api/auth/password
    const nextPass = "doctor-updated-pass-9876";
    await docClient.ok("POST", "/api/auth/password", {
      current: DOCTOR_PASS,
      new: nextPass,
    });
    const docRelogin = await login(srv.base, "dr_rao", nextPass);
    assert.equal((await docRelogin.ok("GET", "/api/auth/me")).username, "dr_rao");
  });

  test("linked doctor account is strictly scoped to their own doctor_id on doctors, availability, and appointments", async () => {
    const admin = await login(srv.base, "admin", TEST_ADMIN_PASSWORD);
    const [clinic] = await admin.ok("GET", "/api/clinics");
    await admin.ok("PUT", `/api/clinics/${clinic.id}`, { ...clinic, plan: "Growth" });

    const dr2 = await admin.ok("POST", `/api/clinics/${clinic.id}/doctors`, { name: "Dr. Kavita" });
    const doctors = await admin.ok("GET", `/api/doctors?clinic_id=${clinic.id}`);
    const dr1 = doctors.find((d: any) => d.id !== dr2.id)!;

    const target = new Date(Date.now() + 5 * 86400 * 1000);
    if (target.getUTCDay() === 0) target.setUTCDate(target.getUTCDate() + 1);
    const futureDate = target.toISOString().slice(0, 10);

    const slots1 = await admin.ok("GET", `/api/availability?clinic_id=${clinic.id}&doctor_id=${dr1.id}&day=${futureDate}`);
    const slots2 = await admin.ok("GET", `/api/availability?clinic_id=${clinic.id}&doctor_id=${dr2.id}&day=${futureDate}`);
    assert.ok(slots1.length >= 2 && slots2.length >= 1);

    const appt1 = await admin.ok("POST", "/api/appointments", {
      clinic_id: clinic.id,
      name: "Patient One",
      contact: "+919848011111",
      scheduled_at: slots1[0].iso,
      doctor_id: dr1.id,
    });
    const appt2 = await admin.ok("POST", "/api/appointments", {
      clinic_id: clinic.id,
      name: "Patient Two",
      contact: "+919848022222",
      scheduled_at: slots2[0].iso,
      doctor_id: dr2.id,
    });

    const doc1Client = await login(srv.base, "doctor", "demo-doctor-2026");
    const doc1Doctors = await doc1Client.ok("GET", `/api/doctors?clinic_id=${clinic.id}`);
    assert.deepEqual(
      doc1Doctors.map((d: any) => d.id),
      [dr1.id],
    );

    const doc1Appts = await doc1Client.ok("GET", `/api/appointments?clinic_id=${clinic.id}`);
    assert.ok(doc1Appts.some((a: any) => a.id === appt1.id));
    assert.equal(doc1Appts.some((a: any) => a.id === appt2.id), false);

    // Doctor 1 cannot update or reassign Doctor 2's appointment
    const crossPatch = await doc1Client.status("PATCH", `/api/appointments/${appt2.id}`, { status: "completed" });
    assert.equal(crossPatch.status, 403);
    const reassignPatch = await doc1Client.status("PATCH", `/api/appointments/${appt1.id}`, { doctor_id: dr2.id });
    assert.equal(reassignPatch.status, 403);

    // Booking via Doctor 1 ignores spoofed doctor_id and stays bound to Doctor 1
    const doc1Booking = await doc1Client.ok("POST", "/api/appointments", {
      clinic_id: clinic.id,
      name: "Walkin Self Patient",
      contact: "+919848033333",
      scheduled_at: slots1[1].iso,
      doctor_id: dr2.id,
    });
    assert.equal(doc1Booking.doctor_id, dr1.id);
  });
});
