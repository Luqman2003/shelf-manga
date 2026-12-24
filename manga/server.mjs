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
//   GET  /                                               -> the web page
//   GET  /healthz
//   GET  /plugins?lang=English
//   POST /search   {q, lang?, plugins?[], all?, limit?}  -> {jobId}
//   GET  /search/:jobId                                  -> partial results
//   POST /follow   {ref}                                 -> {jobId}
//   GET  /jobs/:jobId
//   GET  /jobs                          follows and syncs, newest first
//   GET  /details?ref=
//   GET  /library
//   POST /unfollow {ref}                keeps the chapters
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
import {
  mkdir, readFile, writeFile, rename, access, readdir, rmdir,
} from "node:fs/promises";
import { join, dirname, basename } from "node:path";

import {
  probe, sources, searchSource, details, refresh,
  chapters, enqueue, archive, forget, SuwayomiError,
  extensions, setExtension, refreshExtensions, thumbnail, asset, dequeue,
} from "./suwayomi.mjs";
import { rebuild } from "./archive.mjs";
import { isForeign, sendFont, sendPage } from "./page.mjs";
import { pickSources, rank, reason, searchable } from "./search.mjs";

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
const POLL_MS = Number(process.env.MANGA_POLL_SECONDS || 2) * 1000;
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
// What changes inside an archive — the cover and the edition stamp —
// is in archive.mjs.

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

/// What each line was labelled with, after its `#`, for the web page:
/// a ref alone says little to a person.
async function readTitles(file) {
  const raw = await readFile(file, "utf8").catch(() => "");
  const titles = {};
  for (const line of raw.split("\n")) {
    const [ref, ...label] = line.split("#");
    if (ref.trim() && label.join("#").trim()) titles[ref.trim()] = label.join("#").trim();
  }
  return titles;
}

/// Edits to these files take turns. Each one reads the file and writes it
/// back, so two at once would leave only the second one's line: five
/// series added together would be one series followed.
let editing = Promise.resolve();
function inTurn(edit) {
  const mine = editing.then(edit);
  editing = mine.catch(() => {});
  return mine;
}

const appendLine = (...args) => inTurn(() => appendLineNow(...args));
const removeLine = (...args) => inTurn(() => removeLineNow(...args));

