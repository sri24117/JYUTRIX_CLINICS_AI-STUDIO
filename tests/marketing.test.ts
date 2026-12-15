/* The public site makes only claims the product can back, and sells the clinic's problem first. */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { login, startServer, TEST_ADMIN_PASSWORD } from "./helpers/server.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PRICING_NOTE = "Prices exclude GST and WhatsApp's own message charges; we confirm scope with you before you pay.";
const PILOT_VALUE = "We set it up, train your staff and review results with you every week.";

let server: Awaited<ReturnType<typeof startServer>>;
let home = "";

before(async () => {
  server = await startServer();
  home = await (await fetch(`${server.base}/`)).text();
});

after(async () => {
  await server.stop();
});

test("banned claims are gone", () => {
  for (const phrase of ["Smile Care", "Dr. Rao", "Zero double-booking", "atomic slot locks", "Proposed offer", "Proposed price"]) {
    assert.ok(!home.includes(phrase), `home page still says "${phrase}"`);
  }
});

test("the clinic app never shows a real clinic or doctor as an example", () => {
  for (const file of ["frontend/app.js", "frontend/index.html", "frontend/widget.js"]) {
    const text = fs.readFileSync(path.join(ROOT, file), "utf8");
    for (const name of ["Smile Care", "Dr. Rao"]) {
      assert.ok(!text.includes(name), `${file} still shows "${name}"`);
    }
  }
});

test("example chat uses placeholders", () => {
  assert.ok(home.includes("Your Clinic"));
  assert.ok(home.includes("Dr. Sharma (example)"));
});

test("problem section exists", () => {
  assert.ok(home.includes('id="problems"'));
});

test("public sales form asks for clinic contact details and excludes patient fields", () => {
  const form = home.match(/<form id="lead-form"[\s\S]*?<\/form>/)?.[0];
  assert.ok(form);
  assert.deepEqual(
    [...form.matchAll(/<(?:input|textarea)\b[^>]*\bname="([^"]+)"/g)].map((field) => field[1]),
    ["name", "clinic_name", "city", "phone", "email", "note", "consent", "website"],
  );
  assert.match(home, /please do not submit patient or health information/);
});

test("first-party pages enforce CSP and JSON responses use a restricted policy", async () => {
  for (const url of ["/", "/app", "/privacy", "/terms"]) {
    const res = await fetch(`${server.base}${url}`);
    const csp = res.headers.get("content-security-policy");
    assert.ok(csp, url);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /script-src 'self'(?:;|$)/);
    assert.match(csp, /style-src 'self'(?:;|$)/);
    assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
    await res.text();
  }
  for (const url of ["/api/auth/config", "/api/status", "/health"]) {
    const res = await fetch(`${server.base}${url}`);
    assert.equal(res.headers.get("content-security-policy"), "default-src 'none'; frame-ancestors 'none'");
    await res.text();
  }
});

test("a widget lead requires boolean consent and records one consent event per enquiry", async () => {
  const url = `${server.base}/api/public/widget/1/lead`;
  const contact = "+91 98765 43210";
  const admin = await login(server.base, "admin", TEST_ADMIN_PASSWORD);
  const enquiries = () => admin.ok("GET", "/api/enquiries?clinic_id=1&q=919876543210");
  const submit = (fields: Record<string, unknown>) => fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://clinic.example.test" },
    body: JSON.stringify({ name: "Callback Tester", contact, ...fields }),
  });
  for (const fields of [{}, { consent: false }, { consent: "true" }, { consent: 1 }]) {
    const res = await submit(fields);
    assert.equal(res.status, 422);
    assert.equal(res.headers.get("access-control-allow-origin"), "*");
    await res.json();
  }
  assert.deepEqual((await enquiries()).items, []);

  const accepted = await submit({ consent: true, service_interest: "Consultation", consent_actor: "untrusted" });
  assert.equal(accepted.status, 201);
  const { enquiry_id } = await accepted.json();
  const repeated = await submit({ consent: true });
  assert.equal(repeated.status, 200);
  assert.equal((await repeated.json()).enquiry_id, enquiry_id);
  const { items } = await enquiries();
  assert.equal(items.length, 1);
  assert.equal(items[0].contact, "919876543210");
  const events = items[0].events.filter((event: { type: string }) => event.type === "consent");
  assert.deepEqual(events, [{ type: "consent", actor: "website_widget", text: "Callback consent accepted", t: events[0]?.t }]);
  assert.ok(Number.isInteger(events[0].t) && events[0].t > 0);
});

