/**
 * With TRANSF_WEBSITE_URL set to another host, the app host keeps no copy of
 * the website: its root opens the app, each website page goes to the same
 * path on the website, and it publishes no sitemap. App pages stay here, and
 * the 404 page's nav leads to the website.
 */
import "./_test-env.js";
process.env.TRANSF_PUBLIC_URL = "https://app.example.test";
process.env.TRANSF_WEBSITE_URL = "https://example.test/";
import assert from "node:assert/strict";
import express from "express";

const { createPageRouter, notFound } = await import("../services/api/src/routes/pages.js");
const { websiteOrigin } = await import("../services/api/src/config/env.js");
assert.equal(websiteOrigin(""), "");
assert.equal(websiteOrigin(" https://Example.test/x/ "), "https://example.test");
for (const bad of ["example.test", "mailto:a@example.test", "javascript:alert(1)", "ftp://example.test"]) {
  assert.throws(() => websiteOrigin(bad), /http\(s\) URL/, bad);
}
const app = express();
app.use(createPageRouter());
app.use(notFound());
const server = app.listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const base = `http://127.0.0.1:${(server.address() as any).port}`;
const get = (p: string) => fetch(base + p, { redirect: "manual" });

try {
  let r = await get("/");
  assert.equal(r.status, 302);
  assert.equal(r.headers.get("location"), "/app");

  for (const [from, to] of [
    ["/imprint", "https://example.test/imprint"],
    ["/legal", "https://example.test/legal"],
    ["/privacy?x=1", "https://example.test/privacy?x=1"],
    ["/partner-terms", "https://example.test/partner-terms"],
    ["/compare/qonto?x=1", "https://example.test/compare/qonto?x=1"],
    ["/compare/qonto/", "https://example.test/compare/qonto"],
    ["/compare/qonto.html", "https://example.test/compare/qonto"],
    ["/imprint.html", "https://example.test/imprint"],
    ["/Imprint", "https://example.test/imprint"],
    ["/PRIVACY.HTML?a=b", "https://example.test/privacy?a=b"],
    ["/compare/qonto", "https://example.test/compare/qonto"],
    ["/landing.html", "https://example.test/"],
    ["/%70rivacy.html", "https://example.test/privacy"],
    ["/compare/qonto%2ehtml", "https://example.test/compare/qonto"],
  ]) {
    r = await get(from);
    assert.equal(r.status, 301, from);
    assert.equal(r.headers.get("location"), to, from);
  }

  for (const from of ["/compare", "/compare/"]) {
    r = await get(from);
    assert.equal(r.status, 302, from);
    assert.equal(r.headers.get("location"), "https://example.test/compare/qonto", from);
  }
  assert.equal((await get("/%E0%A4%A")).status, 404, "a malformed escape falls through to the 404");
  assert.equal((await get("/app")).status, 200);
  assert.equal((await get("/sitemap.xml")).status, 404);
  assert.doesNotMatch(await (await get("/robots.txt")).text(), /Sitemap:/);

  const nf = await get("/no-such-page");
  assert.equal(nf.status, 404);
  const html = await nf.text();
  assert.match(html, /href="https:\/\/example\.test\/#faq"/);
  assert.match(html, /href="https:\/\/example\.test\/">Go to the homepage/, "the page's own homepage link leads to the website");
  assert.match(html, /href="\/app"/, "the app's own links stay on this host");
  assert.doesNotMatch(html, /href="\/(?:"|#|imprint|legal|privacy|partner-terms|compare)/, "no website link is left relative");
  console.log("website host: ok");
} finally {
  server.close();
}
