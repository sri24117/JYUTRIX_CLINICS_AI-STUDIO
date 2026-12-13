# Jyutrix — Clinic Reception

Jyutrix is a WhatsApp reception workspace for clinics. Patients ask about fees, hours and services and get the clinic's approved answers. They book by picking a slot and confirming it explicitly. Staff can take over any conversation, and phone and walk-in bookings go into the same schedule. The public marketing site is at `/`; the clinic workspace is at `/app`.

The app is one Node.js process (Express and TypeScript, run with `tsx`) with a plain HTML/CSS/JS frontend. It keeps its working data in memory and mirrors every change to PostgreSQL. See `docs/ARCHITECTURE.md`.

## Run locally

Needs Node.js 24.

```powershell
npm ci
Copy-Item .env.example .env
npm run dev
```

In `.env`, set `APP_MODE=demo` for local use. Leave `DATABASE_URL` empty to keep data in memory (it is lost when the server stops), or point it at a local PostgreSQL to keep it.

Open http://localhost:3000 for the public site and http://localhost:3000/app for the clinic workspace. In demo mode, the login is **admin / demo-reception-2026**, unless `ADMIN_PASSWORD` is set. The demo creates a fictional dental clinic. Production validates its database, public HTTPS URL, admin password, WhatsApp settings, retention period and proxy configuration at startup.

The **Try the demo** screen uses separate demo conversations and never sends real WhatsApp messages. Send `BOOK`, then `1`, then `YES`. Also try `RESCHEDULE`, `CANCEL` then `YES`, `STAFF` and `STOP`. To hand a conversation back to the bot, use Conversations → Resume automation.

## Tests

```powershell
npm run lint
npm test
```

- `npm run lint` type-checks the server and syntax-checks the frontend scripts.
- `npm test` runs `tests/*.test.ts`.
- Set `TEST_DATABASE_URL` to a disposable loopback PostgreSQL database named `jyutrix_test`. The suite replaces its public schema. CI requires this suite and verifies a custom-format backup restored to a separate database.
- `tests/ui-smoke.cjs` drives the clinic workspace in jsdom against a running demo server. CI shows how to run it.

`docs/TEST_REPORT.md` lists what each test file proves and what is not verified.

## Environment variables

| Variable | Purpose |
|---|---|
| `APP_MODE` | `demo` or `production`. Production validates the settings in the deployment guide and disables the demo chat. |
| `PORT` | HTTP port (default 3000). |
| `PUBLIC_URL`, `SITE_DOMAIN` | Public address of the site; used in links and by Caddy. |
| `TRUST_PROXY_HOPS` | Number of reverse proxies in front of the app (default `1`: Caddy or Coolify/Traefik). Rate limits use the client address the nearest trusted proxy recorded. Set `0` when nothing sits in front of the app. Before putting Cloudflare (or any second proxy) in front, read the proxy note in `docs/DEPLOYMENT.md`: the inner proxy must be told to trust it, or every visitor shares one rate limit. |
| `ADMIN_PASSWORD` | Password for the built-in `admin` account, set on first start only. |
| `ADMIN_EMAIL` | With Clerk enabled, the Clerk user with this email becomes the platform admin. |
| `POSTGRES_PASSWORD`, `DATABASE_URL` | PostgreSQL. Compose builds `DATABASE_URL` from `POSTGRES_PASSWORD`. Required in production: the app refuses to start without it. Left empty in demo mode, data is kept in memory and lost on restart. |
| `CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY` | Optional Clerk sign-in and clinic self-onboarding. |
| `KAPSO_API_KEY`, `KAPSO_WEBHOOK_SECRET`, `KAPSO_API_VERSION` | Kapso WhatsApp sending and signed webhooks. |
| `REMINDER_TEMPLATE`, `REMINDER_BUTTON_TEMPLATE`, `TEMPLATE_LANGUAGE` | Approved WhatsApp reminder templates. |
| `VOICE_TOOL_KEY` | Bearer key for the server-to-server voice tool API (see `docs/VOICE.md`). |
| `RETENTION_DAYS` | Days to keep message text, finished jobs, and enquiries and sales leads with no activity (default 90; `0` or an invalid value also means 90). See "Data and operations" in `docs/ARCHITECTURE.md`. |

## What is included

- Public marketing site with a consent-based demo-request form, plus an administrator-only board for following up those enquiries.
- Clinic workspace for admins, owners and receptionists:
  - persistent cookie sessions, CSRF tokens, hashed passwords, login rate limits;
  - every clinic route is limited to the signed-in user's clinic.
- Doctor-specific schedules with service-specific durations and fees, breaks, closed days and leave dates:
  - Starter/Pilot: 1 doctor and 10 services;
  - Growth: 5 doctors and 30 services.
- Booking:
  - the patient picks a slot and confirms it explicitly;
  - cancellation needs a confirmation;
  - rescheduling is a single step;
  - 5-minute holds while a patient confirms.
- The schedule refuses a second confirmed booking for the same doctor and time, whether it comes from WhatsApp, staff or the waitlist. A unique database index guards it too.
- Kapso webhooks, Meta or Kapso event format, with HMAC verification and duplicate detection. Replies go through an outbox with bounded retries; sends with an unknown outcome are held for staff review.
- Staff takeover pauses the bot and cancels its pending replies.
- Reminders, sent only with consent and an approved template; optional Confirm, Reschedule and Cancel buttons.
- Growth cancellation waitlist with explicit consent.
- Patient enquiry tracking, a staff follow-up queue and a go-live checklist.
- An owner performance report with CSV export.
- Token queues, recall campaigns, review requests and an embeddable website chat widget.
- An optional voice tool API.
- Patient deletion (an owner or admin erases a contact's conversations, messages, jobs and enquiry, and anonymizes their appointments) and an audit log.
- Daily retention: message text, finished jobs, and enquiries and sales leads with no activity are deleted after `RETENTION_DAYS` (default 90).

The receptionist bot answers only from rules and clinic-approved FAQs. It does not generate answers with an AI model. Medical questions, media and anything it can't answer go to staff.

## Deliberate scope and known limits

- **One process.** All data lives in one Node.js process. Changes made after the last save are lost if that process crashes, and you can't run two app servers against one database.
- **Retention covers content, not everything.** The daily pass deletes old message text, finished jobs, and inactive enquiries and sales leads. It keeps appointments (attendance and payments), the audit log, and each conversation's patient name and number; use patient deletion to remove those for a patient. Backups and copies held by Kapso and Meta are outside it.
- **Not included:**
  - multiple branches and external calendars;
  - payment collection (payments and attendance are staff-entered);
  - SMS, voice telephony, prescriptions, diagnosis, EHR and bulk marketing.
- **Languages.** Replies are in English. Some Telugu and Hindi expressions are recognized, but full conversations in those languages are not supported.
- **Voice.** The voice tool API is a server integration point, not a connected phone agent (see `docs/VOICE.md`).

## Deployment and launch

Read `docs/DEPLOYMENT.md`, `docs/KAPSO.md`, `docs/GROWTH_PLAN.md` and `docs/LIVE_ACCEPTANCE.md`, in that order. Production needs PostgreSQL, your Kapso credentials, a clinic-owned number, an approved reminder template, and the live acceptance checklist completed with the clinic.

## Selling the pilot

See `docs/PILOT_OFFER.md`. A paid pilot is a commercial experiment, not proof that clinics want the product. Track attended appointments and staff workload, and review whether the clinic would renew before expanding scope.
