import crypto from "node:crypto";
import { APP_MODE, KAPSO_API_KEY, KAPSO_WEBHOOK_SECRET, nowSec } from "./store.js";

export const KAPSO_API_VERSION = process.env.KAPSO_API_VERSION || "v24.0";
export const KAPSO_BASE_URL = (process.env.KAPSO_BASE_URL || "https://api.kapso.ai").replace(/\/$/, "");
export const REMINDER_TEMPLATE = process.env.REMINDER_TEMPLATE || "jyutrix_appointment_reminder";
export const REMINDER_BUTTON_TEMPLATE =
  process.env.REMINDER_BUTTON_TEMPLATE || "jyutrix_appointment_reminder_buttons";
export const MISSED_CALL_TEMPLATE =
  process.env.MISSED_CALL_TEMPLATE || "jyutrix_missed_call_followup";
export const REVIEW_TEMPLATE =
  process.env.REVIEW_TEMPLATE || "jyutrix_visit_review";
export const TEMPLATE_LANGUAGE = process.env.TEMPLATE_LANGUAGE || "en_US";

const sandboxNumberId = (process.env.KAPSO_SANDBOX_PHONE_NUMBER_ID || "").trim();
const sandboxTester = (process.env.KAPSO_SANDBOX_TEST_PHONE || "").trim().replace(/^\+/, "");
export const kapsoSandbox = sandboxNumberId || sandboxTester
  ? { numberId: sandboxNumberId, tester: sandboxTester }
  : null;

export interface NormalizedRecord {
  type: "inbound" | "status";
  number_id: string;
  provider_id: string;
  contact: string;
  name: string;
  text: string;
  received_at: number;
  button_payload: string | null;
  is_media: boolean;
  status: string;
}

