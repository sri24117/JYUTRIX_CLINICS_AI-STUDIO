import { Clinic, Job, Thread, db, nowSec } from "./store.js";
import { readable } from "./booking.js";
import { inboundAsync, offerWaitlistForSlot, queueReply } from "./receptionist.js";
import {
  sendMissedCallTemplate,
  sendReminderTemplate,
  sendReviewTemplate,
  sendTemplateMessage,
  sendTextMessage,
  signReminderActionToken,
} from "./kapso.js";
import { persistState } from "./persistence.js";

const MAX_ATTEMPTS = 3;
const RETRY_DELAYS = [15, 60, 180];
const SERVICE_WINDOW_SECONDS = 24 * 3600;

let running = false;
let workerTimer: NodeJS.Timeout | null = null;
let savePending = false;

function isAutomaticSend(job: Job): boolean {
  return (
    job.kind === "reminder" ||
    job.kind === "missed_call" ||
    job.kind === "review" ||
    job.kind === "recall" ||
    (job.kind === "outbound" && job.payload.actor !== "staff" && !job.payload.allow_opted_out)
  );
}

function cancelSend(job: Job, reason: string): void {
  job.status = "cancelled";
  job.error = reason;
  const message = db.messages.find((m) => m.id === job.message_id);
  if (message) message.status = "cancelled";
}

export function cancelPausedSends(clinicId: number): void {
  for (const job of db.jobs) {
    if (job.clinic_id === clinicId && ["pending", "retry"].includes(job.status) && isAutomaticSend(job)) {
      cancelSend(job, "Clinic automation paused");
    }
  }
}

export function recoverInterruptedJobs(): void {
  for (const job of db.jobs) {
    if (job.status !== "dispatching") continue;
    if (job.kind === "inbound") {
      job.status = "retry";
      continue;
    }
    const thread = db.threads.find((t) => t.id === job.thread_id);
    applySendResult(job, thread, { outcome: "uncertain", error: "Worker restarted during dispatch. Check Kapso before sending again." });
  }
}

/** Commit the intent before contacting Kapso. A crash after this save requires reconciliation. */
async function dispatch(
  job: Job,
  clinic: Clinic,
  thread: Thread,
  send: () => ReturnType<typeof sendTextMessage>,
  stillEligible: () => boolean,
): Promise<void> {
  const previousStatus = job.status;
  job.status = "dispatching";
  job.attempts += 1;
  try {
    await persistState();
  } catch (error) {
    if (job.status === "dispatching") {
      job.status = previousStatus;
      job.attempts -= 1;
    }
    throw error;
  }

  // Staff actions may run while the database save is in progress.
  if (job.status !== "dispatching" || !db.jobs.includes(job)) return;
  if ((thread.opted_out && !job.payload.allow_opted_out) ||
      (isAutomaticSend(job) && (!clinic.enabled || Boolean(clinic.pilot_end && clinic.pilot_end <= nowSec()))) ||
      !stillEligible()) {
    cancelSend(job, "Send conditions changed before dispatch");
    return;
  }

  const result = await send().catch(() => ({
    outcome: "uncertain" as const,
    error: "Unexpected send failure. Check Kapso before sending again.",
  }));
  if (db.jobs.includes(job)) applySendResult(job, thread, result);
}

function expireWaitlistOffers(): boolean {
  let changed = false;
  const now = nowSec();
  for (const entry of db.waitlist) {
    if (entry.status !== "offered" || !entry.expires || entry.expires > now) continue;
    const clinic = db.clinics.find((c) => c.id === entry.clinic_id);
    if (!clinic) continue;
    const thread = db.threads.find((t) => t.id === entry.thread_id);
    if (thread && thread.mode === "bot" && thread.state?.waitlist_id === entry.id) {
      thread.state = {};
      queueReply(
        clinic,
        thread,
        "The cancellation slot offer has expired. Reply WAITLIST if you would like to join again.",
        `waitlist-expired:${entry.id}`,
        "bot",
      );
    }
    const { offered_starts, offered_doctor_id, offered_service_id } = entry;
    entry.status = "expired";
    entry.expires = null;
    db.audit("system", "waitlist.offer_expired", entry.id, clinic.id);
    if (offered_starts) {
      offerWaitlistForSlot(clinic, offered_starts, offered_doctor_id, offered_service_id);
    }
    changed = true;
  }
  return changed;
}

function monthlyMessageUsage(clinicId: number): number {
  const now = new Date();
  const monthStart = Math.floor(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0) / 1000);
  return db.jobs.filter(
    (j) =>
      j.clinic_id === clinicId &&
      ["outbound", "reminder", "missed_call", "review", "recall"].includes(j.kind) &&
      ["accepted", "sent", "delivered", "read", "uncertain"].includes(j.status) &&
      j.created >= monthStart,
  ).length;
}

