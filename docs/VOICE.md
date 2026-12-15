# Voice & Missed-Call Integration Boundary

Jyutrix exposes three authenticated server endpoints protected by `VOICE_TOOL_KEY` (`Authorization: Bearer YOUR_KEY`). Do not expose `VOICE_TOOL_KEY` to browsers.

## Recommended Hyderabad Pilot Stack
- **Pilot (1–10 clinics):** **Sarvam ready-made voice agent** (~₹3.9/min with phone line, ~65% gross margin on the ₹3,500 / 300-min pack; ₹10/min overage).
- **Backup:** **Bolna** (`provider: "bolna"`).
- **Scale (~10+ clinics):** Self-hosted **LiveKit + Sarvam + Plivo SIP** (`provider: "livekit"`).

## 1. Tool Endpoint (`POST /api/voice/tools`)
Configure your voice agent to call `POST /api/voice/tools` with a fixed `clinic_id` and `Authorization: Bearer YOUR_KEY`:

- `info`: returns approved clinic facts, doctors, services, fees, hours, and FAQs.
- `availability`: optional `date` (`YYYY-MM-DD`), returns real available slots.
- `request`: requires `contact`, `name`, `call_id`; optionally `scheduled_at`. Places a 5-minute hold and logs a `pending_staff_confirmation` request in the clinic inbox and enquiries.

```json
{"clinic_id":1,"action":"request","contact":"+919999000001","name":"Demo caller","call_id":"call-unique-reference","scheduled_at":"2026-11-02T10:00:00+05:30"}
```

Caller ID alone is not authentication; phone cancellations, automatic confirmation, and patient-specific record retrieval are intentionally disabled.

## 2. Call-Ended Metering Webhook (`POST /api/voice/webhook`)
After each call ends, post `{ clinic_id, call_id, direction, provider, caller_name, contact, duration_seconds, outcome, summary, transcript }` (`provider` accepts `sarvam`, `bolna`, `livekit`, `plivo`, `exotel`, `vapi`, `retell`) to meter billable minutes against the clinic's monthly pack (default ₹10/min overage).

## 3. Missed-Call → Auto-WhatsApp (`POST /api/webhooks/missed-call/:clinicId`)
Point your telephony missed-call webhook (Exotel / Plivo / Sarvam / Android relay) with `Authorization: Bearer YOUR_KEY` (or HMAC `X-Webhook-Signature`) and `{ "caller_phone": "+9198480...", "caller_name": "...", "call_id": "...", "provider": "exotel" }`. Jyutrix logs the missed call, creates a `phone` enquiry, respects `STOP`, and queues the approved WhatsApp follow-up template (`MISSED_CALL_TEMPLATE`).

Do not sell voice as an activated feature to a clinic until live calls have passed end-to-end acceptance testing on that provider.
