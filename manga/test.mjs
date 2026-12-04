// Tests for what this service writes into a chapter archive.
//
//   node --test
//
// No Suwayomi, no network: archive.mjs is bytes in, bytes out, and
// that is the part that can quietly ruin a shelf. A wrong cover is
// four hundred ugly tiles; a wrong stamp is a reading group whose
// comments land on another translation's pages.

import test from "node:test";
import assert from "node:assert/strict";
import { zipSync, unzipSync } from "fflate";

import {
  rebuild, stampXml, readStamp, SHELF_NS, COVER_ENTRY, COMIC_INFO,
} from "./archive.mjs";

const bytes = (text) => Buffer.from(text, "utf8");
const text = (data) => Buffer.from(data).toString("utf8");

/// A chapter the way Suwayomi hands one over.
const SUWAYOMI_XML = `<?xml version='1.0' encoding='UTF-8' ?>
<ComicInfo xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <Title>Chapter 1</Title>
  <Series>Haikyuu!!</Series>
  <Number>1</Number>
  <Writer>Furudate Haruichi</Writer>
</ComicInfo>`;

function chapter({ xml = SUWAYOMI_XML, cover = false } = {}) {
  const files = {};
  if (cover) files[`${COVER_ENTRY}.jpg`] = bytes("old cover");
  files["001.jpg"] = bytes("page one");
  files["002.jpg"] = bytes("page two");
  if (xml != null) files[COMIC_INFO] = bytes(xml);
  return Buffer.from(zipSync(files));
}

const COVER = { bytes: bytes("series cover"), type: "image/jpeg" };

// ------------------------------------------------------------ stamp

test("stamps the ref into Suwayomi's ComicInfo and keeps the rest", () => {
  const out = stampXml(SUWAYOMI_XML, "1234:56");
  assert.equal(readStamp(out), "1234:56");
  assert.match(out, new RegExp(`xmlns:shelf="${SHELF_NS}"`));
  // Everything Suwayomi wrote is still there, in order.
  for (const line of SUWAYOMI_XML.split("\n").slice(0, -1)) {
    assert.ok(out.includes(line), `lost: ${line}`);
  }
  assert.ok(out.trimEnd().endsWith("</ComicInfo>"));
});

test("the stamp is indented like its neighbours", () => {
  const out = stampXml(SUWAYOMI_XML, "1:2");
  assert.match(out, /\n {2}<Writer>Furudate Haruichi<\/Writer>\n {2}<shelf:SourceRef /);
});

test("restamping replaces the ref rather than adding a second", () => {
  const once = stampXml(SUWAYOMI_XML, "1:2");
  const twice = stampXml(once, "3:4");
  assert.equal(readStamp(twice), "3:4");
  assert.equal(twice.match(/SourceRef>/g).length, 1);
});

test("no ComicInfo at all gets a small one with series and number", () => {
  const out = stampXml(null, "9:9", { series: "Blue Lock", number: 12 });
  assert.equal(readStamp(out), "9:9");
  assert.match(out, /<Series>Blue Lock<\/Series>/);
  assert.match(out, /<Number>12<\/Number>/);
});

test("titles are escaped", () => {
  const out = stampXml(null, "1:1", { series: "Tom & Jerry <3" });
  assert.match(out, /Tom &amp; Jerry &lt;3/);
});

test("an unstamped file reads as no stamp", () => {
  assert.equal(readStamp(SUWAYOMI_XML), null);
  assert.equal(readStamp(null), null);
});

// ---------------------------------------------------------- rebuild

test("a chapter already right is not rewritten", () => {
  const stamped = rebuild(chapter(), { cover: null, ref: "1:2" });
  assert.ok(stamped);
  assert.equal(rebuild(stamped, { cover: null, ref: "1:2" }), null);
});

test("the lead chapter gets the cover first, and the stamp", () => {
  const out = unzipSync(rebuild(chapter(), { cover: COVER, ref: "1:2" }));
  const names = Object.keys(out);
  assert.equal(names[0], `${COVER_ENTRY}.jpg`);
  assert.equal(text(out[names[0]]), "series cover");
  assert.equal(readStamp(text(out[COMIC_INFO])), "1:2");
  assert.equal(text(out["001.jpg"]), "page one");
});

test("a cover already there is kept, not doubled", () => {
  const out = unzipSync(rebuild(chapter({ cover: true }), { cover: COVER, ref: "1:2" }));
  const covers = Object.keys(out).filter((n) => n.startsWith(COVER_ENTRY));
  assert.deepEqual(covers, [`${COVER_ENTRY}.jpg`]);
  assert.equal(text(out[covers[0]]), "old cover");
});

test("every other chapter loses the cover", () => {
  const out = unzipSync(rebuild(chapter({ cover: true }), { cover: null, ref: "1:2" }));
  assert.ok(!Object.keys(out).some((n) => n.startsWith(COVER_ENTRY)));
  assert.equal(readStamp(text(out[COMIC_INFO])), "1:2");
});

test("an undefined cover leaves the cover alone", () => {
  // The lead chapter, when the series cover could not be fetched.
  const out = unzipSync(rebuild(chapter({ cover: true }), { cover: undefined, ref: "1:2" }));
  assert.ok(Object.keys(out).includes(`${COVER_ENTRY}.jpg`));
  assert.equal(rebuild(chapter({ cover: true }), { cover: undefined, ref: null }), null);
});

test("an archive with no ComicInfo gets one", () => {
  const out = unzipSync(rebuild(chapter({ xml: null }), { cover: null, ref: "5:6", series: "Haikyuu!!", number: 3 }));
  const xml = text(out[COMIC_INFO]);
  assert.equal(readStamp(xml), "5:6");
  assert.match(xml, /<Number>3<\/Number>/);
});

test("pages come out byte for byte, in order", () => {
  const out = unzipSync(rebuild(chapter(), { cover: COVER, ref: "1:2" }));
  const pages = Object.keys(out).filter((n) => /^\d{3}\.jpg$/.test(n));
  assert.deepEqual(pages, ["001.jpg", "002.jpg"]);
  assert.equal(text(out["002.jpg"]), "page two");
});

test("no ref asked for leaves ComicInfo exactly as it was", () => {
  const out = unzipSync(rebuild(chapter(), { cover: COVER, ref: null }));
  assert.equal(text(out[COMIC_INFO]), SUWAYOMI_XML);
});