async function processJob(job: Job): Promise<void> {
  const now = nowSec();
  const clinic = db.clinics.find((c) => c.id === job.clinic_id);
  if (!clinic) {
    job.status = "cancelled";
    job.error = "Clinic not found";
    return;
  }

  if (job.kind === "inbound") {
    const p = job.payload || {};
    job.status = "dispatching";
    job.attempts += 1;
    await inboundAsync(clinic, String(p.contact || ""), String(p.name || "Patient"), String(p.text || ""), job.key, {
      channel: "whatsapp",
      providerId: p.provider_id || null,
      receivedAt: Number(p.received_at) || now,
      buttonPayload: p.button_payload || null,
      isMedia: Boolean(p.is_media),
    });
    job.status = "completed";
    job.error = "";
    return;
  }

  const thread = job.thread_id ? db.threads.find((t) => t.id === job.thread_id) : null;
  if (!thread || thread.channel !== "whatsapp") {
    job.status = "cancelled";
    job.error = "WhatsApp thread not found";
    return;
  }
  if (thread.opted_out && !job.payload?.allow_opted_out) {
    cancelSend(job, "Patient opted out");
    return;
  }
  if (isAutomaticSend(job) && (!clinic.enabled || Boolean(clinic.pilot_end && clinic.pilot_end <= now))) {
    cancelSend(job, "Clinic automation paused or plan expired");
    return;
  }

  // Monthly allowance guard
  if (monthlyMessageUsage(clinic.id) >= clinic.monthly_limit) {
    job.status = "failed";
    job.error = "Monthly outgoing message allowance reached";
    thread.attention = job.error;
    if (job.message_id) {
      const m = db.messages.find((x) => x.id === job.message_id);
      if (m) m.status = "failed";
    }
    return;
  }

  if (job.kind === "outbound") {
    const p = job.payload || {};
    const botCanReply = () =>
      p.actor !== "bot" || (thread.mode !== "human" && Number(p.generation || 0) === thread.generation);
    if (!botCanReply()) {
      cancelSend(job, "Staff took over the conversation");
      return;
    }
    if (thread.last_inbound < now - SERVICE_WINDOW_SECONDS) {
      job.status = "failed";
      job.error = "24-hour WhatsApp reply window closed; contact patient using approved process";
      thread.attention = job.error;
      if (job.message_id) {
        const m = db.messages.find((x) => x.id === job.message_id);
        if (m) m.status = "failed";
      }
      return;
    }

    await dispatch(job, clinic, thread,
      () => sendTextMessage(clinic.number_id || "", thread.contact, String(p.text || "")),
      () => botCanReply() && thread.last_inbound >= nowSec() - SERVICE_WINDOW_SECONDS,
    );
    return;
  }

  if (job.kind === "reminder") {
    const appt = job.appointment_id ? db.appointments.find((a) => a.id === job.appointment_id) : null;
    if (
      !appt ||
      appt.status !== "confirmed" ||
      !appt.consent ||
      !thread.consent ||
      appt.starts <= now ||
      (job.payload?.starts && appt.starts !== job.payload.starts)
    ) {
      job.status = "cancelled";
      return;
    }
    if (!clinic.template_approved) {
      job.status = "failed";
      job.error = "Reminder template not marked approved in Clinic settings";
      return;
    }

    const starts = appt.starts;
    const useButtons = Boolean(clinic.reminder_buttons_approved);
    const buttonPayloads: [string, string, string] | undefined = useButtons
      ? [
          signReminderActionToken({ clinic_id: clinic.id, appointment_id: appt.id, starts: appt.starts, action: "confirm" }),
          signReminderActionToken({ clinic_id: clinic.id, appointment_id: appt.id, starts: appt.starts, action: "reschedule" }),
          signReminderActionToken({ clinic_id: clinic.id, appointment_id: appt.id, starts: appt.starts, action: "cancel" }),
        ]
      : undefined;

    await dispatch(job, clinic, thread,
      () => sendReminderTemplate(
        clinic.number_id || "",
        thread.contact,
        [appt.name, clinic.name, readable(clinic, starts), `#${appt.id}`],
        { useButtons, buttonPayloads },
      ),
      () => appt.status === "confirmed" && appt.consent && thread.consent && appt.starts === starts &&
        starts > nowSec() && clinic.template_approved && Boolean(clinic.reminder_buttons_approved) === useButtons,
    );
    return;
  }

  if (job.kind === "missed_call") {
    const windowOpen = thread.last_inbound >= now - SERVICE_WINDOW_SECONDS;
    if (windowOpen) {
      await dispatch(
        job,
        clinic,
        thread,
        () => sendTextMessage(clinic.number_id || "", thread.contact, String(job.payload?.text || "")),
        () => thread.last_inbound >= nowSec() - SERVICE_WINDOW_SECONDS,
      );
      return;
    }
    if (!clinic.missed_call_template_approved) {
      job.status = "failed";
      job.error = "Missed-call template not marked approved in Clinic settings";
      thread.attention = job.error;
      if (job.message_id) {
        const m = db.messages.find((x) => x.id === job.message_id);
        if (m) m.status = "failed";
      }
      return;
    }
    const patientName = String(job.payload?.patient_name || thread.name || "there");
    await dispatch(
      job,
      clinic,
      thread,
      () => sendMissedCallTemplate(clinic.number_id || "", thread.contact, [patientName, clinic.name, clinic.phone]),
      () => Boolean(clinic.missed_call_template_approved),
    );
    return;
  }

  if (job.kind === "review") {
    if (!clinic.review_template_approved) {
      job.status = "failed";
      job.error = "Review-request template not marked approved in Clinic settings";
      thread.attention = job.error;
      if (job.message_id) {
        const m = db.messages.find((x) => x.id === job.message_id);
        if (m) m.status = "failed";
      }
      return;
    }
    const patientName = String(job.payload?.patient_name || thread.name || "there");
    const reviewLink = String(job.payload?.review_url || clinic.google_review_url || clinic.phone);
    await dispatch(
      job,
      clinic,
      thread,
      () => sendReviewTemplate(clinic.number_id || "", thread.contact, [patientName, clinic.name, reviewLink]),
      () => Boolean(clinic.review_template_approved),
    );
    return;
  }

  if (job.kind === "recall") {
    const windowOpen = thread.last_inbound >= now - SERVICE_WINDOW_SECONDS;
    if (windowOpen) {
      await dispatch(
        job,
        clinic,
        thread,
        () => sendTextMessage(clinic.number_id || "", thread.contact, String(job.payload?.text || "")),
        () => thread.last_inbound >= nowSec() - SERVICE_WINDOW_SECONDS,
      );
      return;
    }
    const tplName = String(job.payload?.template_name || "jyutrix_recall_checkup");
    const params = Array.isArray(job.payload?.params)
      ? job.payload.params.map((v: unknown) => String(v))
      : [thread.name || "there", clinic.name, clinic.doctor];
    await dispatch(
      job,
      clinic,
      thread,
      () => sendTemplateMessage(clinic.number_id || "", thread.contact, tplName, params),
      () => Boolean(clinic.enabled && !thread.opted_out),
    );
  }
}

