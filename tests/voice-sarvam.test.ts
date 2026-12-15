import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { login, startServer, TEST_ADMIN_PASSWORD } from "./helpers/server.js";

describe("Sarvam ready-made voice agent & Rs 10/min overage defaults", () => {
  const VOICE_KEY = "sarvam-pilot-voice-key-123";
  let srv: Awaited<ReturnType<typeof startServer>>;

  before(async () => {
    srv = await startServer({ VOICE_TOOL_KEY: VOICE_KEY });
  });

  after(async () => {
    await srv?.stop();
  });

  test("defaults voice overage to Rs 10/min and preserves sarvam provider", async () => {
    const admin = await login(srv.base, "admin", TEST_ADMIN_PASSWORD);
    const updated = await admin.ok("PUT", "/api/clinics/1/voice-pack", {
      voice_pack: "growth_300",
    });
    assert.equal(updated.clinic.voice_extra_rate, 10);
    assert.equal(updated.usage.extra_rate_inr, 10);
    assert.equal(updated.usage.minutes_included, 300);

    // Simulate two Sarvam calls (180 min + 125 min = 305 min, plus 4 seeded demo min = 309 min -> 9 min overage @ Rs 10 = Rs 90)
    await fetch(`${srv.base}/api/voice/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${VOICE_KEY}`,
      },
      body: JSON.stringify({
        clinic_id: 1,
        call_id: "sarvam-call-001",
        provider: "sarvam",
        caller_number: "+919848055555",
        caller_name: "Padma Rao",
        duration_sec: 180 * 60,
        outcome: "booking_requested",
        summary: "Asked for dental cleaning slot tomorrow at 10 AM.",
      }),
    });
    const hookRes = await fetch(`${srv.base}/api/voice/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${VOICE_KEY}`,
      },
      body: JSON.stringify({
        clinic_id: 1,
        call_id: "sarvam-call-002",
        provider: "sarvam",
        caller_number: "+919848055556",
        caller_name: "Suresh Babu",
        duration_sec: 125 * 60,
        outcome: "info_answered",
        summary: "Asked about consultation timings.",
      }),
    });
    assert.equal(hookRes.status, 201);
    const hookData: any = await hookRes.json();
    assert.equal(hookData.call.provider, "sarvam");
    assert.equal(hookData.call.billable_minutes, 125);
    assert.equal(hookData.usage.minutes_used, 309);
    assert.equal(hookData.usage.overage_minutes, 9);
    assert.equal(hookData.usage.overage_charge_inr, 90);
  });

  test("Sarvam voice tool endpoint returns info, slots, and logs staff-confirmed request", async () => {
    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${VOICE_KEY}`,
    };

    const infoRes = await fetch(`${srv.base}/api/voice/tools`, {
      method: "POST",
      headers,
      body: JSON.stringify({ clinic_id: 1, action: "info" }),
    });
    assert.equal(infoRes.status, 200);
    const info: any = await infoRes.json();
    assert.equal(info.clinic_id, 1);

    const availRes = await fetch(`${srv.base}/api/voice/tools`, {
      method: "POST",
      headers,
      body: JSON.stringify({ clinic_id: 1, action: "availability" }),
    });
    assert.equal(availRes.status, 200);
    const avail: any = await availRes.json();
    assert.ok(avail.slots.length > 0);

    const reqRes = await fetch(`${srv.base}/api/voice/tools`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        clinic_id: 1,
        action: "request",
        call_id: "sarvam-req-001",
        contact: "+919848066666",
        name: "Venkat",
        scheduled_at: avail.slots[0].iso,
      }),
    });
    assert.equal(reqRes.status, 201);
    const reqBody: any = await reqRes.json();
    assert.equal(reqBody.status, "pending_staff_confirmation");
    assert.equal(reqBody.slot_held, true);
  });
});