test("Clerk origins are allowed only on the workspace and inline styles stay blocked", async () => {
  const hostname = "clerk.clinic.example.test";
  const clerk = await startServer({
    CLERK_PUBLISHABLE_KEY: `pk_test_${Buffer.from(hostname + "$").toString("base64")}`,
    CLERK_SECRET_KEY: "sk_test_local-test",
  });
  try {
    const workspace = await fetch(`${clerk.base}/app`);
    const csp = workspace.headers.get("content-security-policy") || "";
    assert.ok(csp.includes(`script-src 'self' https://${hostname} `));
    assert.ok(csp.includes(`connect-src 'self' https://${hostname} `));
    assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
    await workspace.text();
    const marketing = await fetch(clerk.base);
    assert.ok(!marketing.headers.get("content-security-policy")?.includes(hostname));
    await marketing.text();
  } finally {
    await clerk.stop();
  }
});

test("pricing note and pilot value lines are present", () => {
  assert.ok(home.includes(PRICING_NOTE), "pricing note missing");
  assert.ok(home.includes(PILOT_VALUE), "pilot value line missing");
});

async function page(url: string) {
  const res = await fetch(`${server.base}${url}`);
  return { status: res.status, type: res.headers.get("content-type") || "", html: await res.text() };
}

test("privacy and terms pages load without sign-in", async () => {
  for (const url of ["/privacy", "/terms"]) {
    const p = await page(url);
    assert.equal(p.status, 200, url);
    assert.match(p.type, /text\/html/);
    assert.ok(p.html.includes("not legal advice"), `${url} should say it is not legal advice`);
    assert.ok(p.html.includes('href="/"'), `${url} should link back home`);
  }
});

test("footer links the legal pages and contact", async () => {
  for (const url of ["/", "/privacy", "/terms"]) {
    const { html } = await page(url);
    assert.ok(html.includes('href="/privacy"'), `${url} missing privacy link`);
    assert.ok(html.includes('href="/terms"'), `${url} missing terms link`);
    assert.ok(html.includes('href="/#request"'), `${url} missing contact link`);
    assert.doesNotMatch(html, /TODO\(company\)|910000000000/);
  }
});

test("public notices display the configured operator, contact and actual retention period", async () => {
  const configured = await startServer({
    PUBLIC_OPERATOR_NAME: "A & B Clinics",
    PUBLIC_SUPPORT_EMAIL: "privacy@example.test",
    PUBLIC_SALES_WHATSAPP: "+919998887777",
    RETENTION_DAYS: "45",
  });
  try {
    const privacy = await (await fetch(`${configured.base}/privacy`)).text();
    assert.match(privacy, /A &amp; B Clinics/);
    assert.match(privacy, /mailto:privacy@example.test/);
    assert.match(privacy, /https:\/\/wa\.me\/919998887777/);
    assert.match(privacy, /deleted automatically 45 days/);
  } finally {
    await configured.stop();
  }
});

test("privacy page covers the required topics", async () => {
  const { html } = await page("/privacy");
  for (const heading of [
    "Who we are",
    "What we collect",
    "Why we collect it",
    "Where it is stored",
    "How long we keep it",
    "Who we share it with",
    "Your rights",
    "Contact",
  ]) {
    assert.ok(html.includes(heading), `privacy page missing "${heading}"`);
  }
});

test("menu links stay on phones", () => {
  const css = fs.readFileSync(path.join(ROOT, "frontend", "marketing.css"), "utf8");
  assert.doesNotMatch(css, /\.nav-link\{display:none\}/);
});

test("the privacy page says what is really deleted, and when", async () => {
  const privacy = await (await fetch(`${server.base}/privacy`)).text();
  assert.ok(!privacy.includes("do not yet delete"), "privacy page still says nothing is deleted on a schedule");
  assert.ok(privacy.includes("deleted automatically 90 days"));
  assert.ok(privacy.includes("Appointment records"), "it must say appointments are kept");
  assert.ok(privacy.includes("OpenAI"), "it must mention conditional OpenAI subprocessing");
  assert.ok(!privacy.includes("agrees a different period"), "the period is one server setting, not per clinic");
});

test("pricing section balances container tags and lead phone pattern matches placeholder", () => {
  const pilotSection = home.match(/<section[^>]*id="pilot"[\s\S]*?<\/section>/)?.[0] || "";
  assert.ok(pilotSection, "missing #pilot section");
  const opens = (pilotSection.match(/<div\b/g) || []).length;
  const closes = (pilotSection.match(/<\/div>/g) || []).length;
  assert.equal(opens, closes, `#pilot has unbalanced divs (${opens} open vs ${closes} close)`);

  const phoneInput = home.match(/<input[^>]*name="phone"[^>]*>/)?.[0] || "";
  const placeholder = phoneInput.match(/placeholder="([^"]+)"/)?.[1] || "";
  const pattern = phoneInput.match(/pattern="([^"]+)"/)?.[1] || "";
  assert.ok(placeholder && pattern, "expected phone placeholder and pattern");
  assert.match(placeholder, new RegExp(`^(?:${pattern})$`), "placeholder should satisfy its own pattern");
});
