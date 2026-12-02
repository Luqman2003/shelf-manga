#!/usr/bin/env node
//
// Shelf — manga shim.
//
// The same shape as shelf-novels' discover shim, pointed at a
// different kind of source. OPDShelf serves what is already on the
// disk; this serves the step before that — searching the Tachiyomi
// extensions for a series nobody has pulled yet, and putting it into
// the pipeline that fills the shelf.
//
//   GET  /healthz
//   GET  /plugins?lang=English
//   POST /search   {q, lang?, plugins?[], all?, limit?}  -> {jobId}
//   GET  /search/:jobId                                  -> partial results
//   POST /follow   {ref}                                 -> {jobId}
//   GET  /jobs/:jobId
//   GET  /library
//   GET  /sync
//   GET  /extensions
//   POST /extensions                    re-read the repositories
//   POST /extensions/:pkgName  {action} install | uninstall | update
//
// The extension routes have no twin in the novel shim, and that is not
// an inconsistency. LNReader's sources ship with the CLI; Suwayomi's
// have to be installed, and a fresh one has none — so until somebody
// installs an extension, every search here answers nothing, correctly
// and uselessly. That makes this the first thing a new install needs.
//
// Deliberately the same routes, the same job model and the same
// result fields as the novel shim. The app already speaks this, so
// manga arrives in the Discover tab without the app learning a second
// vocabulary — and arrives on the shelf as ordinary catalog entries,
// without the app learning about manga servers at all.
//
// ## What this does that the novel shim does not
//
// Suwayomi will only hand over a chapter it has already fetched:
// `/api/v1/chapter/<id>/download` answers 400 for anything else.
// Checked against a live server. So a sync is three steps per chapter
// rather than one — enqueue, wait, take the archive — and then a
// fourth, because once the CBZ is in the catalog Suwayomi's copy is
// the same bytes a second time.
//
// ## Why files rather than streaming
//
// This is a self-hosted library. The point is that the thing is on
// your disk, in a format anything can open, with the metadata inside
// it — so it survives this service, Suwayomi, and the source going
// away. A CBZ in the catalog is the same kind of object as an EPUB in
// the catalog, which is what collapses manga and novels into one
// shelf instead of two.

import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { unzipSync, zipSync } from "fflate";
import {
  mkdir, readFile, writeFile, rename, access, readdir, rmdir,
} from "node:fs/promises";
import { join, dirname, basename } from "node:path";

import {
  probe, sources, searchSource, details, refresh,
  chapters, enqueue, archive, forget, SuwayomiError,
  extensions, setExtension, refreshExtensions, thumbnail, asset,
} from "./suwayomi.mjs";

const PORT = Number(process.env.MANGA_PORT || 3002);
const HOST = process.env.MANGA_HOST || "0.0.0.0";

// Everything this owns hangs off one root, and every path below is
// derived from it.
const DATA_DIR = process.env.DATA_DIR || "/data";
const LIBRARY_FILE = process.env.LIBRARY_FILE || `${DATA_DIR}/manga-library.txt`;
const SOURCES_FILE = process.env.SOURCES_FILE || `${DATA_DIR}/manga-sources.txt`;
const BOOKS_DIR = process.env.BOOKS_DIR || `${DATA_DIR}/books`;
// Where chapters land inside the catalog's folder. Its own subtree so
// a person looking at the disk can tell what put them there.
const SHELF_DIR = join(BOOKS_DIR, process.env.MANGA_SUBDIR || "manga");

const SUWAYOMI = {
  baseUrl: process.env.SUWAYOMI_URL || "http://suwayomi:4567",
  username: process.env.SUWAYOMI_USERNAME || "",
  password: process.env.SUWAYOMI_PASSWORD || "",
  // The origin the PHONE uses — the same value OPDShelf is given as
  // BASE_URL. Covers are built on this, never on `baseUrl`, which is
  // a name only this container can resolve. Left unset, covers come
  // back relative and whatever is holding the list has to cope.
  publicBase: process.env.BASE_URL || "",
};

