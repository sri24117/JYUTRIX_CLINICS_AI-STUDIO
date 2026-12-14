# Implementation notes

Jyutrix is one Node.js process: an Express server written in TypeScript (`server.ts`, `src/*.ts`, run with `tsx`) serving a plain HTML/CSS/JS frontend (`frontend/`). The worker that processes incoming messages and sends replies runs inside the same process (`src/worker.ts`, started by `server.ts`). There is no separate worker service.

## Storage and transactions

All working data lives in memory in one store object (`db` in `src/store.ts`). The app loads it from PostgreSQL at startup and mirrors every change back (`src/persistence.ts`, see "Saving data" below). Without `DATABASE_URL` it runs in memory only, which is for demos and tests; with `APP_MODE=production` it refuses to start without `DATABASE_URL`, so a production restart can't silently lose all data.

What this means:

- **Run exactly one app process per database.** Two processes would each hold their own copy of the data and overwrite each other's saves.
- **Bookings are checked and created in one uninterrupted step.** `checkSlot()` and `book()` in `src/booking.ts` are synchronous, so no other request can run between "is this slot free?" and "record the booking".
- **A unique index guards live bookings in the database too:** `uq_live_active_slot` on (clinic, doctor, start) for confirmed, non-demo appointments. It catches identical start times only; the in-process check is what prevents overlaps.
- **Changes since the last save are lost if the process crashes.** Request handlers that change data save before they respond. Webhooks are acknowledged only after their save.

Sessions store a hashed random token and an expiry. Passwords use scrypt with a random salt. Cookies are HttpOnly, and Secure behind HTTPS. Every state-changing staff request needs the per-session CSRF token. Authentication, roles and clinic scoping are enforced on the server: a non-admin user can reach only their own clinic's records (`checkScope` in `server.ts`).

Login, sign-up, demo-request and widget endpoints are rate-limited per client address, with counts kept in memory. The client address is the one the nearest trusted proxy recorded (`TRUST_PROXY_HOPS`, default 1), so a client can't dodge the limit by sending its own `X-Forwarded-For`. The counts reset when the process restarts.

## Doctor, service and plan model

Each clinic has an active doctor catalog, each doctor with their own schedule, and an active service catalog with a duration and fee per service. Appointments reference a doctor and a service. Plan limits are enforced on the server, not just in the UI:

- Starter/Pilot: one active doctor and ten active services.
- Growth: five doctors and thirty services.

Growth adds:

- **Reminders** 24 and 3 hours before the appointment, when consent and template conditions pass.
- **A consent-based waitlist.** A freed slot is offered to one eligible WhatsApp thread at a time. The offer expires after 20 minutes, and booking conflicts are checked again when the patient accepts. Offers are automated only inside the 24-hour WhatsApp service window.

Optional signed Confirm, Reschedule and Cancel reminder buttons sit behind a separate template-approval flag; their live Meta/Kapso behaviour is unverified.

## Inbound messages

Each clinic has its own HMAC-verified webhook (`/webhooks/kapso/:clinicId`), which accepts Meta-format or Kapso event-format payloads. It:

1. checks that the number belongs to the clinic;
2. records the delivery key and an inbound job per message;
3. saves, then acknowledges.

The worker then processes inbound jobs. Provider message IDs prevent a message from being processed twice, even when delivery keys change.

## Outbound messages

Each reply or reminder is a job with a unique key. Before sending, the worker checks:

- takeover;
- consent and opt-out;
- the 24-hour window;
- the message allowance;
- booking status and whether the clinic has paused automation.

The worker saves `dispatching` to PostgreSQL before contacting Kapso and checks that the send is still eligible after the save. Startup marks interrupted outbound dispatches as uncertain. HTTP 429 is retried with backoff up to a limit. A timeout, ambiguous provider response, or HTTP 5xx requires staff reconciliation in Kapso. Accepted, sent, delivered, and read are separate delivery states.