async function appendLineNow(file, line, comment) {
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

/// Take a series out of the file, and nothing else out of it.
async function removeLineNow(file, ref) {
  const raw = await readFile(file, "utf8").catch(() => "");
  const lines = raw.split("\n");
  const kept = lines.filter((l) => l.replace(/#.*$/, "").trim() !== ref);
  if (kept.length === lines.length) return false;
  await writeFile(file, kept.join("\n"));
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

/// The follow already running for this ref, if there is one. Adding
/// twice joins it: two at once would write the same files.
function runningFollow(ref) {
  return [...jobs.values()].find((j) => j.type === "follow" && j.ref === ref && j.state === "running");
}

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
      job.error = explain(e);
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
      // How many a search of everything would ask, and how each one
      // this search asked is getting on.
      available: job.available, sources: job.sources,
      results: job.results,
    };
  }
  return {
    ...base,
    ref: job.ref ?? null,
    title: job.title ?? null,
    alreadyInLibrary: !!job.alreadyInLibrary,
    // Chapters fetched so far, of how many. Null until that is known.
    done: job.done ?? null,
    total: job.total ?? null,
    startedAt: job.startedAt,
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
  const available = searchable(everything).length;

  if (Array.isArray(plugins) && plugins.length) {
    return { list: plugins.map((id) => byId.get(String(id))).filter(Boolean), scope: "chosen", available };
  }
  if (all) return { list: searchable(everything), scope: "all", available };

  const shortlist = await readLines(SOURCES_FILE);
  const picked = shortlist.map((id) => byId.get(id)).filter(Boolean);
  if (picked.length) return { list: picked, scope: "shortlist", available };

  // No shortlist: every extension somebody installed. See `pickSources`
  // for what the language does and does not decide.
  const list = pickSources(everything, lang);
  return { list, scope: list.length === available ? "all" : `lang:${lang}`, available };
}

/// A source that fails this fast did not time out. The first request
/// to a site often fails while the extension is still getting its
/// cookies, which is every search of one just installed, so it is
/// asked once more.
const RETRY_WITHIN_MS = 15_000;

async function askSource(source, q) {
  const started = Date.now();
  try {
    return await searchSource(SUWAYOMI, source, q);
  } catch (e) {
    if (Date.now() - started > RETRY_WITHIN_MS) throw e;
    await wait(1000);
    return searchSource(SUWAYOMI, source, q);
  }
}

async function runSearch(job, { q, list, limit }) {
  let next = 0;
  const worker = async () => {
    while (next < list.length) {
      const index = next++;
      const state = job.sources[index];
      state.state = "running";
      try {
        const found = rank(q, await askSource(list[index], q), limit);
        state.state = "done";
        state.count = found.length;
        job.results.push(...found);
        job.results.sort((a, b) => b.score - a.score);
        if (job.results.length > 300) job.results.length = 300;
      } catch (e) {
        state.state = "failed";
        state.error = reason(e);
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

/// Where a series goes: under its source, in a folder of its title.
function placeFor(info) {
  return {
    title: safeName(info.title),
    home: join(SHELF_DIR, safeName(info.sourceName || "Unknown source")),
  };
}

const folderNames = (title, mangaId) => [title, `${title} [${mangaId}]`];

/// How many chapters of this series are on the disk. Only looks.
async function chaptersOnDisk(info, parsed) {
  const { title, home } = placeFor(info);
  for (const name of folderNames(title, parsed.mangaId)) {
    const folder = join(home, name);
    if ((await claimedBy(folder)) !== parsed.ref) continue;
    const files = await readdir(folder).catch(() => []);
    return files.filter((f) => f.endsWith(".cbz")).length;
  }
  return 0;
}

/// Where this ref's chapters belong, claiming the folder if it is
/// free. Returns the path; the caller creates it.
async function claimFolder(home, title, parsed, job, label) {
  const ref = parsed.ref;
  const candidates = folderNames(title, parsed.mangaId);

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
///
/// One at a time for each series: a follow and the daily sync can meet
/// on the same one, and both would write the same files.
async function syncSeries(ref, job) {
  if (fetching.has(ref)) {
    note(job, `${ref} is already being fetched`);
    return { written: [], partial: true };
  }
  fetching.add(ref);
  try {
    return await fetchSeries(ref, job);
  } finally {
    fetching.delete(ref);
    stopped.delete(ref);
  }
}

const fetching = new Set();

/// Series somebody stopped following while they were still arriving.
const stopped = new Set();

async function fetchSeries(ref, job) {
  const parsed = parseRef(ref);
  if (!parsed) { note(job, `skipping unreadable line: ${ref}`); return { written: [] }; }

  await refresh(SUWAYOMI, parsed.mangaId).catch(() => {});
  const info = await details(SUWAYOMI, parsed.mangaId);
  const { title, home } = placeFor(info);
  if (job) { job.title = info.title; job.done = null; job.total = null; }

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
  const source = basename(home);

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
    if (await exists(target)) present.push({ c, target });
    else missing.push(c);
  }

  // What every chapter of this series should look like inside: the
  // first one carries the cover and none of the others do, and every
  // one is stamped with this ref. A lead chapter whose cover could not
  // be fetched keeps whatever it has rather than losing a good one.
  const shapeFor = (c) => {
    const lead = pathFor(c) === leadPath;
    return {
      cover: lead ? (cover ?? undefined) : null,
      ref: parsed.ref,
      series: info.title,
      number: c.number,
    };
  };

  // Bring the files already on disk into line. Local work only — no
  // network and no re-download — and a file already in the right state
  // is rewritten not at all, so this costs one read per chapter.
  if (present.length) {
    let rewritten = 0;
    for (const { c, target } of present) {
      try {
        const rebuilt = rebuild(await readFile(target), shapeFor(c));
        if (!rebuilt) continue;
        const temp = `${target}.part`;
        await writeFile(temp, rebuilt);
        await rename(temp, target);
        rewritten += 1;
      } catch (e) {
        note(job, `could not rewrite ${basename(target)}: ${e.message}`);
      }
    }
    if (rewritten) note(job, `${info.title}: brought ${rewritten} chapter(s) up to date (cover, edition stamp)`);
  }
  if (!missing.length) {
    note(job, `${info.title}: already complete`);
    return { written: [], title: info.title };
  }
  note(job, `${info.title}: ${missing.length} to fetch`);
  if (job) { job.done = 0; job.total = missing.length; }

  const written = [];
  for (let i = 0; i < missing.length && !stopped.has(ref); i += BATCH) {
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
    while (ready.size < batch.length && Date.now() < deadline && !stopped.has(ref)) {
      await wait(POLL_MS);
      const fresh = await chapters(SUWAYOMI, parsed.mangaId).catch(() => null);
      if (!fresh) continue;
      const have = new Set(fresh.filter((c) => c.isDownloaded).map((c) => c.id));
      ready = new Set(batch.filter((c) => have.has(c.id)).map((c) => c.id));
    }

    if (stopped.has(ref)) {
      await dequeue(SUWAYOMI, needed).catch(() => {});
      note(job, `${info.title}: stopped`);
      break;
    }

    const took = [];
    for (const c of batch) {
      if (!ready.has(c.id)) {
        note(job, `chapter ${c.number} did not arrive in time; leaving it for next sync`);
        continue;
      }
      try {
        let bytes = await archive(SUWAYOMI, c.id);
        // The cover on the first chapter only (see `coverBearer`), and
        // the edition stamp on all of them.
        try {
          bytes = rebuild(bytes, shapeFor(c)) ?? bytes;
        } catch (e) {
          // A chapter as it came beats no chapter. The next sync's pass
          // over the files on disk tries again.
          note(job, `chapter ${c.number}: kept as it came (${e.message})`);
        }
        const target = pathFor(c);
        // Written beside and renamed: a half-written CBZ that the
        // catalog picks up mid-copy is a broken book on somebody's
        // shelf, and rename is the only atomic step available.
        const temp = `${target}.part`;
        await writeFile(temp, bytes);
        await rename(temp, target);
        written.push(target);
        if (job) job.done = written.length;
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

  const halted = stopped.has(ref);
  return { written, title: info.title, stopped: halted, partial: !halted && written.length < missing.length };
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
        const { written } = await syncSeries(ref, job);
        job.files.push(...written);
      } catch (e) {
        job.partial = true;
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

  // Changed their mind while the site was still answering.
  if (stopped.delete(parsed.ref)) return;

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
  if (result.stopped) {
    job.warning = "Stopped. The chapters already fetched stay on your server.";
  } else if (job.partial) {
    job.warning = "Some chapters are still coming; they will arrive on the next sync.";
  }
}

/// What somebody follows, as a page can show it. Everything here is
/// already on this server, so no site is asked.
async function libraryItems() {
  const refs = await readLines(LIBRARY_FILE);
  const titles = await readTitles(LIBRARY_FILE);
  return Promise.all(refs.map(async (ref) => {
    const item = { ref, title: titles[ref] ?? ref, source: null, cover: null, chapters: null, total: null };
    const parsed = parseRef(ref);
    if (!parsed) return item;
    try {
      const info = await details(SUWAYOMI, parsed.mangaId);
      return {
        ref, title: info.title, source: info.sourceName, cover: info.publicCover,
        chapters: await chaptersOnDisk(info, parsed), total: info.chapterCount,
      };
    } catch {
      // Suwayomi is away or has forgotten it. The line is still followed.
      return item;
    }
  }));
}

/// One series, read from its site, for deciding before adding it.
async function describe(parsed) {
  await refresh(SUWAYOMI, parsed.mangaId).catch(() => {});
  const info = await details(SUWAYOMI, parsed.mangaId);
  return {
    ref: parsed.ref,
    title: info.title,
    source: info.sourceName,
    author: info.author,
    status: info.status && info.status !== "UNKNOWN" ? info.status.toLowerCase().replaceAll("_", " ") : null,
    summary: info.summary,
    genres: info.genres,
    cover: info.publicCover,
    chapters: info.chapterCount,
  };
}

/// Suwayomi being away is the one failure everything here shares, and
/// "fetch failed" tells nobody that.
function explain(e) {
  if (e instanceof TypeError && e.message === "fetch failed") {
    return "Suwayomi, which reads the manga sites for this server, isn’t answering. Check that it is running.";
  }
  return String(e?.message || e);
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

  if (req.method === "GET" && pathname === "/") return sendPage(res, "manga");
  if (req.method === "GET" && pathname === "/Manrope.ttf") return sendFont(res);
  if (isForeign(req, SUWAYOMI.publicBase)) return send(res, 403, { error: "not from another website" });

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
      return send(res, 200, {
        entries: await readLines(LIBRARY_FILE),
        titles: await readTitles(LIBRARY_FILE),
        items: await libraryItems(),
      });
    }

    if (req.method === "GET" && pathname === "/details") {
      const parsed = parseRef(url.searchParams.get("ref"));
      if (!parsed) return send(res, 400, { error: "ref must be 'sourceId:mangaId'" });
      return send(res, 200, await describe(parsed));
    }

    if (req.method === "GET" && pathname === "/jobs") {
      const list = [...jobs.values()].filter((j) => j.type === "follow" || j.type === "sync");
      // Asked for every second or two while something runs, so without
      // the parts that can be hundreds of lines.
      const jobsNow = list.reverse().map((j) => ({
        ...publicJob(j), log: undefined, files: undefined, fetched: j.files?.length ?? 0,
      }));
      return send(res, 200, { jobs: jobsNow });
    }

    if (req.method === "POST" && pathname === "/unfollow") {
      const parsed = parseRef(JSON.parse((await readBody(req)) || "{}").ref);
      if (!parsed) return send(res, 400, { error: "ref must be 'sourceId:mangaId'" });
      const removed = await removeLine(LIBRARY_FILE, parsed.ref);
      if (fetching.has(parsed.ref) || runningFollow(parsed.ref)) stopped.add(parsed.ref);
      return send(res, 200, { ref: parsed.ref, removed });
    }

    if ((req.method === "GET" || req.method === "POST") && pathname === "/sync") {
      const running = [...jobs.values()].find((j) => j.type === "sync" && j.state === "running");
      if (running) return send(res, 202, publicJob(running));
      const job = newJob("sync", { files: [] });
      finish(job, syncAll(job));
      return send(res, 202, publicJob(job));
    }

    if (req.method === "POST" && pathname === "/search") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const q = String(body.q || "").trim();
      if (!q) return send(res, 400, { error: "q is required" });
      const limit = Math.min(Math.max(Number(body.limit) || 5, 1), 20);
      const { list, scope, available } = await resolveSources({
        plugins: body.plugins,
        all: !!body.all,
        lang: body.lang ? String(body.lang) : "en",
      });
      if (!list.length) {
        return send(res, 503, { error: "There is nothing to search yet. Install an extension first." });
      }

      const job = newJob("search", {
        query: q, scope, available, results: [], total: list.length, searched: 0, failed: 0,
        sources: list.map((s) => ({ id: s.id, name: s.name, state: "waiting", count: 0, error: null })),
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
      const running = runningFollow(parsed.ref);
      if (running) {
        // Stopped and added again before the first one had wound down.
        if (stopped.delete(parsed.ref)) await appendLine(LIBRARY_FILE, parsed.ref, running.title);
        return send(res, 202, publicJob(running));
      }
      const title = String(body.title ?? "").slice(0, 200) || null;
      const job = newJob("follow", { ref: parsed.ref, title, files: [], partial: false, warning: null });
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
    return send(res, 500, { error: explain(e) });
  }
});

// ------------------------------------------------------------- start

await mkdir(SHELF_DIR, { recursive: true });

if (SYNC_INTERVAL_HOURS > 0) {
  setInterval(() => {
    const job = newJob("sync", { files: [] });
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