function applySendResult(
  job: Job,
  thread: Thread | undefined,
  result: { outcome: "accepted" | "retry" | "failed" | "uncertain"; providerId?: string; error?: string },
): void {
  const msg = job.message_id ? db.messages.find((m) => m.id === job.message_id) : null;
  if (result.outcome === "accepted") {
    job.status = "accepted";
    job.error = "";
    if (msg) {
      msg.status = "accepted";
      if (result.providerId) msg.provider_id = result.providerId;
    }
    return;
  }
  if (result.outcome === "retry" && job.attempts < MAX_ATTEMPTS) {
    const delay = RETRY_DELAYS[Math.min(job.attempts - 1, RETRY_DELAYS.length - 1)];
    job.status = "retry";
    job.due = nowSec() + delay;
    job.error = result.error || "Transient provider error; retrying";
    return;
  }
  if (result.outcome === "uncertain") {
    job.status = "uncertain";
    job.error = result.error || "Uncertain send outcome; review Kapso logs before retrying";
    if (thread) thread.attention = job.error;
    if (msg) msg.status = "uncertain";
    return;
  }
  job.status = "failed";
  job.error = result.error || "Message delivery failed";
  if (thread) thread.attention = job.error;
  if (msg) msg.status = "failed";
}

// ---------------------------------------------------------------------------------------------
// Retention. Once a day, delete live patient content that has been kept longer than RETENTION_DAYS
// (default 90): message text, finished job payloads, voice calls, enquiry records and sales leads with no
// activity in the period. Like patient deletion, removing a row from memory removes it from
// PostgreSQL at the next save. Appointments (staff-entered attendance and payments), the audit log
// and demo conversations are kept.
// ---------------------------------------------------------------------------------------------

const DEFAULT_RETENTION_DAYS = 90;
const DAY_SECONDS = 24 * 3600;
/** Jobs in these states still have work to do, however old they are. */
const UNFINISHED_JOB_STATUSES = ["pending", "retry", "dispatching"];