Staff takeover increments the conversation's generation and cancels the bot's queued replies. Resume starts a fresh conversation state. Staff can send messages while automation is paused. If staff also reply from the WhatsApp phone app, they must take over in Jyutrix first; the app can't detect phone-app replies.

## Answer boundary

The receptionist is deterministic: it answers from rules and clinic-approved FAQs (`src/receptionist.ts`) and never generates text with an AI model. Unknown questions, and selected urgent or medical terms, go to staff. Keyword escalation is a conservative fallback, not a validated clinical triage system. Build a reviewed evaluation set before expanding language or medical-message handling.

## Data and operations

**Patient deletion** (owner or admin) removes a contact’s local conversations, messages, jobs, enquiries, holds, waitlist entries, reviews, voice calls and individual recall records. Appointment and queue history is anonymized. Non-content audit records stay.

**Retention** runs in the worker (`src/worker.ts`) on its first tick after startup and then once a day. For live data older than `RETENTION_DAYS` (default 90; unset, `0` or invalid means 90) it deletes:

- messages (the text of conversations);
- finished jobs (anything not pending, retrying or being sent), which carry message text in their payloads;
- patient enquiry records whose last activity is older than the period;
- live voice records and transcripts whose recording and call end both predate the period;
- public sales leads not created or moved to a new stage within the period.

It keeps appointments (staff-entered attendance and payments), the audit log, demo conversations, and each conversation's patient name and number; patient deletion removes those for one patient. Like patient deletion it removes rows from memory, and the next save removes them from PostgreSQL. A pass that deletes anything adds a `retention.applied` audit entry with counts only. Older reports lose message and job counts for periods beyond the retention window. Backups and data held by Kapso and Meta need separate policies.

**Reports** exclude demo records and show operational totals, not proof that the software caused a booking. Payments and attendance are entered by staff.

## Enquiries, reports, follow-ups and go-live setup

**Enquiries.** `src/enquiries.ts` keeps one enquiry per clinic contact:

- `trackWhatsApp()` runs from the receptionist for live WhatsApp threads only.
- `recordBooking()` runs from the shared `book()` path, so WhatsApp, staff and waitlist bookings all mark an enquiry booked, and nothing else can.
- A staff booking with no earlier enquiry creates a booked record flagged as direct. Reports count it as a booking, not as a converted enquiry.

**Follow-ups** are staff reminders. Each due time is moved to the next time the clinic is open, after a per-clinic delay (`followup_hours`). Nothing here sends a message to patients. A STOP reply, a booking or marking the enquiry lost clears the task.

**Reports.** `src/reports.ts` builds the Performance report on demand, in the clinic's time zone, and exports it as formula-safe CSV.

**Go-live checklist.** `src/readiness.ts` computes it from real records plus owner-ticked agreements stored on the clinic (`onboarding`). It guides setup; it doesn't lock the Clinic settings form.

**Voice tool key.** The global voice tool key is a trusted server-to-server credential with access to every clinic's tools. Don't give it to clinic users.

## Saving data

`src/persistence.ts` mirrors the in-memory store to PostgreSQL. A save writes only the rows that were added, changed or removed since the previous save:

- After loading at startup and after every save, the app remembers the JSON of each row. The next save compares and writes the difference, so code that changes data doesn't need to say what it changed.
- Saves that arrive while one is running share a single follow-up save.
- If a set of changes can't be applied row by row (for example, two confirmed appointments swapping slots, which the unique slot index forbids part-way), the save falls back to a full rewrite inside one transaction. This is logged as a warning.
- Timing, measured on a laptop:
  - about 15 ms with 5,000 stored messages;
  - about 125 ms with 100,000. It grows slowly because every row is compared in memory.
- Expired sessions and slot holds, and audit entries beyond the latest 5,000, are removed from the database.

Every incoming WhatsApp webhook waits for a save before it is acknowledged, so save time directly affects webhook response time; Kapso expects an answer within 10 seconds. `npm test` runs the database tests when `TEST_DATABASE_URL` points at a throwaway PostgreSQL database.
