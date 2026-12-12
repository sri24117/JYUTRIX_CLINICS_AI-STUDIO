# Step 1: Make Jyutrix trustworthy enough to sell

## Why
An audit and a market review (12 December 2026) found that the product idea is sound, but a careful doctor or a technical reviewer would lose trust quickly:

- The docs describe an older Python/FastAPI app (131 tests, PostgreSQL exclusion constraints). The code is the TypeScript/Express rewrite with 34 tests.
- The live site, jyutrix.cloud:
  - uses "Smile Care Dental", the name of a real Hyderabad clinic that a competitor lists as its customer;
  - promises "Zero double-booking" and "atomic slot locks" with no tests behind them;
  - has no privacy policy, terms or company details;
  - shows server setup details at `/health`.
- `trust proxy` is set to `true`, so anyone can bypass every IP rate limit (login, sign-up, public widget) by sending a fake `X-Forwarded-For` header.
- `/api/status` reports "approved FAQ semantic matching" whenever an OpenAI key is set, but the TypeScript code has no OpenAI matching.

This is step 1 of 5 in the agreed breakdown. It comes first because none of the later steps can be sold until doctors trust the product.

## Goals
1. Every claim on the website and in the docs is true of the current code, and the claims that matter are backed by tests.
2. Rate limits can't be bypassed through a fake `X-Forwarded-For`.
3. The public site has the basics a doctor, and Google, expect: who you are, how to reach you, privacy and terms, and a way to start a WhatsApp chat.
4. The site sells the problem it solves, not just a list of rules.

## Non-goals
- Telugu or Hindi replies, voice notes and phone calls (steps 2 and 4).
- Replacing the in-memory data model or adding a second app server.
- New prices or plans, and moving the website add-on to its own page.
- Hiding the numbered clinic IDs in public widget URLs. Once the IP fix lands, the rate limit is the protection.
- A sales deck or field-sales kit.

## Anti-goals (count as failure even if everything works)
- Any sentence on the site or in the docs that the code can't back up.
- Breaking the live deployment: Docker, Coolify and Compose healthchecks rely on `/health` returning HTTP 200.
- Legal pages published with placeholder text or invented company details.

## Constraints
- Plain HTML, CSS and JS frontend with an Express/TypeScript server. No new framework, and no new runtime dependency unless a test needs one.
- Tests use `node:test`, the way `tests/kapso-webhook.test.ts` does: start the server as a child process and call it over HTTP.
- CI (`.github/workflows/test.yml`) must stay green. That run includes `npm run lint`, `npm test` against PostgreSQL, and the UI smoke test.
- Deployment has exactly one reverse proxy in front of the app: Caddy in `compose.yaml`, Traefik under Coolify.

## Approaches considered
1. **Fix in place on the current code and deployment (chosen, agreed in the breakdown).** Smallest change that removes the trust problems. It keeps everything working, and later steps build on the same code.
2. Rebuild the marketing site in a framework such as Next.js or Astro. Rejected: the plain HTML page is fast and works well on phones, and a framework adds build steps and dependencies for no buyer-visible gain.
3. Replace the in-memory data model before anything else. Rejected for step 1: it's a large change, and the current model is fine for the first 10 or so clinics. It doesn't change what a doctor sees, so it stays a known limit in the docs.

## Design

### A. Server safety and honesty
1. **Proxy trust.**
   - Change `app.set("trust proxy", true)` to a hop count read from `TRUST_PROXY_HOPS`, default `1`.
   - With one proxy in front, `req.ip` becomes the address that proxy saw, so a client can't fake it.
   - Document the variable in `.env.example` and both compose files.
2. **Public `/health`** returns only `{"status":"ok"}` with HTTP 200 once the database check passes, and HTTP 503 if it fails. The detailed fields stay in the signed-in `/api/status`.
3. **No OpenAI claim.**
   - `/api/status` `ai_mode` always says the bot answers only from approved rules and FAQs.
   - Remove the OpenAI matching claims from the README and docs.
   - Remove `OPENAI_API_KEY` and `OPENAI_MODEL` from `.env.example` and the compose files, and remove the unused export from `src/store.ts` if nothing else reads it.

### B. Tests that back the claims
Add new test files, run by `npm test`:
- **Booking, double-booking** (`src/booking.ts`):
  - booking the same doctor and start time twice fails the second time;
  - two different doctors can be booked at the same time;
  - repeating the same request key returns the same appointment instead of creating a second one;
  - cancelling frees the slot;
  - a time in the past, a closed day or a leave date is refused;
  - a demo booking never blocks a live slot.
- **Isolation between clinics (over HTTP).** The owner and receptionist of clinic A get 404 (or 403 where the code already returns 403) when they try clinic B's:
  - appointments;
  - threads and messages;
  - patient deletion;
  - users, and disabling a user;
  - audit log;
  - reports.
