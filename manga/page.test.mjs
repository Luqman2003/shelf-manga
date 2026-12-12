//   node --test page.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { isForeign, sendPage } from "./page.mjs";

const from = (headers, base) => isForeign({ headers: { host: "box:3000", ...headers } }, base);

test("the app and curl, which send no browser headers, are let in", () => {
  assert.equal(from({}), false);
});

test("the page itself is let in", () => {
  assert.equal(from({ "sec-fetch-site": "same-origin", origin: "http://box:3000" }), false);
  assert.equal(from({ origin: "http://box:3000" }), false);
});

test("a proxy that renames the host does not lock the page out", () => {
  assert.equal(from({ host: "discover:3001", origin: "https://shelf.example" }, "https://shelf.example"), false);
  assert.equal(from({ host: "discover:3001", "x-forwarded-host": "box:3000", origin: "http://box:3000" }), false);
});

test("another website is refused, with or without Sec-Fetch-Site", () => {
  assert.equal(from({ "sec-fetch-site": "cross-site" }), true);
  assert.equal(from({ "sec-fetch-site": "same-site" }), true);
  assert.equal(from({ origin: "https://evil.example" }), true);
  assert.equal(from({ origin: "http://box:4000" }), true);
  assert.equal(from({ origin: "null" }), true);
});

test("the page runs only its own script", () => {
  let head, body;
  sendPage({ writeHead: (_, h) => { head = h; }, end: (b) => { body = b; } }, "manga");
  const nonce = head["content-security-policy"].match(/nonce-([^']+)/)[1];
  assert.ok(body.includes(`<script nonce="${nonce}">`));
  assert.ok(body.includes('const kind = "manga"'));
  assert.ok(!body.includes("{{"));
});
