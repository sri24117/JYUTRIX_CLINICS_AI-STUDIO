/* Search engines and WhatsApp link previews get what they need from the public site. */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "./helpers/server.js";

let server: Awaited<ReturnType<typeof startServer>>;

before(async () => {
  server = await startServer({ PUBLIC_URL: "https://example.test" });
});

after(async () => {
  await server.stop();
});

test("robots.txt allows the site but not the app", async () => {
  const res = await fetch(`${server.base}/robots.txt`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") || "", /text\/plain/);
  const body = await res.text();
  assert.ok(body.includes("Disallow: /app"));
  assert.ok(body.includes("Disallow: /api"));
  assert.ok(body.includes("Sitemap: https://example.test/sitemap.xml"));
});

test("sitemap lists the public pages", async () => {
  const res = await fetch(`${server.base}/sitemap.xml`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") || "", /xml/);
  const body = await res.text();
  for (const loc of ["https://example.test/", "https://example.test/privacy", "https://example.test/terms"]) {
    assert.ok(body.includes(`<loc>${loc}</loc>`), `sitemap missing ${loc}`);
  }
});

test("favicon is served", async () => {
  const svg = await fetch(`${server.base}/favicon.svg`);
  assert.equal(svg.status, 200);
  assert.match(svg.headers.get("content-type") || "", /image\/svg\+xml/);
  const ico = await fetch(`${server.base}/favicon.ico`, { redirect: "manual" });
  assert.equal(ico.status, 301);
  assert.equal(ico.headers.get("location"), "/favicon.svg");
});

test("share and structured data tags are present", async () => {
  const html = await (await fetch(`${server.base}/`)).text();
  assert.ok(html.includes('property="og:title"'));
  assert.ok(html.includes('property="og:description"'));
  assert.ok(html.includes('name="twitter:card"'));
  const match = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html);
  assert.ok(match, "JSON-LD block missing");
  const data = JSON.parse(match[1]);
  assert.equal(data["@type"], "Organization");
  assert.equal(data.url, "https://jyutrix.cloud/");
});

test("every public page links the favicon", async () => {
  for (const url of ["/", "/privacy", "/terms"]) {
    const html = await (await fetch(`${server.base}${url}`)).text();
    assert.ok(html.includes('<link rel="icon" href="/favicon.svg" type="image/svg+xml" />'), `${url} missing favicon link`);
  }
});