export function verifyKapsoSignature(rawBody: Buffer, signatureHeader: string): boolean {
  if (!KAPSO_WEBHOOK_SECRET || !signatureHeader) return false;
  const cleaned = signatureHeader.trim().replace(/^sha256=/i, "");
  const expected = crypto
    .createHmac("sha256", KAPSO_WEBHOOK_SECRET)
    .update(rawBody)
    .digest("hex");
  const a = Buffer.from(cleaned.toLowerCase(), "utf8");
  const b = Buffer.from(expected.toLowerCase(), "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export interface ReminderActionPayload {
  clinic_id: number;
  appointment_id: number;
  starts: number;
  action: "confirm" | "reschedule" | "cancel";
}

function reminderHmacSecret(): string {
  if (APP_MODE === "production" && !KAPSO_WEBHOOK_SECRET) {
    throw new Error("KAPSO_WEBHOOK_SECRET is required in production");
  }
  return KAPSO_WEBHOOK_SECRET || "dev-reminder-key";
}

export function signReminderActionToken(payload: ReminderActionPayload): string {
  const data = `${payload.clinic_id}:${payload.appointment_id}:${payload.starts}:${payload.action}`;
  const sig = crypto
    .createHmac("sha256", reminderHmacSecret())
    .update(`reminder:${data}`)
    .digest("hex")
    .slice(0, 24);
  return `jyutrix:${data}:${sig}`;
}

export function verifyReminderActionToken(token: string): ReminderActionPayload | null {
  if (!token || !token.startsWith("jyutrix:")) return null;
  if (APP_MODE === "production" && !KAPSO_WEBHOOK_SECRET) return null;
  const parts = token.split(":");
  if (parts.length !== 6) return null;
  const clinic_id = Number(parts[1]);
  const appointment_id = Number(parts[2]);
  const starts = Number(parts[3]);
  const action = parts[4];
  const sig = parts[5];
  if (
    !Number.isInteger(clinic_id) ||
    !Number.isInteger(appointment_id) ||
    !Number.isInteger(starts) ||
    !["confirm", "reschedule", "cancel"].includes(action)
  ) {
    return null;
  }
  const expected = crypto
    .createHmac("sha256", reminderHmacSecret())
    .update(`reminder:${clinic_id}:${appointment_id}:${starts}:${action}`)
    .digest("hex")
    .slice(0, 24);
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return {
    clinic_id,
    appointment_id,
    starts,
    action: action as ReminderActionPayload["action"],
  };
}

export function normalizeMetaPayload(body: Record<string, any>): NormalizedRecord[] {
  const records: NormalizedRecord[] = [];
  const entries = Array.isArray(body?.entry) ? body.entry : [];

  for (const entry of entries) {
    const changes = Array.isArray(entry?.changes) ? entry.changes : [];
    for (const change of changes) {
      const value = change?.value || {};
      const numberId = String(value?.metadata?.phone_number_id || "").trim();

      const contactsMap = new Map<string, string>();
      if (Array.isArray(value.contacts)) {
        for (const c of value.contacts) {
          const waId = String(c?.wa_id || c?.user_id || "").trim();
          const profileName = String(c?.profile?.name || "").trim();
          if (waId && profileName) contactsMap.set(waId, profileName);
        }
      }

      if (Array.isArray(value.messages)) {
        for (const msg of value.messages) {
          const providerId = String(msg?.id || "").trim();
          const contact = String(msg?.from || msg?.from_user_id || "").trim().replace(/^\+/, "");
          const name = contactsMap.get(contact) || contactsMap.get(`+${contact}`) || contact || "Patient";
          const ts = Number(msg?.timestamp) || nowSec();
          const msgType = String(msg?.type || "text");
          let text = "";
          let buttonPayload: string | null = null;
          let isMedia = false;

          if (msgType === "text") {
            text = String(msg?.text?.body || "").trim().slice(0, 4000);
          } else if (msgType === "button") {
            text = String(msg?.button?.text || msg?.button?.payload || "").trim().slice(0, 4000);
            buttonPayload = msg?.button?.payload ? String(msg.button.payload) : null;
          } else if (msgType === "interactive") {
            const reply = msg?.interactive?.button_reply || msg?.interactive?.list_reply;
            text = String(reply?.title || reply?.id || "").trim();
            buttonPayload = reply?.id ? String(reply.id) : null;
          } else {
            isMedia = true;
            text = `[Patient sent ${msgType} message — requires staff review]`;
          }

          records.push({
            type: "inbound",
            number_id: numberId,
            provider_id: providerId,
            contact,
            name,
            text,
            received_at: ts,
            button_payload: buttonPayload,
            is_media: isMedia,
            status: "received",
          });
        }
      }

      if (Array.isArray(value.statuses)) {
        for (const st of value.statuses) {
          records.push({
            type: "status",
            number_id: numberId,
            provider_id: String(st?.id || "").trim(),
            contact: String(st?.recipient_id || "").trim(),
            name: "",
            text: "",
            received_at: Number(st?.timestamp) || nowSec(),
            button_payload: null,
            is_media: false,
            status: String(st?.status || "").toLowerCase(),
          });
        }
      }
    }
  }
  return records;
}

/**
 * Which shape a signed webhook body has: Meta's raw Cloud API payload (kind=meta, the
 * recommended production setup), or Kapso's own event payload (the only kind Kapso
 * sandbox numbers can send). Anything else is rejected by the route.
 */
export function webhookPayloadKind(body: unknown): "meta" | "kapso" | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, any>;
  if (Array.isArray(b.entry)) return "meta";
  const isObject = (v: unknown) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
  if (isObject(b.message) || isObject(b.conversation) || Array.isArray(b.data) || b.batch === true) {
    return "kapso";
  }
  return null;
}

/**
 * Normalises a Kapso-format (v2) event into the same records the Meta parser produces, so the
 * rest of the pipeline is identical. The event name arrives in the X-Webhook-Event header.
 * Only incoming messages and delivery status events are used; conversation and other events
 * return no records (the route still acknowledges them with 200).
 */
