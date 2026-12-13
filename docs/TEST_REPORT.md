# Test report

This describes the current TypeScript app. An earlier Python/FastAPI version had its own suite; that suite and its results no longer apply.

## How to run

```powershell
npm run lint   # type-check the server, syntax-check frontend scripts
npm test       # every tests/*.test.ts file
```

- The database tests run only when `TEST_DATABASE_URL` points at a disposable PostgreSQL database. **They drop its tables.**
- `tests/ui-smoke.cjs` needs a demo server on port 8001 (see `.github/workflows/test.yml`).
- CI runs all of the above on every push and pull request, with a PostgreSQL 16 service.

## What each file proves

| File | What it proves |
|---|---|
| `tests/booking.test.ts` | The schedule refuses a second confirmed booking for the same doctor and time; two doctors can be booked at once; repeating a request key returns the same appointment; cancelling frees the slot; past times, closed days and leave dates are refused; demo bookings never block live slots. |
| `tests/access.test.ts` | One clinic's owner can't list, read, change or delete another clinic's appointments, conversations, patients, audit log, reports or staff; a receptionist can't delete a patient; wrong passwords, signed-out requests and POSTs without a CSRF token are refused; changing a password signs out other sessions. |
| `tests/reschedule.test.ts` | A patient can move a confirmed appointment over WhatsApp (and in the demo) to another offered time without creating a second appointment; another patient’s hold on that time still blocks the move. |
| `tests/setup-checks.test.ts` | A clinic set up from a specialty template can’t switch automation on until an owner or administrator confirms its prices and FAQ answers were checked with the clinic; the settings form can’t switch it on around the checklist, and a refused save keeps nothing; applying a template again clears the confirmation. |
| `tests/proxy-trust.test.ts` | Login and website-widget rate limits still apply when a client sends a fake `X-Forwarded-For`, with one or two proxies in front. |
| `tests/status.test.ts` | The public `/health` reveals only `{"status":"ok"}`; the status panel describes the bot as rules and approved FAQs only. |
| `tests/kapso-webhook.test.ts` | Kapso and Meta webhook payloads are parsed correctly; the signed webhook route works end to end against a mock Kapso API (booking reply, STOP confirmation, Meta format). |
| `tests/receptionist-answers.test.ts` | FAQ matching and fee answers. |
| `tests/retention.test.ts` | The daily retention pass deletes live messages, finished jobs, and enquiries and sales leads older than `RETENTION_DAYS`; keeps recent data, unfinished jobs, demo conversations, appointments and the audit log; runs at most once a day; treats an unset, `0` or invalid `RETENTION_DAYS` as 90. |
| `tests/startup.test.ts` | With `APP_MODE=production` and no `DATABASE_URL`, the server exits with an error instead of running in memory. |
| `tests/persistence.test.ts` | Saves write only changed rows, fall back to a full rewrite when needed, prune expired rows, and restart cleanly. Needs `TEST_DATABASE_URL`. |
| `tests/ui-smoke.cjs` | The clinic workspace in jsdom: login, overview, confirmed booking, settings, HTML escaping, inbox takeover, staff reply, delivery view, logout. |

## Not verified

- Sending and receiving through live Kapso, WhatsApp template approval, and whether the clinic's number keeps working in the WhatsApp Business app at the same time (coexistence).
- Docker Compose or Coolify startup, HTTPS issuance, and restoring a PostgreSQL backup on a real host.
- Running more than one app process. This is not supported (see `docs/ARCHITECTURE.md`).
- Load: how webhook save time grows with large data sets beyond the laptop measurements in `docs/ARCHITECTURE.md`.
- Real clinic traffic or results from a paid pilot.
