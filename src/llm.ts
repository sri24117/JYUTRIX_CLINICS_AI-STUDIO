import { Clinic, FaqItem, ensureCatalog, nowSec } from "./store.js";
import { localParts } from "./booking.js";

export const OPENAI_MODEL = (process.env.OPENAI_MODEL || "gpt-4.1-mini").trim();

function openAiApiKey(): string {
  return (process.env.OPENAI_API_KEY || "").trim();
}

export function isLlmConfigured(): boolean {
  return Boolean(openAiApiKey());
}

function openAiBaseUrl(): string {
  return (process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
}

export type LlmIntent =
  | "book"
  | "token"
  | "reschedule"
  | "cancel"
  | "fees"
  | "hours"
  | "address"
  | "services"
  | "faq"
  | "greeting"
  | "medical_or_staff";

export interface LlmClassification {
  intent: LlmIntent;
  faq_index: number | null;
  date: string | null;
  confidence: number;
}

const VALID_INTENTS = new Set<LlmIntent>([
  "book",
  "token",
  "reschedule",
  "cancel",
  "fees",
  "hours",
  "address",
  "services",
  "faq",
  "greeting",
  "medical_or_staff",
]);

function normalizeTokens(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2)
    .map((w) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w));
  return new Set(words);
}

/**
 * Lightweight local knowledge retrieval (RAG-lite): ranks approved FAQs by token overlap
 * across both question and answer so even large FAQ sets stay within a tiny prompt budget.
 */
export function retrieveRelevantFaqs(
  clinic: Clinic,
  query: string,
  topK = 12,
): Array<{ index: number; question: string; answer: string; score: number }> {
  const faqs = clinic.faqs || [];
  if (faqs.length <= topK) {
    return faqs.map((f, index) => ({ index, question: f.question, answer: f.answer, score: 1 }));
  }
  const qTokens = normalizeTokens(query);
  return faqs
    .map((f, index) => {
      const fTokens = normalizeTokens(`${f.question} ${f.answer}`);
      let overlap = 0;
      for (const t of qTokens) {
        if (fTokens.has(t)) overlap += 1;
      }
      const score = qTokens.size ? overlap / Math.sqrt(Math.max(1, fTokens.size)) : 0;
      return { index, question: f.question, answer: f.answer, score };
    })
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, topK);
}

