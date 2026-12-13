/* The public site makes only claims the product can back, and sells the clinic's problem first. */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "./helpers/server.js";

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
    assert.ok(html.includes('href="https://wa.me/'), `${url} missing WhatsApp link`);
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
  assert.ok(!privacy.includes("agrees a different period"), "the period is one server setting, not per clinic");
});
