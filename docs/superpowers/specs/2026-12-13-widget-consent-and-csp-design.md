# Production readiness: Widget consent and security headers

## Status
Design spec for implementation.

## Why
The public website widget currently accepts callback requests and creates a patient enquiry without an explicit consent value in the widget UI or server contract. Production security also lacks a Content-Security-Policy header.

## Goals
1. Collect callback consent explicitly before saving a widget enquiry.
2. Record the consent event without changing the existing enquiry workflow.
3. Require server-side consent verification.
4. Add a conservative CSP to first-party pages.
5. Add focused tests for consent and CSP behavior.

## Non-goals
- A consent-management platform or a cookie banner.
- WhatsApp opt-in consent beyond the existing consent and STOP behavior.
- Configurable third-party origins for the clinic widget.
- Legal review or replacement of clinic privacy policies.

## Existing surfaces
- `frontend/widget.js`: callback form and callback API request.
- `server.ts`: `POST /api/public/widget/:clinicId/lead`.
- `src/enquiries.ts`: manual enquiry creation.
- `frontend/privacy.html`: privacy page.
- `server.ts`: security headers middleware.

## Design

### Widget consent UI
The callback form must include:
- A required checkbox labeled “I agree to the clinic using these details to contact me about this request.”
- A link to the clinic or platform privacy notice.
- Text stating that the form is not for emergency or medical information.
- The existing name, phone and service-interest fields.

Do not submit if `consent` is false. Browser-side validation is mandatory for UX only; the server remains authoritative.

### API contract
`POST /api/public/widget/:clinicId/lead` requires:

```json
{
  "name": "Patient name",
  "contact": "9876543210",
  "service_interest": "Optional interest",
  "consent": true
}
```

Rules:
- `consent === true` is required.
- Missing, false or non-boolean consent returns 422.
- Continue using the existing phone-number normalization and length limits.
- Do not accept or store hidden consent markers from unspecified request fields.
- Keep the existing 10-request-per-300-second widget lead rate limit.

### Consent record
Add one enquiry event to the existing `events` array:
- `type: "consent"`
- `actor: "website_widget"`
- `text: "Callback consent accepted"`
- `t: now`

Do not store raw IP addresses or long source text. The timestamp and actor are sufficient to preserve the consent record in the existing enquiry model.

If an enquiry already exists and `createManualEnquiry()` reopens it, add the consent event without duplicating the enquiry.

### Privacy links
The widget must obtain a privacy URL from clinic configuration only if an existing first-party privacy URL is available. Until clinic-specific configuration exists, link to `/privacy`.

Third-party clinic sites embedding the widget must not need to host a copy of the consent notice. The widget's privacy link should open in a new tab and use `rel="noopener noreferrer"`.

### Security headers
Add `Content-Security-Policy` to first-party responses. A safe initial policy is:

```text
default-src 'self';
base-uri 'self';
form-action 'self';
frame-ancestors 'none';
object-src 'none';
img-src 'self' data:;
style-src 'self';
script-src 'self';
connect-src 'self'
```

The widget JS is third-party embedded code and is not controlled by the clinic application's CSP. Its API requests rely on CORS and must remain compatible.

The CSP should be scoped carefully:
- `/api/*`: `default-src 'none'; frame-ancestors 'none'`
- Static first-party pages: the policy above
- Do not enable `unsafe-inline` or `unsafe-eval`
- Do not add wildcard `connect-src` or `script-src`

Existing inline JavaScript or inline style attributes should be moved before CSP is enabled if the smoke test exposes violations.

## Tests
Add or extend `tests/marketing.test.ts` and `tests/access.test.ts` or a dedicated widget test file.

Required tests:
- Callback lead submission succeeds only with `consent: true`.
- Missing consent returns 422.
- False consent returns 422.
- Invalid non-boolean consent returns 422.
- Consent event is added once when a new enquiry is created.
- Re-submission for an existing enquiry does not duplicate the consent event or enquiry.
- Widget UI contains a required consent checkbox and privacy link.
- No patient or medical information is inserted into the public sales-lead form.
- Security headers include CSP and `frame-ancestors 'none'`.

## Acceptance criteria
- The widget cannot create a callback enquiry through the API without explicit consent.
- The enquiry shows a consent event or consent history.
- The UI uses clear, short consent language.
- Existing widget ask and WhatsApp handoff behavior remains unchanged.
- All lint, unit, and UI smoke checks remain green.