/** RETENTION_DAYS as a whole number of days; unset, 0, negative or not a number means 90. */
export function retentionDays(): number {
  const days = Math.floor(Number(process.env.RETENTION_DAYS));
  return Number.isFinite(days) && days > 0 ? days : DEFAULT_RETENTION_DAYS;
}

/** Deletes live data older than the retention period. Returns true if anything was deleted. */
export function applyRetention(now: number): boolean {
  const days = retentionDays();
  const cutoff = now - days * DAY_SECONDS;
  const demoThreads = new Set(db.threads.filter((t) => t.channel === "demo").map((t) => t.id));
  const isDemo = (threadId: number | null | undefined) => threadId != null && demoThreads.has(threadId);

  const before = {
    messages: db.messages.length,
    jobs: db.jobs.length,
    enquiries: db.enquiries.length,
    leads: db.leads.length,
    voiceCalls: db.voice_calls.length,
  };
  db.messages = db.messages.filter((m) => isDemo(m.thread_id) || m.created >= cutoff);
  db.jobs = db.jobs.filter(
    (j) =>
      isDemo(j.thread_id) ||
      UNFINISHED_JOB_STATUSES.includes(j.status) ||
      Math.max(j.created, j.due || 0) >= cutoff,
  );
  db.enquiries = db.enquiries.filter((e) => isDemo(e.thread_id) || e.last_activity >= cutoff);
  db.leads = db.leads.filter((l) => Math.max(l.created, l.updated || 0) >= cutoff);
  db.voice_calls = db.voice_calls.filter((call) => call.provider === "demo" || Math.max(call.ended_at, call.created) >= cutoff);

  const removed = {
    messages: before.messages - db.messages.length,
    jobs: before.jobs - db.jobs.length,
    enquiries: before.enquiries - db.enquiries.length,
    leads: before.leads - db.leads.length,
    voiceCalls: before.voiceCalls - db.voice_calls.length,
  };
  if (Object.values(removed).every((n) => n === 0)) return false;
  // Counts only: the audit log must not keep the content that was just deleted.
  db.audit(
    "system",
    "retention.applied",
    `days=${days} messages=${removed.messages} jobs=${removed.jobs} enquiries=${removed.enquiries} leads=${removed.leads} voice_calls=${removed.voiceCalls}`,
  );
  return true;
}

let lastRetentionRun = 0;
/** Runs applyRetention at most once a day: on the first worker tick after startup, then daily. */
export function runRetentionIfDue(now: number): boolean {
  if (now - lastRetentionRun < DAY_SECONDS) return false;
  lastRetentionRun = now;
  return applyRetention(now);
}

export async function runWorkerTick(): Promise<void> {
  if (running) return;
  running = true;
  try {
    let changed = expireWaitlistOffers();
    if (runRetentionIfDue(nowSec())) changed = true;
    if (changed) savePending = true;

    const now = nowSec();
    const dueJobs = db.jobs
      .filter((j) => ["pending", "retry"].includes(j.status) && j.due <= now)
      .sort((a, b) => a.due - b.due || a.id - b.id)
      .slice(0, 25);

    for (const job of dueJobs) {
      if (!["pending", "retry"].includes(job.status) || !db.jobs.includes(job)) continue;
      savePending = true;
      // A tick can take minutes when many sends wait on Kapso; keep showing the worker is alive.
      db.workerHeartbeat = nowSec();
      try {
        await processJob(job);
      } catch (err: any) {
        if (job.kind === "inbound" && job.status === "dispatching") {
          job.status = "failed";
          job.error = String(err?.message || err || "Inbound processing error").slice(0, 300);
          // The patient got no automatic reply, so make sure staff see the conversation.
          const contact = String(job.payload?.contact || "");
          const thread = db.threads.find(
            (t) => t.clinic_id === job.clinic_id && t.channel === "whatsapp" && t.contact === contact,
          );
          if (thread) thread.attention = "A patient message could not be handled automatically. Please reply from the inbox.";
        }
        console.error(`[Jyutrix Worker] Job #${job.id} error:`, err);
      }
    }

    db.pruneMemoryCaches(now);
    if (savePending) {
      await persistState();
      savePending = false;
    }
    db.workerHeartbeat = nowSec();
  } catch (err) {
    console.error("[Jyutrix Worker] Tick error:", err);
  } finally {
    running = false;
  }
}

export function startWorker(): void {
  if (workerTimer) return;
  db.workerHeartbeat = nowSec();
  workerTimer = setInterval(() => {
    void runWorkerTick();
  }, 3000);
  workerTimer.unref();
}
