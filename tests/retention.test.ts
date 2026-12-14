/* Retention: live patient content older than RETENTION_DAYS is deleted; recent data, demo data,
 * appointments and the audit log are kept. Runs against the in-memory store. */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.APP_MODE = "demo";
process.env.DATABASE_URL = "";

const { db } = await import("../src/store.js");
const { applyRetention, retentionDays, runRetentionIfDue } = await import("../src/worker.js");

const DAY = 24 * 3600;
const now = Math.floor(Date.now() / 1000);
const ago = (days: number) => now - days * DAY;

const LIVE_THREAD = 1;
const DEMO_THREAD = 2;

function thread(id: number, channel: "whatsapp" | "demo") {
  return {
    id,
    clinic_id: 1,
    contact: `91980000000${id}`,
    name: `Patient ${id}`,
    channel,
    mode: "bot" as const,
    attention: "",
    state: {},
    consent: true,
    opted_out: false,
    generation: 0,
    last_inbound: ago(200),
    updated: ago(200),
  };
}

function message(id: number, threadId: number, created: number) {
  return { id, thread_id: threadId, direction: "in" as const, text: `text ${id}`, provider_id: `wamid.${id}`, status: "read", created };
}

function job(id: number, threadId: number | null, status: string, created: number) {
  return {
    id,
    clinic_id: 1,
    thread_id: threadId,
    appointment_id: null,
    key: `job-${id}`,
    kind: "outbound" as const,
    status,
    attempts: 1,
    due: created,
    error: "",
    message_id: null,
    payload: { text: `payload ${id}` },
    created,
  };
}

function enquiry(id: number, lastActivity: number, threadId: number | null = null) {
  return {
    id,
    clinic_id: 1,
    thread_id: threadId,
    appointment_id: null,
    name: `Enquirer ${id}`,
    contact: `91970000000${id}`,
    source: "phone" as const,
    status: "contacted" as const,
    service_interest: "",
    assigned_to: null,
    next_followup: null,
    events: [],
    last_activity: lastActivity,
    created: ago(300),
  };
}

function lead(id: number, created: number, updated?: number) {
  return {
    id,
    name: `Lead ${id}`,
    clinic_name: "Clinic",
    city: "Hyderabad",
    phone: "919000000000",
    email: null,
    note: "",
    status: "new" as const,
    consent: true,
    created,
    ...(updated ? { updated } : {}),
  };
}

function appointment(id: number, created: number) {
  return {
    id,
    clinic_id: 1,
    doctor_id: 1,
    service_id: 1,
    service_fee: 500,
    thread_id: LIVE_THREAD,
    name: `Patient ${id}`,
    contact: "919800000001",
    starts: created,
    ends: created + 1800,
    status: "completed" as const,
    source: "whatsapp" as const,
    request_key: `appt-${id}`,
    consent: true,
    paid_amount: 500,
    reminder_response: "",
    reminder_response_at: null,
    created,
  };
}

beforeEach(() => {
  delete process.env.RETENTION_DAYS;
  db.threads = [thread(LIVE_THREAD, "whatsapp"), thread(DEMO_THREAD, "demo")] as any;
  db.messages = [];
  db.jobs = [];
  db.enquiries = [];
  db.leads = [];
  db.voice_calls = [];
  db.appointments = [];
  db.audits = [];
});

const ids = (rows: { id: number }[]) => rows.map((r) => r.id).sort((a, b) => a - b);

test("old live messages are deleted and recent ones kept", () => {
  db.messages = [message(1, LIVE_THREAD, ago(91)), message(2, LIVE_THREAD, ago(89))] as any;
  applyRetention(now);
  assert.deepEqual(ids(db.messages), [2]);
});

test("old finished jobs are deleted; recent and still-pending jobs are kept", () => {
  db.jobs = [
    job(1, LIVE_THREAD, "accepted", ago(91)),
    job(2, null, "completed", ago(120)), // inbound jobs carry the message text in their payload
    job(3, LIVE_THREAD, "failed", ago(91)),
    job(4, LIVE_THREAD, "accepted", ago(10)),
    job(5, LIVE_THREAD, "retry", ago(91)),
    job(6, LIVE_THREAD, "pending", ago(91)),
  ] as any;
  applyRetention(now);
  assert.deepEqual(ids(db.jobs), [4, 5, 6]);
});

