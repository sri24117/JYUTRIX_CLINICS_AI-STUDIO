import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { freePort, login, startServer, TEST_ADMIN_PASSWORD } from "./helpers/server.js";
import { parseFaqNotesDeterministic, retrieveRelevantFaqs } from "../src/llm.js";
import { Clinic, defaultSchedule } from "../src/store.js";

function makeClinic(faqs: { question: string; answer: string }[]): Clinic {
  return {
    id: 99,
    name: "Test Clinic",
    doctor: "Dr. Test",
    phone: "+919848000000",
    address: "Banjara Hills, Hyderabad",
    timezone: "Asia/Kolkata",
    fee: 500,
    schedule: defaultSchedule(),
    services: ["Dental consultation"],
    faqs,
    number_id: null,
    enabled: true,
    template_approved: false,
    reminder_buttons_approved: false,
    plan: "Pilot",
    monthly_fee: 4999,
    monthly_limit: 2000,
    pilot_end: null,
    followup_hours: 4,
    baseline: null,
    onboarding: {},
  };
}

describe("RAG-lite FAQ retrieval & deterministic notes parser", () => {
  test("retrieveRelevantFaqs ranks matching FAQs first when clinic has many FAQs", () => {
    const faqs = Array.from({ length: 18 }, (_, i) => ({
      question: `General policy question ${i}`,
      answer: `Policy details number ${i}`,
    }));
    faqs[15] = {
      question: "Do you offer basement car parking?",
      answer: "Yes, free basement car parking is available behind Pillar 42.",
    };
    const clinic = makeClinic(faqs);
    const top = retrieveRelevantFaqs(clinic, "Where can I park my car?", 5);
    assert.equal(top.length, 5);
    assert.equal(top[0].index, 15);
  });

  test("parseFaqNotesDeterministic extracts Q/A and Topic: Value notes", () => {
    const raw = `
Q: Do you accept insurance reimbursement?
A: Yes, we issue itemized GST bills for reimbursement.

Parking: Basement parking is free for patients.
Do you take UPI? Yes, GPay and PhonePe are accepted at reception.
`;
    const drafts = parseFaqNotesDeterministic(raw);
    assert.equal(drafts.length, 3);
    assert.equal(drafts[0].question, "Do you accept insurance reimbursement?");
    assert.ok(drafts[1].answer.includes("Basement parking"));
    assert.equal(drafts[2].question, "Do you take UPI?");
  });
});

