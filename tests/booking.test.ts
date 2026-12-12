/* The shared schedule refuses double bookings. These tests call the booking code directly;
 * node --test runs each file in its own process, so the in-memory store starts empty here. */
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { HttpError, db, ensureCatalog, nowSec } from "../src/store.js";
import type { Clinic, Doctor } from "../src/store.js";
import { available, book, localParts } from "../src/booking.js";

let clinic: Clinic;
let doctor1: Doctor;
let doctor2: Doctor;
let slots: number[];

const staff = (extra: Record<string, unknown> = {}) => ({
  source: "staff" as const,
  name: "A",
  contact: "911111111111",
  ...extra,
});

function assertRefused(fn: () => unknown) {
  assert.throws(fn, (err: unknown) => err instanceof HttpError && err.status === 409);
}

before(() => {
  db.bootstrap();
  clinic = db.clinics[0];
  assert.ok(clinic, "demo clinic should exist");
  clinic.plan = "Growth";
  const { doctors } = ensureCatalog(clinic);
  doctor1 = doctors[0];
  doctor2 = {
    id: db.nextId("doctors"),
    clinic_id: clinic.id,
    name: "Dr. Second",
    schedule: structuredClone(doctor1.schedule),
    active: true,
  };
  db.doctors.push(doctor2);
  slots = available(clinic, { count: 3, doctorId: doctor1.id });
  assert.equal(slots.length, 3, "expected three open slots");
});

test("same doctor and time cannot be booked twice", () => {
  book(clinic, null, slots[0], "t1", staff({ doctorId: doctor1.id }));
  assertRefused(() => book(clinic, null, slots[0], "t2", staff({ doctorId: doctor1.id })));
});

test("two doctors can be booked at the same time", () => {
  const a = book(clinic, null, slots[1], "d1", staff({ doctorId: doctor1.id }));
  const b = book(clinic, null, slots[1], "d2", staff({ doctorId: doctor2.id }));
  assert.notEqual(a.id, b.id);
});

test("repeating a request key returns the same appointment", () => {
  const first = db.appointments.find((a) => a.request_key === "t1")!;
  const count = db.appointments.length;
  const again = book(clinic, null, slots[0], "t1", staff({ doctorId: doctor1.id }));
  assert.equal(again.id, first.id);
  assert.equal(db.appointments.length, count);
});

test("a cancelled appointment frees its slot", () => {
  const first = db.appointments.find((a) => a.request_key === "t1")!;
  first.status = "cancelled";
  const replacement = book(clinic, null, slots[0], "t3", staff({ doctorId: doctor1.id }));
  assert.equal(replacement.starts, slots[0]);
});

test("past times are refused", () => {
  assertRefused(() => book(clinic, null, nowSec() - 3600, "t4", staff({ doctorId: doctor1.id })));
});

test("closed days and leave dates are refused", () => {
  const local = localParts(clinic.timezone, slots[2]);
  const schedule = doctor1.schedule;
  const closedBefore = [...(schedule.closed_days || [])];
  const leaveBefore = [...(schedule.leave_dates || [])];

  schedule.closed_days = [...closedBefore, local.weekday];
  assertRefused(() => book(clinic, null, slots[2], "closed", staff({ doctorId: doctor1.id })));
  schedule.closed_days = closedBefore;

  schedule.leave_dates = [...leaveBefore, local.dateStr];
  assertRefused(() => book(clinic, null, slots[2], "leave", staff({ doctorId: doctor1.id })));
  schedule.leave_dates = leaveBefore;
});

test("a demo booking never blocks a live slot", () => {
  book(clinic, null, slots[2], "demo-1", staff({ source: "demo", doctorId: doctor1.id }));
  const live = book(clinic, null, slots[2], "live-1", staff({ doctorId: doctor1.id }));
  assert.equal(live.source, "staff");
});
