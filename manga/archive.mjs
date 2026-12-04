// What this service changes inside a chapter archive, and nothing else.
//
// Two things, both done in one pass over the zip:
//
// - The series cover, at the front of the first chapter only. A
//   catalog takes a comic's cover from the first image in the file,
//   and the first image of a scanlated chapter is very often a credits
//   page or a "join our Discord" banner.
// - The edition stamp, in ComicInfo.xml: which source and which series
//   this chapter is, as the same `sourceId:mangaId` ref that went into
//   manga-library.txt. A reading group compares this, not the title,
//   because two sources can carry one series in two translations and
//   page 12 of one is not page 12 of the other.
//
// Kept apart from server.mjs so it can be tested without a Suwayomi:
// everything here is bytes in, bytes out.
//
// Everything is written back STORED rather than deflated. Pages are
// already JPEG or WebP, so compressing them again buys nothing and
// costs the CPU of every chapter of every series.

import { unzipSync, zipSync } from "fflate";

/// The name the cover goes in under. Leading zeroes so it sorts before
/// any page a source might name `001`, which is what makes it the cover.
export const COVER_ENTRY = "000_cover";

/// Where Suwayomi writes the metadata, and where every comic reader
/// looks for it.
export const COMIC_INFO = "ComicInfo.xml";

/// The vocabulary the stamp is written under. The same URI shelf-novels
/// stamps EPUBs with, so the app has one name for "which edition".
export const SHELF_NS = "https://github.com/Luqman2003/shelf-server/ns";

const STAMP = /<shelf:SourceRef\b[^>]*>([^<]*)<\/shelf:SourceRef>/;

/// What the archive calls the cover, given the bytes' own type.
export function coverEntryName(type) {
  const ext = /webp/.test(type) ? "webp" : /png/.test(type) ? "png" : "jpg";
  return `${COVER_ENTRY}.${ext}`;
}

/// Does this archive already carry a series cover?
export function hasSeriesCover(files) {
  return Object.keys(files).some((name) => name.startsWith(COVER_ENTRY));
}

function escapeXml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function unescapeXml(text) {
  return text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

/// The ref stamped into this ComicInfo.xml, or null.
export function readStamp(xml) {
  const match = String(xml ?? "").match(STAMP);
  return match ? unescapeXml(match[1].trim()) : null;
}

/// ComicInfo.xml with `ref` stamped into it.
///
/// Suwayomi's own file is kept as it is, byte for byte, apart from the
/// one element: it carries the series, number, writer and genres the
/// catalog shows, and rebuilding it from what this service knows would
/// lose whatever the source said that this does not. The element
/// declares its own namespace, the way Suwayomi's `ty:` element does,
/// so nothing about the root has to change.
///
/// With no file at all, writes the smallest one that says the same.
export function stampXml(xml, ref, { series, number } = {}) {
  const element = `<shelf:SourceRef xmlns:shelf="${SHELF_NS}">${escapeXml(ref)}</shelf:SourceRef>`;

  if (xml == null || !/<\/ComicInfo>/.test(xml)) {
    const lines = [`<?xml version="1.0" encoding="UTF-8"?>`, `<ComicInfo>`];
    if (series) lines.push(`  <Series>${escapeXml(series)}</Series>`);
    if (number != null) lines.push(`  <Number>${escapeXml(number)}</Number>`);
    lines.push(`  ${element}`, `</ComicInfo>`, ``);
    return lines.join("\n");
  }
  if (STAMP.test(xml)) return xml.replace(STAMP, element);
  // Indented like the element above it, so a person reading the file
  // sees one list rather than a line stuck on the end.
  const indent = xml.match(/\n([ \t]+)<[^/!?][^\n]*\n[ \t]*<\/ComicInfo>/)?.[1] ?? "  ";
  return xml.replace(/\s*<\/ComicInfo>/, `\n${indent}${element}\n</ComicInfo>`);
}

/// The archive as it should be, or null when it already is.
///
/// - `cover`: `{ bytes, type }` to put at the front, null for none (an
///   archive that has one loses it), or undefined to leave it as it is.
/// - `ref`: the edition to stamp, or null to leave ComicInfo alone.
/// - `series`, `number`: only used if the archive has no ComicInfo.xml
///   at all and one has to be written.
///
/// Null is the common answer on a sync and the cheap one: a file that
/// is already right is never written, so a nightly pass over four
/// hundred chapters touches the disk for none of them.
export function rebuild(bytes, { cover, ref = null, series, number } = {}) {
  const files = unzipSync(bytes);

  const hadCover = hasSeriesCover(files);
  const keepCover = cover === undefined;
  const coverChanges = keepCover ? false : cover ? !hadCover : hadCover;

  const name = Object.keys(files).find((n) => n.toLowerCase() === COMIC_INFO.toLowerCase());
  const oldXml = name ? Buffer.from(files[name]).toString("utf8") : null;
  const stampChanges = ref != null && readStamp(oldXml) !== ref;

  if (!coverChanges && !stampChanges) return null;

  const out = {};
  // Object key order is insertion order, and `fflate` writes entries in
  // that order, so putting the cover in first is what makes it first.
  if (cover && !hadCover) out[coverEntryName(cover.type)] = [cover.bytes, { level: 0 }];
  for (const [entry, data] of Object.entries(files)) {
    // A cover already there stays where it is when one is wanted, and
    // goes when none is.
    if (entry.startsWith(COVER_ENTRY) && !cover && !keepCover) continue;
    if (entry === name && stampChanges) continue;
    out[entry] = [data, { level: 0 }];
  }
  if (stampChanges) {
    out[name ?? COMIC_INFO] = [Buffer.from(stampXml(oldXml, ref, { series, number }), "utf8"), { level: 0 }];
  }
  return Buffer.from(zipSync(out));
}