describe("Bounded LLM intent + FAQ fallback (mocked OpenAI)", () => {
  let mockOpenAi: http.Server;
  let srv: Awaited<ReturnType<typeof startServer>>;
  const openAiCalls: Record<string, any>[] = [];

  before(async () => {
    mockOpenAi = http.createServer((req, res) => {
      let data = "";
      req.on("data", (c) => (data += c));
      req.on("end", () => {
        const body = JSON.parse(data || "{}");
        openAiCalls.push(body);
        const userMsg = String(body?.messages?.[1]?.content || "");
        let replyJson: Record<string, any> = {
          intent: "medical_or_staff",
          faq_index: null,
          date: null,
          confidence: 0.4,
        };

        if (userMsg.includes("Notes:")) {
          replyJson = {
            faqs: [
              {
                question: "Is wheelchair access available?",
                answer: "Yes, ground-floor ramp and elevator access are available.",
              },
            ],
          };
        } else if (/car parking|gaadi pettukovadaniki/i.test(userMsg)) {
          replyJson = { intent: "faq", faq_index: 1, date: null, confidence: 0.94 };
        } else if (/repu evening|dr rao daggara/i.test(userMsg)) {
          replyJson = { intent: "book", faq_index: null, date: null, confidence: 0.91 };
        } else if (/chest/i.test(userMsg)) {
          replyJson = { intent: "medical_or_staff", faq_index: null, date: null, confidence: 0.95 };
        }

        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify(replyJson) } }],
          }),
        );
      });
    });

    const aiPort = await freePort();
    await new Promise<void>((resolve) => mockOpenAi.listen(aiPort, "127.0.0.1", () => resolve()));

    srv = await startServer({
      OPENAI_API_KEY: "sk-mock-test-key",
      OPENAI_BASE_URL: `http://127.0.0.1:${aiPort}/v1`,
      OPENAI_MODEL: "gpt-4.1-mini",
    });

    const admin = await login(srv.base, "admin", TEST_ADMIN_PASSWORD);
    const clinics = await admin.ok("GET", "/api/clinics");
    const c = clinics[0];
    await admin.ok("PUT", `/api/clinics/${c.id}`, {
      ...c,
      faqs: [
        ...c.faqs,
        {
          question: "Do you have parking space?",
          answer: "Free basement parking is available behind Pillar 42.",
        },
      ],
    });
  });

  after(async () => {
    await srv?.stop();
    await new Promise<void>((resolve) => mockOpenAi?.close(() => resolve()));
  });

  test("routes Tenglish booking phrasing into deterministic slots without hallucinating", async () => {
    const admin = await login(srv.base, "admin", TEST_ADMIN_PASSWORD);
    const res = await admin.ok("POST", "/api/demo/message", {
      clinic_id: 1,
      contact: "919999000111",
      name: "Ravi",
      text: "Repu evening Dr Rao daggara kalavacha?",
    });
    assert.ok(
      String(res.reply).includes("Available with") && String(res.reply).includes("to choose"),
      `Unexpected reply: ${res.reply}`,
    );
    assert.equal(res.mode, "bot");
  });

  test("matches natural Tenglish/English FAQ question to exact approved answer verbatim", async () => {
    const admin = await login(srv.base, "admin", TEST_ADMIN_PASSWORD);
    const res = await admin.ok("POST", "/api/demo/message", {
      clinic_id: 1,
      contact: "919999000112",
      name: "Sita",
      text: "Gaadi pettukovadaniki car parking space unda?",
    });
    assert.equal(res.reply, "Free basement parking is available behind Pillar 42.");
    assert.equal(res.mode, "bot");
  });

  test("widget ask endpoint also uses bounded FAQ matcher when keywords miss", async () => {
    const res = await fetch(`${srv.base}/api/public/widget/1/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: "Gaadi pettukovadaniki car parking space unda?" }),
    });
    assert.equal(res.status, 200);
    const body: any = await res.json();
    assert.equal(body.matched, "faq");
    assert.equal(body.reply, "Free basement parking is available behind Pillar 42.");
  });

  test("routes low-confidence or unknown medical phrasing safely to staff takeover", async () => {
    const admin = await login(srv.base, "admin", TEST_ADMIN_PASSWORD);
    const res = await admin.ok("POST", "/api/demo/message", {
      clinic_id: 1,
      contact: "919999000113",
      name: "Arjun",
      text: "Unmatched random query that AI rates low confidence",
    });
    assert.equal(res.mode, "human");
    assert.ok(String(res.reply).includes("reception queue"));
  });

  test("knowledge/draft extracts draft FAQs using LLM and forbids receptionist", async () => {
    const admin = await login(srv.base, "admin", TEST_ADMIN_PASSWORD);
    const drafted = await admin.ok("POST", "/api/clinics/1/knowledge/draft", {
      text: "We are on the ground floor with wheelchair ramp and elevator access for seniors.",
    });
    assert.equal(drafted.source, "llm");
    assert.equal(drafted.drafts[0].question, "Is wheelchair access available?");

    await admin.ok("POST", "/api/users", {
      username: "recep_kb_test",
      password: "recep-kb-test-pass-1234",
      role: "receptionist",
      clinic_id: 1,
    });
    const recep = await login(srv.base, "recep_kb_test", "recep-kb-test-pass-1234");
    const forbidden = await recep.status("POST", "/api/clinics/1/knowledge/draft", {
      text: "Some clinic notes to parse here",
    });
    assert.equal(forbidden.status, 403);
  });
});
