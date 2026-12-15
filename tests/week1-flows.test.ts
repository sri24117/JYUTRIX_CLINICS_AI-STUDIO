import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { freePort, login, startServer, TEST_ADMIN_PASSWORD, waitFor } from "./helpers/server.js";

describe("Week 1 flows: missed-call auto-WhatsApp & post-visit review template", () => {
  const VOICE_KEY = "week1-voice-tool-secret-key";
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
        res.end(JSON.stringify({ messages: [{ id: `wamid.W1_${sentToKapso.length}` }] }));
      });
    });
    const mockPort = await freePort();
    await new Promise<void>((resolve) => mockKapso.listen(mockPort, "127.0.0.1", () => resolve()));

    srv = await startServer({
      VOICE_TOOL_KEY: VOICE_KEY,
      KAPSO_API_KEY: "test-kapso-key",
      KAPSO_WEBHOOK_SECRET: "test-webhook-secret",
      KAPSO_BASE_URL: `http://127.0.0.1:${mockPort}`,
    });

    const admin = await login(srv.base, "admin", TEST_ADMIN_PASSWORD);
    const clinics = await admin.ok("GET", "/api/clinics");
    const clinic = clinics[0];
    await admin.ok("PUT", `/api/clinics/${clinic.id}`, {
      ...clinic,
      number_id: "5559990001",
      enabled: true,
      missed_call_template_approved: true,
      review_template_approved: true,
    });
  });

  after(async () => {
    await srv?.stop();
    await new Promise<void>((resolve) => mockKapso?.close(() => resolve()));
  });

  test("rejects unauthenticated missed-call webhook", async () => {
    const res = await fetch(`${srv.base}/api/webhooks/missed-call/1`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ caller_phone: "+919848011111" }),
    });
    assert.equal(res.status, 401);
  });

  test("missed call creates enquiry, logs call, deduplicates, and sends WhatsApp template", async () => {
    const payload = {
      call_id: "missed-hyderabad-1",
      caller_phone: "+919848022222",
      caller_name: "Srinivas Rao",
      provider: "exotel",
    };

    const res = await fetch(`${srv.base}/api/webhooks/missed-call/1`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${VOICE_KEY}`,
      },
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, 201);
    const body: any = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.duplicate, false);
    assert.equal(body.whatsapp_status, "queued");
    assert.ok(body.enquiry_id > 0);

    await waitFor(
      () => sentToKapso.find((m) => m.to === "919848022222" && m.type === "template"),
      "missed-call template sent to Kapso",
    );
    const tplMsg = sentToKapso.find((m) => m.to === "919848022222" && m.type === "template");
    assert.equal(tplMsg.template.name, "jyutrix_missed_call_followup");

    // Repeated call_id is treated as duplicate and does not send twice
    const dupRes = await fetch(`${srv.base}/api/webhooks/missed-call/1`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${VOICE_KEY}`,
      },
      body: JSON.stringify(payload),
    });
    assert.equal(dupRes.status, 200);
    const dupBody: any = await dupRes.json();
    assert.equal(dupBody.duplicate, true);
  });

  test("completing a consented staff booking outside 24h window sends review template", async () => {
    const admin = await login(srv.base, "admin", TEST_ADMIN_PASSWORD);
    const slots = await admin.ok("GET", "/api/availability?clinic_id=1");
    assert.ok(slots.length > 0);

    const appt = await admin.ok("POST", "/api/appointments", {
      clinic_id: 1,
      name: "Kavitha Reddy",
      contact: "+919848033333",
      scheduled_at: slots[0].iso,
      consent: true,
    });

    await admin.ok("PATCH", `/api/appointments/${appt.id}`, { status: "completed" });

    await waitFor(
      () => sentToKapso.find((m) => m.to === "919848033333" && m.type === "template"),
      "post-visit review template sent to Kapso",
    );
    const reviewMsg = sentToKapso.find((m) => m.to === "919848033333" && m.type === "template");
    assert.equal(reviewMsg.template.name, "jyutrix_visit_review");
  });

  test("demo missed-call simulator replies in demo mode without calling Kapso", async () => {
    const beforeCount = sentToKapso.length;
    const admin = await login(srv.base, "admin", TEST_ADMIN_PASSWORD);
    const sim = await admin.ok("POST", "/api/clinics/1/missed-call/simulate", {
      caller_name: "Demo Missed Caller",
      caller_phone: "+919999000099",
    });
    assert.equal(sim.ok, true);
    assert.equal(sim.whatsapp_status, "demo");
    assert.ok(String(sim.reply_preview).includes("Sorry we missed your call"));
    assert.equal(sentToKapso.length, beforeCount);
  });
});
