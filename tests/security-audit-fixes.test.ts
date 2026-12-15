import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { freePort, login, startServer, TEST_ADMIN_PASSWORD, waitFor } from "./helpers/server.js";

describe("Security & reliability audit fixes", () => {
  const GLOBAL_VOICE_KEY = "global-voice-key-1234";
  const CLINIC2_VOICE_KEY = "clinic-two-secret-5678";
  let mockKapso: http.Server;
  let srv: Awaited<ReturnType<typeof startServer>>;
  const sentToKapso: Record<string, any>[] = [];

  before(async () => {
    mockKapso = http.createServer((req, res) => {
      let data = "";
      req.on("data", (c) => (data += c));
      req.on("end", () => {
        if (data) sentToKapso.push(JSON.parse(data));
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ messages: [{ id: `wamid.AUD_${sentToKapso.length}` }] }));
      });
    });
    const mockPort = await freePort();
    await new Promise<void>((resolve) => mockKapso.listen(mockPort, "127.0.0.1", () => resolve()));

    srv = await startServer({
      VOICE_TOOL_KEY: GLOBAL_VOICE_KEY,
      VOICE_TOOL_KEY_2: CLINIC2_VOICE_KEY,
      KAPSO_API_KEY: "test-kapso-key",
      KAPSO_WEBHOOK_SECRET: "audit-webhook-secret",
      KAPSO_BASE_URL: `http://127.0.0.1:${mockPort}`,
    });

    const admin = await login(srv.base, "admin", TEST_ADMIN_PASSWORD);
    const [clinic1] = await admin.ok("GET", "/api/clinics");
    await admin.ok("PUT", `/api/clinics/${clinic1.id}`, {
      ...clinic1,
      plan: "Growth",
      number_id: "5551112223",
      enabled: true,
      template_approved: true,
      staff_phones: ["+919876543210"],
    });

    await admin.ok("POST", "/api/clinics", {
      name: "Second Clinic",
      doctor: "Dr. Two",
      phone: "+919000000002",
      address: "Road 2, Hyderabad",
    });

    await admin.ok("POST", "/api/users", {
      username: "recep_audit",
      password: "recep-audit-pass-2026",
      role: "receptionist",
      clinic_id: 1,
    });
  });

  after(async () => {
    await srv?.stop();
    await new Promise<void>((resolve) => mockKapso?.close(() => resolve()));
  });

  test("enforces RBAC role gates for doctor and receptionist accounts", async () => {
    const recep = await login(srv.base, "recep_audit", "recep-audit-pass-2026");
    const doctor = await login(srv.base, "doctor", "demo-doctor-2026");

    for (const [method, url] of [
      ["GET", "/api/reports/performance?clinic_id=1"],
      ["GET", "/api/reports/export?clinic_id=1"],
      ["GET", "/api/reviews?clinic_id=1"],
      ["GET", "/api/waitlist?clinic_id=1"],
      ["GET", "/api/recalls/candidates?clinic_id=1"],
      ["GET", "/api/recalls/campaigns?clinic_id=1"],
      ["GET", "/api/voice/calls?clinic_id=1"],
      ["GET", "/api/clinics/1/readiness"],
    ] as const) {
      const r = await recep.status(method, url);
      assert.equal(r.status, 403, `receptionist should get 403 on ${method} ${url}`);
      const d = await doctor.status(method, url);
      assert.equal(d.status, 403, `doctor should get 403 on ${method} ${url}`);
    }

    // Receptionist keeps Overview / Enquiries / Jobs access; doctor is blocked from those too
    assert.equal((await recep.status("GET", "/api/reports?clinic_id=1")).status, 200);
    assert.equal((await recep.status("GET", "/api/enquiries?clinic_id=1")).status, 200);
    for (const [method, url, body] of [
      ["GET", "/api/reports?clinic_id=1", undefined],
      ["GET", "/api/threads?clinic_id=1", undefined],
      ["GET", "/api/enquiries?clinic_id=1", undefined],
      ["GET", "/api/followups?clinic_id=1", undefined],
      ["GET", "/api/jobs?clinic_id=1", undefined],
      ["POST", "/api/demo/message", { clinic_id: 1, contact: "919999000100", text: "Hi" }],
    ] as const) {
      const d = await doctor.status(method, url, body);
      assert.equal(d.status, 403, `doctor should get 403 on ${method} ${url}`);
    }
  });

  test("validates numeric inputs, service durations, prototype lookups, queue rules, and malformed JSON", async () => {
    const admin = await login(srv.base, "admin", TEST_ADMIN_PASSWORD);

    // Invalid JSON -> 400 (not 500)
    const badJson = await fetch(`${srv.base}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{bad json",
    });
    assert.equal(badJson.status, 400);

    // Zero or negative service duration refused (prevents infinite slot-loop DoS)
    assert.equal((await admin.status("POST", "/api/clinics/1/services", { name: "Zero Min", duration: 0, fee: 500 })).status, 422);
    assert.equal((await admin.status("POST", "/api/clinics/1/services", { name: "Neg Min", duration: -10, fee: 500 })).status, 422);

    // Enquiry float/NaN next_followup, invalid followup outcome/days, and admin assignee enumeration refused
    const enq = await admin.ok("POST", "/api/enquiries", {
      clinic_id: 1,
      name: "Validation Patient",
      contact: "+919848044401",
      source: "phone",
    });
    assert.equal((await admin.status("PATCH", `/api/enquiries/${enq.id}`, { next_followup: 1734248000.5 })).status, 422);
    assert.equal((await admin.status("PATCH", `/api/enquiries/${enq.id}`, { next_followup: "NaN" })).status, 422);
    assert.equal((await admin.status("PATCH", `/api/enquiries/${enq.id}`, { assigned_to: "admin" })).status, 422);
    assert.equal((await admin.status("POST", `/api/enquiries/${enq.id}/followup`, { outcome: "toString" })).status, 422);
    assert.equal((await admin.status("POST", `/api/enquiries/${enq.id}/followup`, { outcome: "snooze", next_in_days: 0.5 })).status, 422);

    // Prototype key on onboarding signoff refused with 404
    assert.equal((await admin.status("PUT", "/api/clinics/1/onboarding/toString", { done: true })).status, 404);

    // Non-finite voice-pack threshold rejected instead of saving NaN
    assert.equal(
      (await admin.status("PUT", "/api/clinics/1/voice-pack", { voice_pack: "starter_100", voice_alert_threshold_pct: "bad" })).status,
      422,
    );

    // Queue validation: bad HH:MM, unknown session on /next, reopening cancelled token
    assert.equal(
      (
        await admin.status("PUT", "/api/clinics/1/queue-settings", {
          booking_mode: "hybrid",
          token_sessions: [{ id: "m1", label: "Morning", start: "99:99", end: "12:00", max_tokens: 20, avg_minutes: 10 }],
        })
      ).status,
      422,
    );
    assert.equal((await admin.status("POST", "/api/queue/next", { clinic_id: 1, session_id: "unknown_session" })).status, 422);
    const issued = await admin.ok("POST", "/api/queue/tokens", {
      clinic_id: 1,
      session_id: "morning",
      patient_name: "Queue Audit",
      source: "walk_in",
    });
    await admin.ok("PATCH", `/api/queue/tokens/${issued.token.id}`, { status: "cancelled" });
    assert.equal((await admin.status("PATCH", `/api/queue/tokens/${issued.token.id}`, { status: "waiting" })).status, 409);
  });

  test("demo channel never triggers live staff BLOCK/UNBLOCK commands", async () => {
    const admin = await login(srv.base, "admin", TEST_ADMIN_PASSWORD);
    const beforeAppts = await admin.ok("GET", "/api/appointments?clinic_id=1");
    await admin.ok("POST", "/api/demo/message", {
      clinic_id: 1,
      contact: "919876543210",
      name: "Staff Phone In Demo",
      text: "BLOCK 11:00 LiveLeakTest",
    });
    const afterAppts = await admin.ok("GET", "/api/appointments?clinic_id=1");
    assert.equal(
      afterAppts.some((a: any) => String(a.name).includes("LiveLeakTest") && a.source === "staff"),
      false,
    );
    assert.equal(afterAppts.length, beforeAppts.length);
  });

  test("recall campaign delivers approved Meta template outside 24h window and ignores erased patients", async () => {
    const admin = await login(srv.base, "admin", TEST_ADMIN_PASSWORD);
    const slots = await admin.ok("GET", "/api/availability?clinic_id=1");
    assert.ok(slots.length >= 2);

    // Book & complete two consented patients (one will be erased, one stays eligible)
    const apptKeep = await admin.ok("POST", "/api/appointments", {
      clinic_id: 1,
      name: "Meena Recall",
      contact: "+919848077881",
      scheduled_at: slots[0].iso,
      consent: true,
    });
    await admin.ok("PATCH", `/api/appointments/${apptKeep.id}`, { status: "completed" });

    const apptErase = await admin.ok("POST", "/api/appointments", {
      clinic_id: 1,
      name: "Erase Me Patient",
      contact: "+919848077882",
      scheduled_at: slots[1].iso,
      consent: true,
    });
    // Simulate a call using 10-digit local format to verify DPDP country-code erasure matching
    await fetch(`${srv.base}/api/voice/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${GLOBAL_VOICE_KEY}` },
      body: JSON.stringify({
        clinic_id: 1,
        call_id: "dpdp-10digit-call",
        caller_number: "9848077882",
        duration_seconds: 60,
        transcript: "Confidential caller query",
      }),
    });
    await admin.ok("PATCH", `/api/appointments/${apptErase.id}`, { status: "completed" });

    const threads: any[] = await admin.ok("GET", "/api/threads?clinic_id=1");
    const eraseThread = threads.find((t) => t.contact === "919848077882");
    assert.ok(eraseThread);
    await admin.ok("DELETE", `/api/threads/${eraseThread.id}/patient`);

    // Both the WhatsApp thread and the 10-digit local voice call should be erased
    const callsAfter = await admin.ok("GET", "/api/voice/calls?clinic_id=1");
    assert.equal(callsAfter.calls.some((c: any) => c.call_id === "dpdp-10digit-call"), false);

    // Erased patient must not appear in recall candidates; Meena should (with days=0)
    const candRes = await admin.ok("GET", "/api/recalls/candidates?clinic_id=1&kind=six_month_checkup&days=0");
    assert.equal(candRes.candidates.some((c: any) => c.contact === "deleted" || c.patient_name === "Deleted patient"), false);
    assert.ok(candRes.candidates.some((c: any) => c.contact === "919848077881"));

    // Launch recall targeting Meena; she has last_inbound=0 (>24h closed), so worker must send template
    const beforeCount = sentToKapso.length;
    await admin.ok("POST", "/api/recalls/campaigns", {
      clinic_id: 1,
      kind: "six_month_checkup",
      days: 0,
      contacts: ["919848077881"],
    });
    await waitFor(
      () => sentToKapso.slice(beforeCount).find((m) => m.to === "919848077881" && m.type === "template"),
      "recall WhatsApp template delivered to Kapso",
    );
    const tpl = sentToKapso.slice(beforeCount).find((m) => m.to === "919848077881" && m.type === "template");
    assert.equal(tpl.template.name, "jyutrix_recall_checkup");
  });

  test("per-clinic VOICE_TOOL_KEY_<id> isolates clinic 2 from global VOICE_TOOL_KEY", async () => {
    const blocked = await fetch(`${srv.base}/api/voice/tools`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${GLOBAL_VOICE_KEY}` },
      body: JSON.stringify({ clinic_id: 2, action: "info" }),
    });
    assert.equal(blocked.status, 401);

    const allowed = await fetch(`${srv.base}/api/voice/tools`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${CLINIC2_VOICE_KEY}` },
      body: JSON.stringify({ clinic_id: 2, action: "info" }),
    });
    assert.equal(allowed.status, 200);
  });

  test("domain invariants: explicit 0s voice call isn't billed, foreign staff suffix rejected, and STOP clears appt consent", async () => {
    process.env.APP_MODE = "demo";
    const { normalizeVoiceWebhookPayload } = await import("../src/voice.js");
    const { isAuthorizedStaffContact, inboundAsync } = await import("../src/receptionist.js");
    const { normalizeKapsoPayload } = await import("../src/kapso.js");
    const { book } = await import("../src/booking.js");
    const { db, defaultSchedule, ensureCatalog } = await import("../src/store.js");

    // 1. Explicit duration_seconds: 0 is NOT overwritten by ended_at - started_at
    const v = normalizeVoiceWebhookPayload({
      clinic_id: 1,
      call_id: "zero-dur-test",
      duration_seconds: 0,
      started_at: 1700000000,
      ended_at: 1700000180,
    });
    assert.equal(v.duration_seconds, 0);
    assert.equal(v.outcome, "missed");

    // 2. Foreign +1 number sharing last 10 digits with Indian +91 staff phone is rejected
    const mockClinic: any = {
      id: 99,
      name: "Unit Clinic",
      doctor: "Dr. Unit",
      phone: "+919000000099",
      address: "Test",
      timezone: "Asia/Kolkata",
      fee: 500,
      schedule: defaultSchedule(),
      services: ["Consultation"],
      faqs: [],
      number_id: "999",
      enabled: true,
      template_approved: true,
      reminder_buttons_approved: false,
      plan: "Starter",
      monthly_fee: 4999,
      monthly_limit: 2000,
      pilot_end: null,
      followup_hours: 4,
      baseline: null,
      onboarding: {},
      staff_phones: ["+919876543210"],
    };
    assert.equal(isAuthorizedStaffContact(mockClinic, "919876543210"), true);
    assert.equal(isAuthorizedStaffContact(mockClinic, "9876543210"), true);
    assert.equal(isAuthorizedStaffContact(mockClinic, "19876543210"), false);

    // 3. Inbound Kapso message header cannot be spoofed to status=failed
    const spoofed = normalizeKapsoPayload(
      {
        phone_number_id: "999",
        message: { id: "m1", from: "919999000111", timestamp: 1730000000, type: "text", text: { body: "BOOK" }, kapso: { direction: "inbound" } },
      },
      "whatsapp.message.failed",
    );
    assert.equal(spoofed.length, 0);

    // 4. STOP clears appt.consent so later START does not resurrect old consent
    db.clinics.push(mockClinic);
    const { doctors, services } = ensureCatalog(mockClinic);
    const futureTs = Math.floor(Date.now() / 1000) + 4 * 86400;
    const d = new Date(futureTs * 1000);
    d.setUTCHours(5, 0, 0, 0); // 10:30 IST
    if (d.getUTCDay() === 0) d.setUTCDate(d.getUTCDate() + 1);
    const appt = book(mockClinic, null, Math.floor(d.getTime() / 1000), "stop-consent-key", {
      source: "staff",
      name: "Consent Patient",
      contact: "919848099111",
      consent: true,
      doctorId: doctors[0].id,
      serviceId: services[0].id,
    });
    assert.equal(appt.consent, true);
    await inboundAsync(mockClinic, "919848099111", "Consent Patient", "STOP", "k-stop-1", { channel: "whatsapp" });
    assert.equal(appt.consent, false);
    const { thread } = await inboundAsync(mockClinic, "919848099111", "Consent Patient", "START", "k-start-1", { channel: "whatsapp" });
    assert.equal(thread.opted_out, false);
    assert.equal(thread.consent, false);
    assert.equal(appt.consent, false);
  });
});
