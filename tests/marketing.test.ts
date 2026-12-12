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

test("menu links stay on phones", () => {
  const css = fs.readFileSync(path.join(ROOT, "frontend", "marketing.css"), "utf8");
  assert.doesNotMatch(css, /\.nav-link\{display:none\}/);
});