const USERNAME = process.env.ADMIN_USERNAME || "";
const PASSWORD = process.env.ADMIN_PASSWORD || "";

// Searches running at once. Each is one HTTP request to Suwayomi,
// which then goes out to a website, so this is politeness more than
// anything — and the 1,726 extensions are not all fast.
const CONCURRENCY = Number(process.env.MANGA_CONCURRENCY || 8);

// Chapters fetched at once during a sync. Small on purpose: each one
// is tens of megabytes off somebody else's server.
const BATCH = Number(process.env.MANGA_BATCH || 3);

// How long to wait for Suwayomi to pull one batch before giving up on
// it and moving on. A slow source should cost a sync some chapters,
// never the whole run.
const BATCH_TIMEOUT_MS = Number(process.env.MANGA_BATCH_TIMEOUT_SECONDS || 300) * 1000;

// Delete Suwayomi's copy once the archive is safely in the catalog.
const RECLAIM = process.env.MANGA_RECLAIM !== "false";

// Put the series cover at the front of every chapter archive.
//
// A catalog takes a comic's cover from the first image in the file,
// and the first image of a scanlated chapter is very often a credits
// page or a "join our Discord" banner. So a shelf of four hundred
// chapters ends up four hundred tiles of somebody's forum ad, which
// is not what anybody means by a cover.
//
// The cost, stated plainly because it is real: the cover becomes page
// one, so a 20-page chapter reads as 21. Set MANGA_SERIES_COVER=false
// if you would rather have the page count untouched and the tiles
// ugly.
const SERIES_COVER = process.env.MANGA_SERIES_COVER !== "false";

/// The name it goes in under. Leading zeroes so it sorts before any
/// page a source might name `001`, which is what makes it the cover.
const COVER_ENTRY = "000_cover";

const SYNC_INTERVAL_HOURS = Number(process.env.SYNC_INTERVAL_HOURS || 24);
const JOB_TTL_MS = 60 * 60 * 1000;

// ------------------------------------------------------------- utils

function send(res, status, body) {
  const json = JSON.stringify(body ?? {});
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(json),
    "cache-control": "no-store",
  });
  res.end(json);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > 256 * 1024) reject(new Error("body too large"));
      else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function authorized(req) {
  if (!PASSWORD) return true;
  const header = req.headers.authorization || "";
  if (!header.startsWith("Basic ")) return false;
  const [user, ...rest] = Buffer.from(header.slice(6), "base64").toString("utf8").split(":");
  return user === USERNAME && rest.join(":") === PASSWORD;
}

