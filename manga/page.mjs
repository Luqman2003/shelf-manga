// The web page at this service's own address, and the check that keeps
// other websites from using it.
//
// page.html, page.mjs, page.test.mjs and the font are the same files in
// shelf-novels and shelf-manga. The two speak the same routes, so one
// page drives both; change it in one and copy it to the other.

import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";

const PAGE = await readFile(new URL("./page.html", import.meta.url), "utf8");
// The app's typeface, served from here because the page may load
// nothing from another website. Its licence is Manrope-OFL.txt.
const FONT = gzipSync(await readFile(new URL("./Manrope.ttf", import.meta.url)));

export function sendFont(res) {
  res.writeHead(200, {
    "content-type": "font/ttf",
    "content-encoding": "gzip",
    "content-length": FONT.length,
    "cache-control": "public, max-age=31536000, immutable",
  });
  res.end(FONT);
}

export function sendPage(res, kind) {
  const nonce = randomBytes(16).toString("base64");
  const html = PAGE.replace("{{nonce}}", nonce).replace("{{kind}}", kind);
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(html),
    "cache-control": "no-store",
    // Covers come straight from the sites a search found, so images may
    // load from anywhere and nothing else may.
    "content-security-policy":
      `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; ` +
      "connect-src 'self'; font-src 'self'; img-src * data:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
    "referrer-policy": "no-referrer",
  });
  res.end(html);
}

/// Whether another website is behind this request.
///
/// A browser that has signed in here sends that login with every
/// request to this address, including ones another page started. Without
/// this, any page you visit could follow a series or install an
/// extension on your server. The app and curl send neither header.
export function isForeign(req, publicURL = "") {
  const site = req.headers["sec-fetch-site"];
  if (site === "cross-site" || site === "same-site") return true;

  // Browsers leave Sec-Fetch-Site out over plain http, which is how a
  // server at home is often reached.
  const origin = req.headers.origin;
  if (!origin) return false;
  const host = (url) => {
    try { return new URL(url).host; } catch { return null; }
  };
  const ours = [req.headers.host, req.headers["x-forwarded-host"], host(publicURL)];
  const theirs = host(origin);
  return !theirs || !ours.includes(theirs);
}
