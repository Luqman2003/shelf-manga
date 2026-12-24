// A stand-in for Suwayomi, for the tests and for working on the page.
//
//   node fake-suwayomi.mjs        listens on 4567
//
// It answers the queries suwayomi.mjs sends, by what is in them, with
// made-up sites that misbehave the way real ones do. It fetches nothing.

import { createServer } from "node:http";
import { zipSync, strToU8 } from "fflate";

const TITLES = [
  "Don't Mind! Fruit Punch", "Punch Up", "Punch!", "The Punch Line", "Man of the Hour", "One Step at a Time",
  "One-Punch Man", "One-Punch Man (Color)", "Haikyuu!!", "Paper Lanterns", "Paper Lanterns: Side Stories",
  "The Lighthouse Keeper's Apprentice", "葬送のフリーレン",
];

const EXTENSIONS = [
  { pkg: "ext.en.first", name: "First Page", lang: "en", langs: ["en"], installed: true },
  { pkg: "ext.fr.lecture", name: "Lecture", lang: "fr", langs: ["fr"] },
  { pkg: "ext.all.tongues", name: "Many Tongues", lang: "all", langs: ["en", "fr", "ja", "es"] },
  // Fails the first time it is asked, as one does before it has cookies.
  { pkg: "ext.en.shy", name: "Shy Scans", lang: "en", langs: ["en"], shy: true },
  { pkg: "ext.en.down", name: "Down For Good", lang: "en", langs: ["en"], down: true },
  { pkg: "ext.en.adult", name: "After Dark", lang: "en", langs: ["en"], adult: true },
  { pkg: "ext.en.old", name: "Old Edition", lang: "en", langs: ["en"], installed: false, update: true },
  ...Array.from({ length: 60 }, (_, i) => ({ pkg: `ext.x${i}`, name: `Library ${i + 1}`, lang: ["en", "es", "id", "pt-BR"][i % 4], langs: [["en", "es", "id", "pt-BR"][i % 4]] })),
  // Its file was replaced since the list was read.
  { pkg: "ext.en.moved", name: "Moved On", lang: "en", langs: ["en"], stale: true },
  { pkg: "ext.en.gone", name: "Gone For Good", lang: "en", langs: ["en"], gone: true },
];

