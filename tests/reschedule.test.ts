/* A patient can move their appointment over WhatsApp. These tests drive the same message
 * handler the WhatsApp webhook uses; node --test runs each file in its own process. */
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/store.js";
import type { Clinic } from "../src/store.js";
import { inbound } from "../src/receptionist.js";

let clinic: Clinic;
let n = 0;

function say(contact: string, text: string, channel: "whatsapp" | "demo" = "whatsapp"): string {
  n += 1;
  return inbound(clinic, contact, "Reschedule Patient", text, `reschedule-test-${n}`, { channel }).reply;
}

/** The number to reply with to pick an offered slot that is not `avoid` (a start time). */
function optionOtherThan(contact: string, avoid: number): string {
  const thread = db.threads.find((t) => t.contact === contact)!;
  const slots: number[] = (thread.state as { slots?: number[] }).slots ?? [];
  const index = slots.findIndex((s) => s !== avoid);
  assert.ok(index >= 0, "no other slot offered");
  return String(index + 1);
}

/** Books through the chat and returns the confirmed appointment. */
function bookByChat(contact: string, channel: "whatsapp" | "demo") {
  let reply = say(contact, "BOOK", channel);
  if (/Which service/.test(reply)) reply = say(contact, "1", channel);
  assert.match(reply, /Reply 1, 2 or 3/);
  assert.match(say(contact, "1", channel), /Reply YES to confirm/);
  assert.match(say(contact, "YES", channel), /Confirmed: appointment #/);
  const appt = db.appointments.find((a) => a.contact === contact && a.status === "confirmed");
  assert.ok(appt, "appointment should be confirmed");
  return appt;
}

before(() => {
  db.bootstrap();
  clinic = db.clinics[0];
  assert.ok(clinic, "demo clinic should exist");
  clinic.enabled = true;
});

for (const channel of ["whatsapp", "demo"] as const) {
  test(`${channel}: a patient can reschedule to another offered slot`, () => {
    const contact = channel === "whatsapp" ? "919800000001" : "919800000002";
    const appt = bookByChat(contact, channel);
    const oldStarts = appt.starts;

    const list = say(contact, "RESCHEDULE", channel);
    assert.match(list, /Reply 1, 2 or 3/);
    const hold = say(contact, optionOtherThan(contact, oldStarts), channel);
    assert.match(hold, /Reply YES to confirm/);

    const done = say(contact, "YES", channel);
    assert.doesNotMatch(done, /no longer available/);
    const moved = db.appointments.find((a) => a.id === appt.id)!;
    assert.equal(moved.status, "confirmed");
    assert.notEqual(moved.starts, oldStarts, "appointment should have moved");
    assert.equal(
      db.appointments.filter((a) => a.contact === contact && a.status === "confirmed").length,
      1,
      "rescheduling must not create a second appointment",
    );
    assert.equal(
      db.holds.filter((h) => h.thread_id === moved.thread_id).length,
      0,
      "the patient's hold is released once the appointment moves",
    );
  });
}

test("rescheduling still refuses a slot another patient is holding", () => {
  const mover = "919800000003";
  const other = "919800000004";
  const appt = bookByChat(mover, "whatsapp");

  const list = say(mover, "RESCHEDULE");
  assert.match(list, /Reply 1, 2 or 3/);
  const choice = optionOtherThan(mover, appt.starts);
  assert.match(say(mover, choice), /Reply YES to confirm/);
  const held = db.holds.find((h) => h.thread_id === appt.thread_id)!;
  assert.ok(held, "mover should hold the chosen slot");

  // Another patient's hold appears on the same slot before the mover confirms.
  const otherThread = db.threads.find((t) => t.contact === other) ?? null;
  db.holds.push({
    ...held,
    id: db.nextId("holds"),
    thread_id: (otherThread?.id ?? -1),
  });
  held.expires = 0; // the mover's own hold lapses
  assert.match(say(mover, "YES"), /no longer available/);
  assert.notEqual(db.appointments.find((a) => a.id === appt.id)!.starts, held.starts);
});
