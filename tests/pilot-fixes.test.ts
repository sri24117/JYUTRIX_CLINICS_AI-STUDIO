/* Fixes found in the pilot-readiness audit. These call the code directly; node --test runs each
 * file in its own process, so the in-memory store starts empty here. */
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { db, ensureCatalog, nowSec } from "../src/store.js";
import type { Clinic } from "../src/store.js";
import { available, book, localParts } from "../src/booking.js";
import { tryStaffCommand } from "../src/receptionist.js";
import { launchRecallCampaign } from "../src/recalls.js";

const STAFF_PHONE = "919876543210";
let clinic: Clinic;
let slots: number[];

function staffTime(stamp: number): string {
  const lp = localParts(clinic.timezone, stamp);
  return `${lp.dateStr} ${String(lp.hour).padStart(2, "0")}:${String(lp.minute).padStart(2, "0")}`;
}

before(() => {
  db.bootstrap();
  clinic = db.clinics[0];
  clinic.enabled = true;
  clinic.staff_phones = [`+${STAFF_PHONE}`];
  ensureCatalog(clinic);
  slots = available(clinic, { count: 2 });
  assert.equal(slots.length, 2, "expected two open slots");
});

test("staff UNBLOCK refuses to cancel a patient's own booking", () => {
  const appt = book(clinic, null, slots[0], "patient-booking", {
    source: "whatsapp",
    name: "Real Patient",
    contact: "919000011111",
    consent: true,
  });
  const reply = tryStaffCommand(clinic, STAFF_PHONE, `UNBLOCK ${staffTime(slots[0])}`, "evt-unblock-1");
  assert.match(String(reply), /patient booking/i);
  assert.equal(appt.status, "confirmed");
});

test("staff UNBLOCK still releases a desk block", () => {
  const blockReply = tryStaffCommand(clinic, STAFF_PHONE, `BLOCK ${staffTime(slots[1])} Ramesh`, "evt-block-2");
  assert.ok(blockReply);
  const block = db.appointments.find((a) => a.starts === slots[1] && a.status === "confirmed");
  assert.ok(block, "block should exist");
  const reply = tryStaffCommand(clinic, STAFF_PHONE, `UNBLOCK ${staffTime(slots[1])}`, "evt-unblock-2");
  assert.match(String(reply), /Released/);
  assert.equal(block!.status, "cancelled");
});

test("a recall sent as plain text carries no internal template label", () => {
  const contact = "919000022222";
  db.appointments.push({
    id: db.nextId("appointments"),
    clinic_id: clinic.id,
    doctor_id: null as any,
    service_id: null as any,
    service_fee: 0,
    thread_id: null,
    name: "Past Patient",
    contact,
    starts: nowSec() - 200 * 86400,
    ends: nowSec() - 200 * 86400 + 1800,
    status: "completed",
    source: "staff",
    request_key: "past-visit",
    consent: true,
    paid_amount: 0,
    reminder_response: "pending",
    reminder_response_at: null,
    created: nowSec() - 200 * 86400,
  } as any);
  launchRecallCampaign(clinic, { kind: "six_month_checkup", days: 0, contacts: [contact], actor: "test" });
  const job = db.jobs.find((j) => j.kind === "recall" && j.key.endsWith(`:${contact}`));
  assert.ok(job, "recall job should be queued");
  assert.doesNotMatch(String(job!.payload.text), /\[Template:/);
  const message = db.messages.find((m) => m.id === job!.message_id);
  assert.doesNotMatch(String(message?.text), /\[Template:/);
});

test("a bad time zone or doctor schedule is refused and changes nothing", async () => {
  const { login, startServer, TEST_ADMIN_PASSWORD } = await import("./helpers/server.js");
  const srv = await startServer({});
  try {
    const admin = await login(srv.base, "admin", TEST_ADMIN_PASSWORD);
    const [c] = await admin.ok("GET", "/api/clinics");
    const badZone = await admin.status("PUT", `/api/clinics/${c.id}`, { ...c, name: "Renamed Clinic", timezone: "Mars/Olympus" });
    assert.equal(badZone.status, 422);
    const [after] = await admin.ok("GET", "/api/clinics");
    assert.equal(after.name, c.name);
    assert.equal(after.timezone, c.timezone);

    const [doctor] = await admin.ok("GET", `/api/doctors?clinic_id=${c.id}`);
    const badSchedule = await admin.status("PUT", `/api/doctors/${doctor.id}`, {
      name: "Dr. Renamed",
      schedule: { open: "nine", close: "17:00", duration: 30 },
    });
    assert.equal(badSchedule.status, 422);
    const [doctorAfter] = await admin.ok("GET", `/api/doctors?clinic_id=${c.id}`);
    assert.equal(doctorAfter.name, doctor.name);
    assert.equal(doctorAfter.schedule.open, doctor.schedule.open);
  } finally {
    await srv.stop();
  }
});