test("enquiries and sales leads with no activity in the period are deleted", () => {
  db.enquiries = [enquiry(1, ago(91)), enquiry(2, ago(30))] as any;
  db.leads = [lead(1, ago(91)), lead(2, ago(30)), lead(3, ago(200), ago(5))] as any;
  applyRetention(now);
  assert.deepEqual(ids(db.enquiries), [2]);
  assert.deepEqual(ids(db.leads), [2, 3], "a lead whose stage changed recently is still active");
});

test("voice retention removes old live transcripts and keeps recent and demo records", () => {
  db.voice_calls = [
    { id: 1, provider: "vapi", created: ago(92), ended_at: ago(91), transcript: "old" },
    { id: 2, provider: "vapi", created: ago(20), ended_at: ago(20), transcript: "recent" },
    { id: 3, provider: "demo", created: ago(120), ended_at: ago(120), transcript: "demo" },
  ] as typeof db.voice_calls;
  assert.equal(applyRetention(now), true);
  assert.deepEqual(ids(db.voice_calls), [2, 3]);
  assert.match(db.audits.at(-1)?.target || "", /voice_calls=1/);
});

test("demo conversations, appointments and the audit log are never touched", () => {
  db.messages = [message(1, DEMO_THREAD, ago(400))] as any;
  db.jobs = [job(1, DEMO_THREAD, "accepted", ago(400))] as any;
  db.enquiries = [enquiry(1, ago(400), DEMO_THREAD)] as any;
  db.appointments = [appointment(1, ago(400))] as any;
  db.audit("staff", "something.old", 1, 1);
  db.audits[0].created = ago(400);
  applyRetention(now);
  assert.deepEqual(ids(db.messages), [1]);
  assert.deepEqual(ids(db.jobs), [1]);
  assert.deepEqual(ids(db.enquiries), [1]);
  assert.deepEqual(ids(db.appointments), [1]);
  assert.equal(db.audits.filter((a) => a.action === "something.old").length, 1);
});

test("a pass that deletes something records it in the audit log, without patient details", () => {
  db.messages = [message(1, LIVE_THREAD, ago(91))] as any;
  assert.equal(applyRetention(now), true);
  const entry = db.audits.find((a) => a.action === "retention.applied");
  assert.ok(entry, "expected a retention audit entry");
  assert.equal(entry.actor, "system");
  assert.doesNotMatch(entry.target, /text 1|9198/);
});

test("a pass with nothing to delete reports no change", () => {
  db.messages = [message(1, LIVE_THREAD, ago(1))] as any;
  assert.equal(applyRetention(now), false);
  assert.equal(db.audits.length, 0);
});

test("RETENTION_DAYS sets the period", () => {
  process.env.RETENTION_DAYS = "30";
  assert.equal(retentionDays(), 30);
  db.messages = [message(1, LIVE_THREAD, ago(31)), message(2, LIVE_THREAD, ago(29))] as any;
  applyRetention(now);
  assert.deepEqual(ids(db.messages), [2]);
});

test("RETENTION_DAYS unset, 0 or invalid falls back to 90", () => {
  for (const value of [undefined, "", "0", "-5", "ninety"]) {
    if (value === undefined) delete process.env.RETENTION_DAYS;
    else process.env.RETENTION_DAYS = value;
    assert.equal(retentionDays(), 90, `RETENTION_DAYS=${value}`);
  }
  process.env.RETENTION_DAYS = "0";
  db.messages = [message(1, LIVE_THREAD, ago(91)), message(2, LIVE_THREAD, ago(89))] as any;
  applyRetention(now);
  assert.deepEqual(ids(db.messages), [2], "0 must not mean 'delete everything'");
});

test("the worker runs the pass once a day", () => {
  db.messages = [message(1, LIVE_THREAD, ago(91))] as any;
  assert.equal(runRetentionIfDue(now), true);
  assert.deepEqual(ids(db.messages), []);

  db.messages = [message(2, LIVE_THREAD, ago(91))] as any;
  assert.equal(runRetentionIfDue(now + 3600), false, "a second pass within the day is skipped");
  assert.deepEqual(ids(db.messages), [2]);

  assert.equal(runRetentionIfDue(now + DAY), true);
  assert.deepEqual(ids(db.messages), []);
});