async function exists(path) {
  try { await access(path); return true; } catch { return false; }
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/// A filename that will survive every filesystem anyone runs this on,
/// and still be recognisable to a person looking at the folder.
function safeName(text) {
  return String(text || "Untitled")
    .replace(/[\u0000-\u001f<>:"/\\|?*]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\.+$/, "")
    .slice(0, 120) || "Untitled";
}

/// `1` -> `0001`, `10.5` -> `0010.5`. Zero-padded so a directory
/// listing and a sorted catalog agree about what comes after chapter 9.
function padNumber(n) {
  const value = Number.isFinite(n) ? n : 0;
  const whole = Math.floor(Math.abs(value));
  const rest = Math.abs(value) - whole;
  const padded = String(whole).padStart(4, "0");
  return rest ? padded + String(Number(rest.toFixed(3))).slice(1) : padded;
}

// ------------------------------------------------------- the cover
//
// A catalog derives a comic's cover from the first image in the
// archive, so this puts the series' own cover there.
//
// Everything is written back STORED rather than deflated. Pages are
// already JPEG or WebP, so compressing them again buys nothing and
// costs the CPU of every chapter of every series.

/// What the archive calls the cover, given the bytes' own type.
function coverEntryName(type) {
  const ext = /webp/.test(type) ? "webp" : /png/.test(type) ? "png" : "jpg";
  return `${COVER_ENTRY}.${ext}`;
}

/// Does this archive already carry a series cover?
function hasSeriesCover(files) {
  return Object.keys(files).some((name) => name.startsWith(COVER_ENTRY));
}

/// Write `bytes` back as a CBZ whose first entry is the cover.
///
/// Object key order is insertion order, and `fflate` writes entries in
/// that order, so putting the cover in first is what makes it first.
/// The name also sorts before any page a source might call `001`,
/// which is what a reader that sorts rather than trusts order needs.
function withSeriesCover(bytes, cover) {
  const files = unzipSync(bytes);
  if (hasSeriesCover(files)) return null;

  const out = { [coverEntryName(cover.type)]: [cover.bytes, { level: 0 }] };
  for (const [name, data] of Object.entries(files)) {
    out[name] = [data, { level: 0 }];
  }
  return Buffer.from(zipSync(out));
}

/// Write `bytes` back as a CBZ with no series cover in it.
///
/// Null when there was none, so a caller can tell a file it left
/// alone from one it rewrote.
function withoutSeriesCover(bytes) {
  const files = unzipSync(bytes);
  if (!hasSeriesCover(files)) return null;

  const out = {};
  for (const [name, data] of Object.entries(files)) {
    if (!name.startsWith(COVER_ENTRY)) out[name] = [data, { level: 0 }];
  }
  return Buffer.from(zipSync(out));
}

/// Which chapter carries the cover: the lowest-numbered one.
///
/// Only one does. A cover in every chapter means every chapter opens
/// on the same picture before its first page and reads one page
/// longer than it is — and nothing needs it there, because a reader
/// shows the artwork once, on the series. What the catalog needs is a
/// cover on the file the shelf takes its tile from, which is the first
/// chapter.
///
/// Recomputed every sync rather than remembered, so a source that
/// later publishes something earlier than chapter one hands the cover
/// over to it.
function coverBearer(all) {
  let lead = null;
  for (const c of all) {
    if (!lead || Number(c.number) < Number(lead.number)) lead = c;
  }
  return lead;
}

/// The series cover, fetched once per sync. Null when it cannot be
/// had, which is not an error: the chapter is still a chapter.
async function seriesCover(mangaId, job) {
  if (!SERIES_COVER) return null;
  try {
    return await thumbnail(SUWAYOMI, mangaId);
  } catch (e) {
    note(job, `no series cover: ${e.message}`);
    return null;
  }
}

// ----------------------------------------------------------- library
//
// One line per series, `sourceId:mangaId`, with anything after a `#`
// ignored — so a human can label the lines and the file stays the
// source of truth either way. Exactly shelf-novels' library.txt, with
// a different kind of ref on each line.

async function readLines(file) {
  try {
    const raw = await readFile(file, "utf8");
    return raw
      .split("\n")
      .map((l) => l.replace(/#.*$/, "").trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

async function appendLine(file, line, comment) {
  const existing = await readLines(file);
  if (existing.includes(line)) return false;
  const current = await readFile(file, "utf8").catch(() => "");
  // Keep whatever is already in the file byte for byte, including a
  // person's own comments and ordering: this file is the source of
  // truth and is meant to be edited by hand as well as by this.
  const prefix = current && !current.endsWith("\n") ? `${current}\n` : current;
  const suffix = comment ? `  # ${comment}` : "";
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${prefix}${line}${suffix}\n`);
  return true;
}

function parseRef(raw) {
  const text = String(raw || "").trim();
  const match = text.match(/^([^:\s]+):(\d+)$/);
  if (!match) return null;
  return { ref: text, sourceId: match[1], mangaId: Number(match[2]) };
}

// -------------------------------------------------------------- jobs

const jobs = new Map();

function newJob(type, extra = {}) {
  const id = randomUUID();
  const job = {
    id, type, state: "running",
    startedAt: Date.now(), finishedAt: null,
    error: null, log: [], ...extra,
  };
  jobs.set(id, job);
  return job;
}

function note(job, line) {
  if (!job) return;
  job.log.push(line);
  if (job.log.length > 400) job.log.shift();
}

function finish(job, promise) {
  promise
    .then(() => { job.state = "done"; job.finishedAt = Date.now(); })
    .catch((e) => {
      job.state = "error";
      job.error = String(e?.message || e);
      job.finishedAt = Date.now();
    });
  return job;
}

setInterval(() => {
  const cutoff = Date.now() - JOB_TTL_MS;
  for (const [id, job] of jobs) {
    if (job.finishedAt && job.finishedAt < cutoff) jobs.delete(id);
  }
}, 10 * 60 * 1000).unref();

function publicJob(job) {
  const base = { jobId: job.id, type: job.type, state: job.state, error: job.error };
  if (job.type === "search") {
    return {
      ...base,
      query: job.query, scope: job.scope,
      searched: job.searched, total: job.total, failed: job.failed,
      results: job.results,
    };
  }
  return {
    ...base,
    ref: job.ref ?? null,
    title: job.title ?? null,
    alreadyInLibrary: !!job.alreadyInLibrary,
    files: job.files ?? [],
    // `partial` means the series is readable but incomplete: some
    // chapters are on the shelf and the rest will come next sync.
    partial: !!job.partial,
    warning: job.warning ?? null,
    log: job.log,
  };
}

// ------------------------------------------------------------ search

async function resolveSources({ plugins, all, lang }) {
  const everything = await sources(SUWAYOMI);
  const byId = new Map(everything.map((s) => [s.id, s]));

  if (Array.isArray(plugins) && plugins.length) {
    return { list: plugins.map((id) => byId.get(String(id))).filter(Boolean), scope: "chosen" };
  }
  if (all) return { list: everything, scope: "all" };

  const shortlist = await readLines(SOURCES_FILE);
  const picked = shortlist.map((id) => byId.get(id)).filter(Boolean);
  if (picked.length) return { list: picked, scope: "shortlist" };

  // No shortlist yet: every source in the asked-for language, which on
  // a fresh install is the only sensible default and is still far
  // fewer than all of them.
  const wanted = (lang || "").toLowerCase();
  const inLang = wanted
    ? everything.filter((s) => (s.lang || "").toLowerCase() === wanted || (s.lang || "") === "all")
    : everything;
  return { list: inLang, scope: wanted ? `lang:${lang}` : "all" };
}

async function runSearch(job, { q, list, limit }) {
  let next = 0;
  const worker = async () => {
    while (next < list.length) {
      const source = list[next++];
      try {
        const found = await searchSource(SUWAYOMI, source, q, limit);
        if (found.length) {
          // Scored here rather than in the engine: a title that starts
          // with what you typed is almost always the one you meant.
          const needle = q.toLowerCase();
          for (const r of found) {
            const name = r.name.toLowerCase();
            r.score = name === needle ? 3 : name.startsWith(needle) ? 2 : name.includes(needle) ? 1 : 0;
          }
          job.results.push(...found);
          job.results.sort((a, b) => b.score - a.score);
          if (job.results.length > 300) job.results.length = 300;
        }
      } catch {
        job.failed += 1;
      }
      job.searched += 1;
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, list.length) }, worker));
}

// ------------------------------------------------------ the folder
//
// A series' folder is named after the series, and a name is not an
// identity. `<source>/<series>` stops two extensions' copies of one
// title colliding, but not two entries from the SAME extension —
// which an aggregator has, one per scanlation group, under the same
// title to the character. Those files are named identically, so
// without this the second series pulled overwrites the first chapter
// by chapter and the folder ends up holding two translations spliced
// together. Silent, and the bytes are gone.
//
// So a folder is CLAIMED, by the ref that fetched it, and the claim
// is a file inside it. Later syncs of that ref find their own folder.
// Another ref finding the name taken takes `<series> [<mangaId>]`
// instead, which is ugly and is meant to be: the common case keeps
// the clean name, and only the collision pays.

/// The file that says whose folder this is. A dotfile, so OPDShelf's
/// scan passes over it the way it passes over a `.part` write.
const CLAIM = ".shelf-ref";

async function claimedBy(folder) {
  try {
    return (await readFile(join(folder, CLAIM), "utf8")).trim();
  } catch {
    return null;
  }
}

/// Where this ref's chapters belong, claiming the folder if it is
/// free. Returns the path; the caller creates it.
async function claimFolder(home, title, parsed, job, label) {
  const ref = parsed.ref;
  const candidates = [title, `${title} [${parsed.mangaId}]`];

  for (const name of candidates) {
    const folder = join(home, name);
    if (!(await exists(folder))) {
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, CLAIM), `${ref}\n`);
      return folder;
    }

    const owner = await claimedBy(folder);
    // Unclaimed: a folder from before claims existed. There is only
    // one series in it, so this ref is the owner — say so and move on.
    if (owner === null) {
      await writeFile(join(folder, CLAIM), `${ref}\n`);
      return folder;
    }
    if (owner === ref) return folder;

    note(job, `${label}: ${name} belongs to ${owner}, using a separate folder`);
  }

  // Both names taken by other refs. Refusing is the only safe answer:
  // writing anywhere else would mean overwriting somebody's chapters.
  throw new SuwayomiError(
    `${label}: no free folder under ${basename(home)} — ${candidates.join(" and ")} both belong to other series`
  );
}

// -------------------------------------------------------------- sync

/// Pull one series into the catalog.
///
/// Re-runnable and cheap when there is nothing new: a chapter already
/// on the disk is never asked for again, so the common case is one
/// GraphQL round trip and no bytes at all.
async function syncSeries(ref, job) {
  const parsed = parseRef(ref);
  if (!parsed) { note(job, `skipping unreadable line: ${ref}`); return { written: [] }; }

  await refresh(SUWAYOMI, parsed.mangaId).catch(() => {});
  const info = await details(SUWAYOMI, parsed.mangaId);
  const title = safeName(info.title);
  if (job && !job.title) job.title = info.title;

  // One folder per source, because a series title is not an identity.
  //
  // Two extensions both carry Black Clover, and an aggregator carries
  // it once per scanlation group. Flat, those copies' chapter files
  // have identical names and the second source silently overwrites
  // the first — one series' worth of files holding two translations
  // interleaved under one set of chapter numbers.
  //
  // The folder is also the only thing a catalog passes on about where
  // a file came from. OPDS has no field for it and OPDShelf adds
  // none, but every entry carries the file's path, so the app reads
  // the source back out of the folder and keeps two copies of a title
  // apart on the shelf.
  const source = safeName(info.sourceName || "Unknown source");
  const home = join(SHELF_DIR, source);

  // Series pulled before the layout had the source folder. Moved
  // rather than re-fetched: the bytes are already right and only the
  // path is old. Nothing to do once it has happened, because the flat
  // folder is gone.
  const flat = join(SHELF_DIR, title);
  if (await exists(flat)) {
    await mkdir(join(home, title), { recursive: true });
    try {
      const names = await readdir(flat);
      for (const name of names) {
        await rename(join(flat, name), join(home, title, name));
      }
      await rmdir(flat);
      note(job, `${info.title}: moved ${names.length} file(s) under ${source}/`);
    } catch (e) {
      note(job, `could not move ${title} under ${source}/: ${e.message}`);
    }
  }

  const folder = await claimFolder(home, title, parsed, job, info.title);
  await mkdir(folder, { recursive: true });

  const all = await chapters(SUWAYOMI, parsed.mangaId);
  note(job, `${info.title}: ${all.length} chapter(s) at the source`);

  const cover = await seriesCover(parsed.mangaId, job);

  const pathFor = (c) => join(folder, `${title} #${padNumber(c.number)}.cbz`);
  const lead = coverBearer(all);
  const leadPath = lead ? pathFor(lead) : null;

  const missing = [];
  const present = [];
  for (const c of all) {
    const target = pathFor(c);
    if (await exists(target)) present.push(target);
    else missing.push(c);
  }

  // Bring the files already on disk into line: the first chapter gets
  // the cover, every other chapter loses it. Local work only — no
  // network and no re-download — and a file already in the right state
  // is rewritten not at all.
  if (present.length) {
    let added = 0;
    let stripped = 0;
    for (const target of present) {
      const wants = target === leadPath;
      if (wants && !cover) continue;
      try {
        const bytes = await readFile(target);
        const rebuilt = wants ? withSeriesCover(bytes, cover) : withoutSeriesCover(bytes);
        if (!rebuilt) continue;
        const temp = `${target}.part`;
        await writeFile(temp, rebuilt);
        await rename(temp, target);
        if (wants) added += 1; else stripped += 1;
      } catch (e) {
        note(job, `could not rewrite ${basename(target)}: ${e.message}`);
      }
    }
    if (added) note(job, `${info.title}: put the series cover on ${basename(leadPath)}`);
    if (stripped) note(job, `${info.title}: took the cover page out of ${stripped} chapter(s)`);
  }
  if (!missing.length) {
    note(job, `${info.title}: already complete`);
    return { written: [], title: info.title };
  }
  note(job, `${info.title}: ${missing.length} to fetch`);

  const written = [];
  for (let i = 0; i < missing.length; i += BATCH) {
    const batch = missing.slice(i, i + BATCH);
    const needed = batch.filter((c) => !c.isDownloaded).map((c) => c.id);

    try {
      await enqueue(SUWAYOMI, needed);
    } catch (e) {
      note(job, `could not queue ${needed.length} chapter(s): ${e.message}`);
      continue;
    }

    // Wait for the server to actually hold them. Polling rather than
    // subscribing because this runs once a day and a websocket would
    // be a dependency bought for nothing.
    const deadline = Date.now() + BATCH_TIMEOUT_MS;
    let ready = new Set(batch.filter((c) => c.isDownloaded).map((c) => c.id));
    while (ready.size < batch.length && Date.now() < deadline) {
      await wait(5000);
      const fresh = await chapters(SUWAYOMI, parsed.mangaId).catch(() => null);
      if (!fresh) continue;
      const have = new Set(fresh.filter((c) => c.isDownloaded).map((c) => c.id));
      ready = new Set(batch.filter((c) => have.has(c.id)).map((c) => c.id));
    }

    const took = [];
    for (const c of batch) {
      if (!ready.has(c.id)) {
        note(job, `chapter ${c.number} did not arrive in time; leaving it for next sync`);
        continue;
      }
      try {
        let bytes = await archive(SUWAYOMI, c.id);
        // Only the first chapter carries it — see `coverBearer`.
        if (cover && pathFor(c) === leadPath) {
          try {
            bytes = withSeriesCover(bytes, cover) ?? bytes;
          } catch (e) {
            // A chapter with a readable cover beats no chapter.
            note(job, `chapter ${c.number}: kept as it came (${e.message})`);
          }
        }
        const target = pathFor(c);
        // Written beside and renamed: a half-written CBZ that the
        // catalog picks up mid-copy is a broken book on somebody's
        // shelf, and rename is the only atomic step available.
        const temp = `${target}.part`;
        await writeFile(temp, bytes);
        await rename(temp, target);
        written.push(target);
        took.push(c.id);
        note(job, `wrote ${title} #${padNumber(c.number)} (${(bytes.length / 1048576).toFixed(1)} MB)`);
      } catch (e) {
        note(job, `chapter ${c.number} failed: ${e.message}`);
      }
    }

    if (RECLAIM && took.length) {
      await forget(SUWAYOMI, took).catch((e) => note(job, `could not reclaim: ${e.message}`));
    }
  }

  return { written, title: info.title, partial: written.length < missing.length };
}

let syncing = false;

async function syncAll(job) {
  if (syncing) { note(job, "a sync is already running"); return; }
  syncing = true;
  try {
    const refs = await readLines(LIBRARY_FILE);
    note(job, `${refs.length} series in the library`);
    for (const ref of refs) {
      try {
        await syncSeries(ref, job);
      } catch (e) {
        note(job, `${ref} failed: ${e.message}`);
      }
    }
    note(job, "sync finished");
  } finally {
    syncing = false;
  }
}

// ------------------------------------------------------------ follow

async function runFollow(job, parsed) {
  const existing = await readLines(LIBRARY_FILE);
  job.alreadyInLibrary = existing.includes(parsed.ref);

  let info = null;
  try {
    await refresh(SUWAYOMI, parsed.mangaId).catch(() => {});
    info = await details(SUWAYOMI, parsed.mangaId);
    job.title = info.title;
  } catch (e) {
    throw new SuwayomiError(`could not read that series: ${e.message}`);
  }

  if (!job.alreadyInLibrary) {
    await appendLine(LIBRARY_FILE, parsed.ref, info.title);
    note(job, `added ${info.title} to the library`);
  } else {
    note(job, `${info.title} was already in the library`);
  }

  // Pull it now rather than at the next scheduled sync. Chapters are
  // written oldest first, so chapter one is on the shelf within
  // seconds of this being tapped even on a four-hundred-chapter
  // series — the rest arrives behind you while you read.
  const result = await syncSeries(parsed.ref, job);
  job.files = result.written;
  job.partial = Boolean(result.partial);
  if (job.partial) {
    job.warning = "Some chapters are still coming; they will arrive on the next sync.";
  }
}

// ------------------------------------------------------------ routes

const server = createServer(async (req, res) => {
  let pathname;
  try {
    pathname = new URL(req.url, "http://localhost").pathname;
  } catch {
    return send(res, 400, { error: "bad request" });
  }
  // Mounted at /manga behind Caddy, and reachable bare when it is not.
  if (pathname.startsWith("/manga")) pathname = pathname.slice(6) || "/";
  const url = new URL(req.url, "http://localhost");

  if (pathname === "/healthz") {
    return send(res, 200, { ok: true, suwayomi: SUWAYOMI.baseUrl });
  }

  if (!authorized(req)) {
    res.writeHead(401, { "www-authenticate": 'Basic realm="Shelf manga"' });
    return res.end();
  }

  try {
    if (req.method === "GET" && pathname === "/plugins") {
      const lang = url.searchParams.get("lang") || "";
      const all = await sources(SUWAYOMI);
      const list = lang
        ? all.filter((s) => (s.lang || "").toLowerCase() === lang.toLowerCase() || s.lang === "all")
        : all;
      return send(res, 200, {
        lang: lang || null,
        count: list.length,
        shortlist: await readLines(SOURCES_FILE),
        plugins: list,
      });
    }

    // GET /cover?source=<id>&manga=<id>
    //
    // Covers come through here rather than straight off Suwayomi,
    // because the phone cannot reach Suwayomi: this service dials it
    // on a private network, and a row whose cover points there is a
    // grey box. One origin, one credential, one place the bytes come
    // from — the same reason Caddy fronts everything else.
    if (req.method === "GET" && pathname === "/cover") {
      const mangaId = Number(url.searchParams.get("manga"));
      if (!Number.isFinite(mangaId)) throw new SuwayomiError("manga is required");
      const { type, bytes } = await thumbnail(SUWAYOMI, mangaId);
      res.writeHead(200, {
        "content-type": type,
        "content-length": bytes.length,
        // Covers do not change, and a search puts a few hundred of
        // them on screen at once.
        "cache-control": "public, max-age=86400",
      });
      return res.end(bytes);
    }

    // GET /asset?path=/api/...
    //
    // Extension icons. Narrow on purpose — see `asset` in the engine
    // for why an open proxy here would be a door into the rest of the
    // private network.
    if (req.method === "GET" && pathname === "/asset") {
      const path = url.searchParams.get("path") || "";
      const { type, bytes } = await asset(SUWAYOMI, path);
      res.writeHead(200, {
        "content-type": type,
        "content-length": bytes.length,
        "cache-control": "public, max-age=86400",
      });
      return res.end(bytes);
    }

    if (req.method === "GET" && pathname === "/library") {
      return send(res, 200, { entries: await readLines(LIBRARY_FILE) });
    }

    if (req.method === "GET" && pathname === "/sync") {
      const job = newJob("sync");
      finish(job, syncAll(job));
      return send(res, 202, publicJob(job));
    }

    if (req.method === "POST" && pathname === "/search") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const q = String(body.q || "").trim();
      if (!q) return send(res, 400, { error: "q is required" });
      const limit = Math.min(Math.max(Number(body.limit) || 5, 1), 20);
      const { list, scope } = await resolveSources({
        plugins: body.plugins,
        all: !!body.all,
        lang: body.lang ? String(body.lang) : "en",
      });
      if (!list.length) return send(res, 503, { error: "no sources available" });

      const job = newJob("search", {
        query: q, scope, results: [], total: list.length, searched: 0, failed: 0,
      });
      finish(job, runSearch(job, { q, list, limit }));
      return send(res, 202, publicJob(job));
    }

    if (req.method === "POST" && pathname === "/follow") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const parsed = parseRef(body.ref);
      if (!parsed) {
        return send(res, 400, { error: "ref must be 'sourceId:mangaId'" });
      }
      const job = newJob("follow", { ref: parsed.ref, files: [], partial: false, warning: null });
      finish(job, runFollow(job, parsed));
      return send(res, 202, publicJob(job));
    }

    if (pathname === "/extensions") {
      if (req.method === "GET") {
        return send(res, 200, { extensions: await extensions(SUWAYOMI) });
      }
      if (req.method === "POST") {
        // Re-reading the repositories takes a while on a cold server,
        // so it is a job like everything else slow here.
        const job = newJob("extensions");
        finish(job, refreshExtensions(SUWAYOMI).then(() => note(job, "repositories re-read")));
        return send(res, 202, publicJob(job));
      }
    }

    const extMatch = pathname.match(/^\/extensions\/(.+)$/);
    if (req.method === "POST" && extMatch) {
      const body = JSON.parse((await readBody(req)) || "{}");
      const action = String(body.action || "");
      const pkgName = decodeURIComponent(extMatch[1]);
      // Installing an extension is Suwayomi downloading and loading
      // somebody's code. It takes real time and it is worth watching,
      // so it is a job rather than a request that quietly hangs.
      const job = newJob("extensions", { ref: pkgName });
      finish(job, setExtension(SUWAYOMI, pkgName, action).then(() => note(job, `${action} ${pkgName}`)));
      return send(res, 202, publicJob(job));
    }

    const jobMatch = pathname.match(/^\/(search|jobs)\/([0-9a-f-]{36})$/);
    if (req.method === "GET" && jobMatch) {
      const job = jobs.get(jobMatch[2]);
      if (!job) return send(res, 404, { error: "no such job" });
      return send(res, 200, publicJob(job));
    }

    return send(res, 404, { error: "not found" });
  } catch (e) {
    return send(res, 500, { error: String(e?.message || e) });
  }
});

// ------------------------------------------------------------- start

await mkdir(SHELF_DIR, { recursive: true });

if (SYNC_INTERVAL_HOURS > 0) {
  setInterval(() => {
    const job = newJob("sync");
    finish(job, syncAll(job));
  }, SYNC_INTERVAL_HOURS * 3600 * 1000).unref();
}

server.listen(PORT, HOST, async () => {
  console.log(`manga shim on http://${HOST}:${PORT}`);
  console.log(`  suwayomi: ${SUWAYOMI.baseUrl}`);
  console.log(`  library:  ${LIBRARY_FILE}`);
  console.log(`  shelf:    ${SHELF_DIR}`);
  console.log(`  auth:     ${PASSWORD ? "basic" : "NONE"}`);
  console.log(`  sync:     ${SYNC_INTERVAL_HOURS > 0 ? `every ${SYNC_INTERVAL_HOURS}h` : "manual only"}`);
  const reachable = await probe(SUWAYOMI);
  console.log(`  upstream: ${reachable ? "reachable" : "NOT REACHABLE — nothing will work until it is"}`);
});