export function normalizeKapsoPayload(body: Record<string, any>, eventName = ""): NormalizedRecord[] {
  const records: NormalizedRecord[] = [];
  const items: Record<string, any>[] = Array.isArray(body?.data) ? body.data : [body];

  for (const item of items) {
    const msg = item?.message;
    if (!msg || typeof msg !== "object") continue;

    const direction = String(msg?.kapso?.direction || "").toLowerCase();
    let event = String(eventName || "").trim().toLowerCase();
    if (!event) {
      event =
        direction === "outbound"
          ? `whatsapp.message.${String(msg?.kapso?.status || "sent").toLowerCase()}`
          : "whatsapp.message.received";
    }
    if (direction === "inbound" && /^whatsapp\.message\.(sent|delivered|read|failed)$/.test(event)) {
      continue;
    }

    const numberId = String(item?.phone_number_id || item?.conversation?.phone_number_id || "").trim();
    const providerId = String(msg?.id || "").trim();
    const ts = Number(msg?.timestamp) || nowSec();

    if (event === "whatsapp.message.received") {
      if (direction === "outbound") continue;
      const contact = String(msg?.from || msg?.from_user_id || "").trim().replace(/^\+/, "");
      const name = String(item?.conversation?.contact_name || "").trim() || contact || "Patient";
      const msgType = String(msg?.type || "text");
      let text = "";
      let buttonPayload: string | null = null;
      let isMedia = false;

      if (msgType === "text") {
        text = String(msg?.text?.body ?? msg?.kapso?.content ?? "").trim().slice(0, 4000);
      } else if (msgType === "button") {
        text = String(msg?.button?.text || msg?.button?.payload || "").trim().slice(0, 4000);
        buttonPayload = msg?.button?.payload ? String(msg.button.payload) : null;
      } else if (msgType === "interactive") {
        const reply = msg?.interactive?.button_reply || msg?.interactive?.list_reply;
        text = String(reply?.title || reply?.id || "").trim();
        buttonPayload = reply?.id ? String(reply.id) : null;
      } else {
        isMedia = true;
        text = `[Patient sent ${msgType} message — requires staff review]`;
      }

      records.push({
        type: "inbound",
        number_id: numberId,
        provider_id: providerId,
        contact,
        name,
        text,
        received_at: ts,
        button_payload: buttonPayload,
        is_media: isMedia,
        status: "received",
      });
    } else if (/^whatsapp\.message\.(sent|delivered|read|failed)$/.test(event)) {
      records.push({
        type: "status",
        number_id: numberId,
        provider_id: providerId,
        contact: String(msg?.to || "").trim().replace(/^\+/, ""),
        name: "",
        text: "",
        received_at: ts,
        button_payload: null,
        is_media: false,
        status: event.split(".").pop() as string,
      });
    }
  }
  return records;
}

export interface SendResult {
  outcome: "accepted" | "retry" | "failed" | "uncertain";
  providerId?: string;
  error?: string;
}

async function postKapsoMessage(numberId: string, payload: Record<string, any>): Promise<SendResult> {
  if (kapsoSandbox && (numberId !== kapsoSandbox.numberId || payload.to !== kapsoSandbox.tester || payload.type !== "text")) {
    return { outcome: "failed", error: "Sandbox sends are limited to text for the configured tester" };
  }
  if (!KAPSO_API_KEY) {
    return { outcome: "failed", error: "KAPSO_API_KEY is not configured on the server" };
  }
  if (!numberId) {
    return { outcome: "failed", error: "Clinic WhatsApp phone number ID is not configured" };
  }
  const url = `${KAPSO_BASE_URL}/meta/whatsapp/${KAPSO_API_VERSION}/${encodeURIComponent(numberId)}/messages`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": KAPSO_API_KEY,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (res.ok) {
      const data: any = await res.json();
      const providerId = String(data?.messages?.[0]?.id || data?.id || "");
      return providerId
        ? { outcome: "accepted", providerId }
        : { outcome: "uncertain", error: "Kapso acknowledged the request without a message ID. Check Kapso before sending again." };
    }
    await res.body?.cancel().catch(() => {});
    if (res.status === 429) {
      return { outcome: "retry", error: "Kapso rate limit reached (HTTP 429)" };
    }
    if (res.status >= 500) {
      return { outcome: "uncertain", error: `Kapso HTTP ${res.status}. Check Kapso before sending again.` };
    }
    if (res.status === 401 || res.status === 403) {
      return { outcome: "failed", error: `Kapso rejected the API key or its access (HTTP ${res.status})` };
    }
    return { outcome: "failed", error: `Kapso declined the message (HTTP ${res.status}). Check Kapso for details.` };
  } catch (err: any) {
    return {
      outcome: "uncertain",
      error: `Uncertain delivery (${err?.name === "AbortError" ? "request timed out" : "provider response unavailable"}). Check Kapso before sending again.`,
    };
  } finally {
    clearTimeout(timeout);
  }
}