export function startFake({ port = 0, slow = 0, chapters = 7, installed } = {}) {
  const exts = EXTENSIONS.map((e) => ({ ...e, installed: installed ? installed.includes(e.pkg) : Boolean(e.installed) }));
  const mangas = new Map();   // id -> { title, source }
  const held = new Set();     // chapter ids it has "downloaded"
  const asked = [];           // [source id, query], for the tests to read
  let reads = 0;              // times the list of extensions was read again
  let offline = false;
  const pause = (ms) => new Promise((r) => setTimeout(r, ms * slow));

  const sources = () => exts.filter((e) => e.installed).flatMap((e) =>
    e.langs.map((lang, i) => ({ id: String(1000 + exts.indexOf(e) * 10 + i), displayName: `${e.name} (${lang.toUpperCase()})`, lang, extension: { pkgName: e.pkg }, e })));
  const mangaId = (source, title) => {
    for (const [id, m] of mangas) if (m.source.id === source.id && m.title === title) return id;
    mangas.set(mangas.size + 1, { title, source });
    return mangas.size;
  };
  const chaptersOf = (id) => Array.from({ length: chapters }, (_, i) => ({
    id: id * 1000 + i, sourceOrder: i + 1, name: `Chapter ${i + 1}`, chapterNumber: i + 1, isDownloaded: held.has(id * 1000 + i),
  }));

  async function answer(query, v) {
    if (query.includes("__type")) return { __type: { name: "x" } };
    if (query.includes("fetchSourceManga")) {
      const source = sources().find((s) => s.id === String(v.s));
      asked.push([source.displayName, v.q]);
      await pause(300 + (Number(source.id) % 7) * 250);
      if (source.e.down) throw new Error("java.net.UnknownHostException: down.example: No address associated with hostname");
      if (source.e.shy) { source.e.shy = false; throw new Error("HTTP error 403"); }
      const wanted = v.q.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
      const found = TITLES.filter((t) => wanted.some((w) => t.toLowerCase().includes(w)));
      return { fetchSourceManga: { mangas: found.map((title) => ({ id: mangaId(source, title), title, inLibrary: false, thumbnailUrl: "/thumb" })) } };
    }
    if (query.includes("fetchMangaAndChapters")) { await pause(500); return { fetchMangaAndChapters: { manga: { id: v.id } } }; }
    if (query.includes("enqueueChapterDownloads") && !query.includes("dequeue")) {
      v.ids.forEach((id, i) => setTimeout(() => held.add(id), slow * 400 * (i + 1)));
      return {};
    }
    if (query.includes("deleteDownloadedChapters")) { v.ids.forEach((id) => held.delete(id)); return {}; }
    if (query.includes("updateExtension")) {
      await pause(1500);
      const e = exts.find((x) => x.pkg === v.id);
      // As the real one does: no error, just nothing there.
      if (!e) return { updateExtension: { extension: null } };
      if ((e.stale || e.gone) && !query.includes("uninstall: true")) {
        throw new Error("Exception while fetching data (/updateExtension) : HTTP error 404\njava.lang.Exception: HTTP error 404\n\tat suwayomi.tachidesk.manga.impl.util.network.OkHttpKt$await$2$1.onResponse(OkHttp.kt:28)");
      }
      e.installed = !query.includes("uninstall: true");
      if (query.includes("update: true")) e.update = false;
      return { updateExtension: { extension: { pkgName: e.pkg, isInstalled: e.installed, hasUpdate: false } } };
    }
    if (query.includes("fetchExtensions")) {
      await pause(1500);
      if (offline) throw new Error("java.net.UnknownHostException: github.com");
      reads += 1;
      for (const e of exts) e.stale = false;
      return {};
    }
    if (query.includes("extensions {")) {
      return { extensions: { nodes: exts.map((e) => ({
        pkgName: e.pkg, name: e.name, lang: e.lang, versionName: "1.4.2", isInstalled: e.installed, hasUpdate: e.installed && Boolean(e.update),
        isObsolete: false, iconUrl: `/api/v1/extension/icon/${e.pkg}`, contentWarning: e.adult ? "NSFW" : "SAFE",
      })) } };
    }
    if (query.includes("sources {")) {
      return { sources: { nodes: [
        { id: "0", displayName: "Local source", lang: "localsourcelang", extension: { pkgName: "local" } },
        ...sources().map(({ e, ...s }) => s),
      ] } };
    }
    if (query.includes("manga(id: $id)")) {
      const m = mangas.get(v.id);
      if (!m) throw new Error("no such manga");
      const nodes = chaptersOf(v.id);
      return { manga: {
        id: v.id, title: m.title, author: "A. Writer", artist: null, status: "ONGOING",
        description: "The first line of a description.\n\nThen a [link](https://example.org/x) and **bold words**, as sites write them.",
        genre: ["Adventure", "Comedy"], thumbnailUrl: "/thumb", source: m.source, chapters: { totalCount: nodes.length, nodes },
      } };
    }
    return {};
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const chapter = url.pathname.match(/^\/api\/v1\/chapter\/(\d+)\/download/);
    if (chapter) {
      if (!held.has(Number(chapter[1]))) return res.writeHead(400).end();
      return res.writeHead(200).end(Buffer.from(zipSync({
        "001.jpg": strToU8("page"), "ComicInfo.xml": strToU8("<ComicInfo>\n  <Title>x</Title>\n</ComicInfo>"),
      })));
    }
    const thumb = url.pathname.match(/^\/api\/v1\/manga\/(\d+)\/thumbnail/);
    if (thumb) {
      const hue = (Number(thumb[1]) * 67) % 360;
      return res.writeHead(200, { "content-type": "image/svg+xml" }).end(
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 300"><rect width="200" height="300" fill="hsl(${hue} 45% 42%)"/><circle cx="130" cy="110" r="62" fill="hsl(${(hue + 40) % 360} 70% 72%)"/><path d="M0 300 90 170l50 60 30-30 30 40v60z" fill="hsl(${hue} 50% 22%)"/></svg>`);
    }
    if (req.method !== "POST") return res.writeHead(404).end();
    let body = "";
    for await (const c of req) body += c;
    const { query, variables } = JSON.parse(body);
    let out;
    try { out = { data: await answer(query, variables ?? {}) }; } catch (e) { out = { errors: [{ message: e.message }] }; }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () =>
    resolve({ url: `http://127.0.0.1:${server.address().port}`, asked, reads: () => reads, offline: (on) => { offline = on; }, pace: (n) => { slow = n; }, close: () => { server.close(); server.closeAllConnections(); } })));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { url } = await startFake({ port: Number(process.env.PORT || 4567), slow: 1, chapters: 24 });
  console.log(`fake suwayomi on ${url}`);
}
