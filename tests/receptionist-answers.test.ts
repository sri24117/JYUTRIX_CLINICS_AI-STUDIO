/* How the bot picks an FAQ and words a fee answer. Run with: npm test */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { approvedFaq, feeReply } from "../src/receptionist.js";
import { db, defaultSchedule, ensureCatalog, type Clinic } from "../src/store.js";

function faqClinic(questions: Array<[string, string]>): Clinic {
  return { faqs: questions.map(([question, answer]) => ({ question, answer })) } as Clinic;
}

describe("FAQ matching", () => {
  const clinic = faqClinic([
    ["Do you have parking", "PARKING"],
    ["Health camps", "CAMPS"],
    ["Which doctors are available", "DOCTORS"],
    ["Second opinion", "OPINION"],
  ]);

  test("an exact question still matches", () => {
    assert.equal(approvedFaq(clinic, "Do you have parking"), "PARKING");
    assert.equal(approvedFaq(clinic, "do you have PARKING"), "PARKING");
  });

  test("everyday words alone do not match an unrelated question", () => {
    // "you" and "have" used to be enough to answer a question about dialysis with the parking answer
    assert.equal(approvedFaq(clinic, "Do you have dialysis facility"), null);
  });

  test("plural and singular count as the same word", () => {
    assert.equal(approvedFaq(clinic, "I want a health camp in our village"), "CAMPS");
    assert.equal(approvedFaq(clinic, "Which doctor is available"), "DOCTORS");
  });

  test("filler words around the topic are ignored", () => {
    assert.equal(approvedFaq(clinic, "Can I get a second opinion before surgery"), "OPINION");
  });

  test("a message made only of filler words matches nothing", () => {
    assert.equal(approvedFaq(clinic, "what do you have"), null);
  });
});

describe("fee answer", () => {
  function clinicWithServices(fees: number[]): Clinic {
    const clinic = {
      id: db.nextId("clinics"),
      name: "Fee Test Clinic",
      doctor: "Dr Test",
      phone: "9000000000",
      address: "1 Test Road",
      timezone: "Asia/Kolkata",
      fee: 500,
      schedule: defaultSchedule(),
      services: ["First"],
      faqs: [],
    } as unknown as Clinic;
    db.clinics.push(clinic);
    const { services } = ensureCatalog(clinic);
    services[0].fee = fees[0];
    fees.slice(1).forEach((fee, i) => {
      db.services.push({ id: db.nextId("services"), clinic_id: clinic.id, name: `Service ${i + 2}`, duration: 15, fee, active: true });
    });
    return clinic;
  }

  test("one price gives the single-fee sentence", () => {
    assert.match(feeReply(clinicWithServices([500])), /^Consultation fee is Rs 500\./);
  });

  test("services with the same price give the single-fee sentence", () => {
    assert.match(feeReply(clinicWithServices([300, 300])), /^Consultation fee is Rs 500\./);
  });

  test("services priced differently are all listed", () => {
    const reply = feeReply(clinicWithServices([100, 400]));
    assert.match(reply, /First: Rs 100/);
    assert.match(reply, /Service 2: Rs 400/);
  });

  test("an inactive service is not listed", () => {
    const clinic = clinicWithServices([100, 400]);
    const second = db.services.find((s) => s.clinic_id === clinic.id && s.name === "Service 2")!;
    second.active = false;
    assert.match(feeReply(clinic), /^Consultation fee is Rs 500\./);
  });
});