async function callOpenAiJson(
  systemPrompt: string,
  userPrompt: string,
  maxTokens = 220,
  timeoutMs = 4500,
): Promise<Record<string, any> | null> {
  if (!isLlmConfigured()) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${openAiBaseUrl()}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${openAiApiKey()}`,
      },
      body: JSON.stringify({
        model: OPENAI_MODEL,
        temperature: 0,
        max_tokens: maxTokens,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const payload: any = await res.json();
    const content = payload?.choices?.[0]?.message?.content;
    if (typeof content !== "string" || !content.trim()) return null;
    return JSON.parse(content) as Record<string, any>;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Bounded multilingual intent & approved-FAQ classifier.
 * Never generates free-form patient replies; returns only an approved intent or FAQ index.
 */
export async function classifyClinicIntent(
  clinic: Clinic,
  text: string,
): Promise<LlmClassification | null> {
  const cleaned = String(text || "").trim().slice(0, 600);
  if (!cleaned || !isLlmConfigured()) return null;

  const { doctors, services } = ensureCatalog(clinic);
  const today = localParts(clinic.timezone || "Asia/Kolkata", nowSec()).dateStr;
  const faqs = retrieveRelevantFaqs(clinic, cleaned, 12);

  const faqList = faqs.length
    ? faqs.map((f) => `[${f.index}] Q: ${f.question} | A: ${f.answer}`).join("\n")
    : "(no FAQs configured)";
  const svcList = services
    .filter((s) => s.active)
    .slice(0, 15)
    .map((s) => `${s.name} (Rs ${s.fee})`)
    .join(", ");
  const docList = doctors
    .filter((d) => d.active)
    .slice(0, 8)
    .map((d) => d.name)
    .join(", ");

  const systemPrompt = [
    "You are an intent classifier for a clinic reception desk in India (English, Telugu, Tenglish, Hindi, Hinglish).",
    "Classify the patient message into ONE intent and output ONLY valid JSON matching:",
    '{"intent": string, "faq_index": number|null, "date": "YYYY-MM-DD"|null, "confidence": number}',
    "Allowed intents:",
    '- "book": wants to book an appointment or check available slots (extract YYYY-MM-DD date relative to today if mentioned).',
    '- "token": wants a walk-in queue token or waiting number.',
    '- "reschedule": wants to move/change an existing booking.',
    '- "cancel": wants to cancel an existing booking.',
    '- "fees": asks consultation or service fee/cost.',
    '- "hours": asks clinic open/close timings, days open, or lunch breaks.',
    '- "address": asks clinic location, landmarks, or directions.',
    '- "services": asks what treatments/services are offered.',
    '- "faq": directly answered by one of the numbered Approved FAQs below (must set faq_index to that exact number).',
    '- "greeting": simple greeting like namaste, hi, good morning.',
    '- "medical_or_staff": symptoms, prescriptions, diagnosis, emergency, billing disputes, or anything not covered above.',
    "Never invent FAQ indices. If unsure, choose medical_or_staff with low confidence.",
  ].join("\n");

  const userPrompt = [
    `Today (${clinic.timezone}): ${today}`,
    `Clinic: ${clinic.name}`,
    `Doctors: ${docList || clinic.doctor}`,
    `Services: ${svcList || "Consultation"}`,
    `Approved FAQs:\n${faqList}`,
    `Patient message: ${cleaned}`,
  ].join("\n\n");

  const parsed = await callOpenAiJson(systemPrompt, userPrompt, 140, 4500);
  if (!parsed) return null;

  const intent = String(parsed.intent || "").trim() as LlmIntent;
  if (!VALID_INTENTS.has(intent)) return null;
  const confidence = Number(parsed.confidence);
  if (!Number.isFinite(confidence) || confidence < 0.65) return null;

  let faqIndex: number | null = null;
  if (intent === "faq") {
    const idx = Number(parsed.faq_index);
    if (!Number.isInteger(idx) || !faqs.some((f) => f.index === idx) || !clinic.faqs?.[idx]) {
      return null;
    }
    faqIndex = idx;
  }

  let date: string | null = null;
  if (typeof parsed.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(parsed.date.trim())) {
    date = parsed.date.trim();
  }

  return { intent, faq_index: faqIndex, date, confidence };
}

/** Deterministic fallback parser for Q&A notes when OpenAI is disabled or unavailable. */
export function parseFaqNotesDeterministic(rawText: string): FaqItem[] {
  const text = String(rawText || "").trim().slice(0, 8000);
  if (!text) return [];
  const items: FaqItem[] = [];
  const lines = text.split(/\n+/).map((l) => l.trim()).filter(Boolean);
  let pendingQ: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/^[-*•\d.)\s]+/, "").trim();
    const qMatch = line.match(/^Q(?:uestion)?\s*[:\-]\s*(.+)$/i);
    if (qMatch) {
      pendingQ = qMatch[1].trim().slice(0, 300);
      continue;
    }
    const aMatch = line.match(/^A(?:nswer)?\s*[:\-]\s*(.+)$/i);
    if (aMatch && pendingQ) {
      const a = aMatch[1].trim().slice(0, 1200);
      if (pendingQ.length >= 4 && a.length >= 2) items.push({ question: pendingQ, answer: a });
      pendingQ = null;
      continue;
    }
    pendingQ = null;

    const inlineSplit = line.match(/^([^?]{4,280}\?)\s+(.{3,1000})$/);
    if (inlineSplit) {
      items.push({
        question: inlineSplit[1].trim().slice(0, 300),
        answer: inlineSplit[2].trim().slice(0, 1200),
      });
      continue;
    }
    if (line.endsWith("?") && i + 1 < lines.length && !lines[i + 1].endsWith("?")) {
      items.push({
        question: line.slice(0, 300),
        answer: lines[i + 1].replace(/^[-*•\s]+/, "").trim().slice(0, 1200),
      });
      i += 1;
      continue;
    }
    const colonSplit = line.match(/^([^:]{4,140}):\s+(.{4,1000})$/);
    if (colonSplit) {
      const topic = colonSplit[1].trim();
      const question = topic.endsWith("?") ? topic : `What about ${topic.toLowerCase()}?`;
      items.push({
        question: question.slice(0, 300),
        answer: colonSplit[2].trim().slice(0, 1200),
      });
    }
  }
  return items.slice(0, 25);
}

/**
 * Extracts draft clinic FAQs from pasted notes/brochures for owner approval.
 * Uses OpenAI when configured; falls back to deterministic parser otherwise.
 */
export async function draftFaqsFromKnowledge(
  clinic: Clinic,
  rawText: string,
): Promise<{ drafts: FaqItem[]; source: "llm" | "parser" }> {
  const cleaned = String(rawText || "").trim().slice(0, 8000);
  if (!cleaned) return { drafts: [], source: "parser" };

  if (isLlmConfigured()) {
    const systemPrompt = [
      "Convert the clinic reception notes into clean patient-facing FAQ pairs.",
      'Output ONLY JSON: {"faqs": [{"question": string, "answer": string}]}.',
      "Rules:",
      "- Use ONLY facts explicitly present in the provided notes.",
      "- Do NOT invent fees, timings, phone numbers, or medical advice.",
      "- Keep answers concise (1-2 sentences), polite, and suitable for WhatsApp.",
      "- Generate up to 15 high-value FAQs.",
    ].join("\n");
    const parsed = await callOpenAiJson(
      systemPrompt,
      `Clinic: ${clinic.name}\nNotes:\n${cleaned}`,
      900,
      8000,
    );
    if (parsed && Array.isArray(parsed.faqs)) {
      const drafts = parsed.faqs
        .map((f: any) => ({
          question: String(f?.question || "").trim().slice(0, 300),
          answer: String(f?.answer || "").trim().slice(0, 1200),
        }))
        .filter((f: FaqItem) => f.question.length >= 4 && f.answer.length >= 3)
        .slice(0, 20);
      if (drafts.length > 0) return { drafts, source: "llm" };
    }
  }

  return { drafts: parseFaqNotesDeterministic(cleaned), source: "parser" };
}
