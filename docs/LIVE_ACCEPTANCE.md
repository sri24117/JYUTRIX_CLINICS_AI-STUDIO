# Clinic go-live acceptance

Copy this record per clinic and store it with the deployment evidence. Leave the decision pending until the clinic owner signs off.

## Acceptance record

| Field | Value |
| --- | --- |
| Clinic name or ID | |
| Operator and backup operator | |
| Date and timezone | |
| Release commit or digest | |
| Environment and HTTPS domain | |
| WhatsApp phone number ID | |
| Webhook kind | |
| Approved template names and languages | |
| Fallback owner and reception contact | |

Use the clinic-owned WhatsApp number, approved templates and a signed Meta-format or supported Kapso event webhook. Use controlled test recipient numbers and fictional names and appointment details. Start infrastructure tests with automation paused. Train one receptionist and one owner before running the clinic drill.

For each check, record the timestamp, observed result, evidence reference and **Pass**, **Fail** or **Blocked**. Use redacted screenshots or log references that exclude patient details, message content, access tokens and provider secrets. For a feature the clinic has disabled, record why the check does not apply.

| Check | Scenario | Result, time and evidence |
| --- | --- | --- |
| A1 | Public URLs serve HTTPS. Public health exposes only the status field. PostgreSQL stays private, app secrets stay server-side and the authenticated worker heartbeat is current. | |
| A2 | Run the database restart, interruption and recovery drill in the deployment guide. Confirm the clinic, appointment and existing session survive. Verify HTTP 503 during the database outage and HTTP 200 after recovery. | |
| A3 | Restore a custom-format backup in isolated staging. Compare row counts, appointment status and range, and session expiry. Record the backup reference. | |
| A4 | Create a second staging clinic and verify that staff accounts can see only their assigned clinic. | |
| B1 | A signed inbound text creates one conversation and one enquiry. A replay of the same delivery or provider message ID creates no duplicate reply. | |
| B2 | A bad signature is rejected. A valid signature carrying a mismatched phone number ID is also rejected. | |
| B3 | Sent, delivered and read receipts update the matching outbound message and stay monotonic when an older receipt arrives. A delivery failure appears in the queue. | |
| B4 | Simulate a timed-out or interrupted provider send against the staging integration. Verify the job becomes uncertain and staff reconcile it using the provider log before recording the outcome. | |
| C1 | BOOK offers real slots. Choosing a slot alone creates no appointment. YES confirms exactly one, including when repeated. | |
| C2 | Two test recipients compete for one slot. One confirms and the other receives a fresh-slot prompt. A staff or walk-in booking removes the slot from WhatsApp availability. | |
| C3 | Check past times, requested dates, clinic timezone, closed days, leave, breaks and doctor-specific service durations. | |
| C4 | CANCEL requires YES. RESCHEDULE changes the existing appointment, and both flows cancel any unsent reminder for the old time. | |
| D1 | Staff takeover pauses automation and cancels pending bot replies. Staff text still delivers. Resuming starts a fresh bot state. | |
| D2 | STOP confirms once and suppresses bot and reminder sends. START leaves reminder consent off until it is granted again. | |
| E1 | The approved reminder arrives with clinic, patient and appointment consent in place. Verify that removing each prerequisite suppresses the send. | |
| E2 | Confirm, reschedule and cancel buttons work if enabled. A cancelled or moved appointment has no reminder for the old time after pending sends have been cancelled. | |
| E3 | Free-form messages stay within the 24-hour reply window. A provider allowance failure is visible in Delivery. | |
| F1 | Media, urgent or medical terms, and unsupported questions go to staff review. Test the agreed escalation contact and emergency instructions. | |
| G1 | First and subsequent messages produce one enquiry. WhatsApp, staff and waitlist bookings update the associated enquiry. Phone and walk-in bookings without WhatsApp enquiries stay out of WhatsApp conversion counts. | |
| G2 | Follow-ups move to clinic opening hours. STOP clears applicable follow-up work. Patient erasure removes the enquiry. | |
| G3 | Compare one day of reports with a manual count. Demo records stay out of live reports and CSV values are formula-safe. | |
| G4 | The Go-live setup reflects an actual inbound WhatsApp message and the five clinic agreements. | |
| H1 | Reception enters phone and walk-in appointments into the shared workspace. The clinic approves hours, address, fees, services, FAQs, urgent routing and staff coverage. | |
| H2 | The clinic approves privacy, callback and WhatsApp consent, retention, deletion, reminder and recall wording and policies. | |
| H3 | Record the pilot scope, allowance, support hours, subscription and renewal. Confirm a named backup operator. | |
| H4 | Reception and the owner use **Go-live setup → Pause automation**. Verify the next test message reaches the inbox, manual staff replies still deliver, and pending automated replies and reminders are cancelled. Sends already handed to Kapso may finish. | |

## Release decision

Record each unresolved check, its owner, and the target resolution date. Record the actual resolution date and repeat the check before sign-off. Production verification requires every applicable check to pass, valid provider and template approvals, and no unresolved high-severity failure.

| Field | Value |
| --- | --- |
| Open issue, owner and resolution date | |
| Clinic owner sign-off and date | |
| Deployment checklist reference | |
| Decision | Pending |
