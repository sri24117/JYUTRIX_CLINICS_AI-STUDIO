# Production readiness: Live WhatsApp and clinic acceptance

## Status
Operational acceptance spec.

## Why
Unit and mock-provider tests prove application behavior, but they do not prove number registration, template approval, WhatsApp delivery, coexistence, or clinic operational readiness.

## Goals
1. Provide a repeatable live WhatsApp acceptance procedure.
2. Capture evidence without patient or medical information.
3. Verify every high-risk messaging workflow.
4. Assign a production status only after clinic sign-off.

## Non-goals
- Certification of medical triage.
- Approval of clinical language by software tests.
- Real-patient testing before clinic policies and staff processes are complete.
- Promise of exactly-once external provider delivery.

## Preconditions
Before acceptance:
- Use a clinic-owned WhatsApp number and staging clinic.
- Use fictional patient names and phone numbers.
- Configure a clinic-owned domain and valid HTTPS.
- Register a signed Meta-format or supported Kapso event webhook.
- Confirm template names, language and button payload formats.
- Keep automation paused for infrastructure testing.
- Train at least one receptionist and one owner.
- Agree an incident fallback: pause automation and use reception manually.

## Evidence format
Add `docs/acceptance/` entries or complete a per-clinic copy of `docs/LIVE_ACCEPTANCE.md`.

Record:
- Clinic name or ID
- Operator
- Date and timezone
- WhatsApp number ID
- Webhook kind
- Staging or live environment
- Observed result
- Screenshot or log reference
- Pass, fail or blocked

Do not copy patient message content, transcript secrets, provider keys or access tokens into evidence.

## Acceptance categories

### A. Infrastructure
- HTTPS works on all public URLs.
- `/health` reports only `{"status":"ok"}`.
- PostgreSQL is reachable and private.
- No secrets appear in browser responses or public logs.
- Worker heartbeat remains healthy.
- Restart preserves clinic, appointment and session records.
- A backup and staged restore have both been completed.

### B. Webhook and delivery
- Incoming text creates exactly one conversation and enquiry.
- Repeated delivery or provider ID creates no duplicate response.
- Bad signatures are rejected.
- The webhook rejects a message from the wrong phone number ID.
- A status event updates the corresponding outbound message.
- A status `failed` event appears in the delivery queue.
- Sent, delivered and read status transitions remain monotonic.
- A network timeout or socket interruption is quarantined as uncertain.
- Staff acknowledges and reconciles uncertain jobs only after reviewing provider logs.

### C. Booking
- `BOOK` offers real clinic slots.
- Selecting a slot does not book it.
- `YES` confirms exactly one appointment.
- A repeated confirmation does not create a duplicate appointment.
- One of two competing patients wins a slot; the other receives a fresh-slot prompt.
- Walk-in or staff booking removes that slot from WhatsApp availability.
- Closed days, leave dates, breaks, past times and doctor-specific duration rules work.
- Cancellation requires `YES`.
- Reschedule changes the existing appointment and old reminders are cancelled.

### D. Takeover and opt-out
- Staff takeover pauses automation and cancels pending bot replies.
- Staff text is delivered while automation is paused.
- Resume starts a fresh bot state.
- STOP confirms once and suppresses future bot and reminder sends.
- START does not silently restore reminder consent.
- Existing consent cannot be assumed after a STOP.

### E. Templates and windows
- The clinic-approved reminder template arrives.
- The reminder is sent only with appointment, patient and clinic consent.
- Confirm, reschedule and cancel actions work if button templates are enabled.
- Reschedule or cancellation prevents the old reminder where the old send has not already occurred.
- Free-form messages do not send outside the 24-hour reply window.
- A provider allowance failure appears in the queue with no silent loss.

### F. Escalation
- Media enters staff review.
- Medical or urgent terms enter staff review rather than being treated as diagnosed advice.
- Unsupported questions enter staff review.
- Staff phones or named coverage are available for urgent routing.
- Patients are told to seek immediate emergency care for emergencies.

### G. Enquiries and reports
- One first message creates one enquiry.
- Second messages do not duplicate the enquiry.
- WhatsApp, staff and waitlist bookings set the correct enquiry status.
- Direct phone or walk-in bookings do not appear as converted WhatsApp enquiries.
- Follow-up reminders move to clinic opening hours.
- STOP removes or closes applicable follow-up work.
- One normal day of reports matches a manual count.
- Demo records do not appear in live reports.
- CSV values remain formula-safe.

### H. Clinic operations
- All phone and walk-in appointments are entered in the shared workspace.
- The clinic confirms fees, services, FAQs, address and opening hours.
- The clinic approves privacy, consent, retention and deletion wording.
- The clinic approves reminder and recall policies.
- Pilot scope, allowance, support hours, subscription and renewal are written down.
- An owner and backup operator exist.
- The clinic completes reception training and a fallback drill.

## Release decision
Production verification requires:
- Every applicable category is marked pass.
- No unresolved high-severity failure exists.
- Template and provider approvals are valid.
- Clinic owner sign-off is recorded.
- Any blocked item has an owner and resolved date.

Do not mark the pilot production-verified from unit tests or demo traffic alone.