export async function sendTextMessage(
  numberId: string,
  recipient: string,
  text: string,
): Promise<SendResult> {
  return postKapsoMessage(numberId, {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: recipient,
    type: "text",
    text: { preview_url: false, body: text },
  });
}

export async function sendTemplateMessage(
  numberId: string,
  recipient: string,
  templateName: string,
  params: string[],
  extraComponents: any[] = [],
): Promise<SendResult> {
  const components: any[] = [
    {
      type: "body",
      parameters: params.map((value) => ({ type: "text", text: value })),
    },
    ...extraComponents,
  ];
  return postKapsoMessage(numberId, {
    messaging_product: "whatsapp",
    to: recipient,
    type: "template",
    template: {
      name: templateName,
      language: { code: TEMPLATE_LANGUAGE },
      components,
    },
  });
}

export async function sendReminderTemplate(
  numberId: string,
  recipient: string,
  params: [string, string, string, string],
  options: {
    useButtons?: boolean;
    buttonPayloads?: [string, string, string];
  } = {},
): Promise<SendResult> {
  const templateName = options.useButtons ? REMINDER_BUTTON_TEMPLATE : REMINDER_TEMPLATE;
  const extraComponents: any[] = [];
  if (options.useButtons && options.buttonPayloads) {
    options.buttonPayloads.forEach((payload, index) => {
      extraComponents.push({
        type: "button",
        sub_type: "quick_reply",
        index: String(index),
        parameters: [{ type: "payload", payload }],
      });
    });
  }
  return sendTemplateMessage(numberId, recipient, templateName, params, extraComponents);
}

export async function sendMissedCallTemplate(
  numberId: string,
  recipient: string,
  params: [string, string, string],
): Promise<SendResult> {
  return sendTemplateMessage(numberId, recipient, MISSED_CALL_TEMPLATE, params);
}

export async function sendReviewTemplate(
  numberId: string,
  recipient: string,
  params: [string, string, string],
): Promise<SendResult> {
  return sendTemplateMessage(numberId, recipient, REVIEW_TEMPLATE, params);
}

export async function registerKapsoWebhook(
  numberId: string,
  webhookUrl: string,
  kind: "meta" | "kapso" = "meta",
): Promise<{ ok: boolean; status: number; webhookId: string | null }> {
  if (!KAPSO_API_KEY || !KAPSO_WEBHOOK_SECRET) {
    throw new Error("KAPSO_API_KEY and KAPSO_WEBHOOK_SECRET must be set");
  }
  const url = `${KAPSO_BASE_URL}/platform/v1/whatsapp/phone_numbers/${encodeURIComponent(numberId)}/webhooks`;
  // kind=kapso is what Kapso sandbox numbers support; it needs an explicit event list.
  const events =
    kind === "kapso"
      ? [
          "whatsapp.message.received",
          "whatsapp.message.sent",
          "whatsapp.message.delivered",
          "whatsapp.message.read",
          "whatsapp.message.failed",
        ]
      : ["whatsapp.message.received", "whatsapp.message.status"];
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-API-Key": KAPSO_API_KEY,
    },
    body: JSON.stringify({
      whatsapp_webhook: {
        url: webhookUrl,
        secret_key: KAPSO_WEBHOOK_SECRET,
        kind,
        events,
      },
    }),
  });
  const response: any = await res.json().catch(() => ({}));
  const webhookId = typeof response?.data?.id === "string" ? response.data.id : null;
  return { ok: res.ok, status: res.status, webhookId };
}