- **Login and CSRF.**
  - A wrong password gets 401.
  - A signed-in POST without the CSRF header gets 403.
  - A logged-out request gets 401.
  - Changing the password signs out the other sessions.
  - Login attempts are still rate-limited when every request sends a different `X-Forwarded-For`.

### C. Docs
- **`README.md`:** rewrite for the TypeScript app:
  - `npm ci`, `npm run dev`, `npm test`, environment variables, demo credentials;
  - deployment pointers;
  - an honest status section listing what is verified and what isn't.
- **`docs/ARCHITECTURE.md`:**
  - describe the in-memory store mirrored to PostgreSQL, as `src/persistence.ts` really works, and remove the SQLAlchemy, psycopg, advisory-lock and exclusion-constraint text;
  - say plainly that the app runs as a single process.
- **`docs/TEST_REPORT.md`:** replace the Python-era history with the current suite: what it covers, how to run it, and what is not verified (live Kapso, template approval, backup restore).

### D. Public website (`frontend/marketing.*`)
1. **Example chat:** change "Smile Care Dental" / "SC" / "Dr. Rao" to obvious placeholders: "Your Clinic", "YC" and "Dr. Sharma (example)". The "Illustration only" label stays.
2. **Double-booking wording:**
   - Change "Zero double-booking" to say that one shared schedule for WhatsApp, phone and walk-ins means a slot can't be confirmed twice.
   - In the FAQ answer, remove "atomic slot locks … stop race conditions automatically". Say instead that the schedule is checked again at the moment of confirmation, so two patients can't confirm the same doctor at the same time.
3. **Problem-first section:** add a short block before "How it works" naming the pains: messages arriving after closing time go unanswered, patients who book don't turn up, and reception juggles calls, walk-ins and WhatsApp. No numbers that we can't source.
4. **Fewer hedges:**
   - one line under the pricing heading: "Prices exclude GST and WhatsApp's own message charges; we confirm scope with you before you pay";
   - take the repeated "Proposed offer / proposed price" notes off each card;
   - keep the website add-on's no-ranking-guarantee line.
5. **Value next to price:** the pilot card says plainly that we set it up, train your staff and review results with you every week.
6. **WhatsApp contact:** add a "Chat with us on WhatsApp" button (a `wa.me` link to Jyutrix's own sales number) in the hero and the request section, next to the existing form.
7. **Phone menu:** "How it works" and "Pricing" stay visible on screens under 560px wide. The layout must still fit at 375px without sideways scrolling.
8. **Footer:**
   - company name, city, contact email and WhatsApp number;
   - links to `/privacy` and `/terms`;
   - the year.
9. **Privacy and terms pages (`/privacy`, `/terms`):**
   - plain-language static pages in the site's style, covering:
     - who we are;
     - what we collect: demo-request contacts, and clinic patient data processed on the clinic's behalf;
     - why we collect it;
     - where it's stored;
     - how long we keep it (`RETENTION_DAYS`);
     - who we share it with (Kapso and Meta for WhatsApp, the hosting provider);
     - data rights and how to use them;
     - contact.
   - The company details come from the owner (see Open items).
   - The pages say they are not legal advice, and the owner has them reviewed before launch.
10. **Discovery basics:**
    - `/robots.txt` allowing everything except `/app` and `/api`;
    - `/sitemap.xml` listing `/`, `/privacy` and `/terms`;
    - an SVG favicon (the "J" brand mark) at `/favicon.svg`, linked from every page, with `/favicon.ico` redirecting to it;
    - Open Graph and Twitter title and description tags on every public page;
    - Organization JSON-LD with name, url and contact.
    - A share image (PNG) is the builder's call: add it if it can be made without a new dependency, otherwise leave it out.

### Delivery
Two pull requests from branch `step1-trust` (or split branches), each with CI green:
- **PR 1:** A, B and C (server, tests, docs).
- **PR 2:** D (website).

PR 2 can be merged only when the company details are filled in.

## Open items (owner decides)
- **Company details:**
  - legal or trading name;
  - city and address to show;
  - contact email;
  - sales WhatsApp number;
  - GST number, if it should be shown.

  These are needed for the footer, the privacy and terms pages, the JSON-LD and the WhatsApp button. Without them, PR 2 is built with clearly marked `TODO` values and isn't merged.
- **Push access:** whether to push to `sri24117/JYUTRIX_CLINICS_AI-STUDIO` and open PRs from this machine.

## Left to the builder
- Exact wording of new copy, within the claims allowed above.
- Test helper structure, and whether booking tests call `book()` directly or go over HTTP. Isolation and auth tests go over HTTP.
- Whether `/favicon.ico` is a redirect or a served file.
