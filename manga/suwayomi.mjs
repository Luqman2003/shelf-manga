// The Suwayomi end of shelf-manga.
//
// Everything that knows the word "GraphQL" lives in this file. The
// server above it asks for sources, results, chapters and bytes, and
// has no idea what is answering.
//
// Ported from shelf-server's `drivers/suwayomi.mjs`, now deleted and
// only in that repo's history, which was itself ported out of the iOS
// app. The traps in the comments were all found by running against a
// real server and none of them is guessable.

const ENDPOINT = "/api/graphql";

export class SuwayomiError extends Error {}

/// One GraphQL round trip.
///
/// GraphQL reports failure in the body with a 200, so the status code
/// alone never says whether this worked.
export async function gql(cfg, query, variables = {}, timeout = 120_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(new URL(ENDPOINT, cfg.baseUrl), {
      method: "POST",
      headers: { "content-type": "application/json", ...auth(cfg) },
      body: JSON.stringify({ query, variables }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = (await res.text().catch(() => "")).slice(0, 200);
      throw new SuwayomiError(`suwayomi answered ${res.status}${text ? `: ${text}` : ""}`);
    }
    const payload = await res.json();
    if (payload?.errors?.length) {
      throw new SuwayomiError(payload.errors[0].message ?? "the server refused that");
    }
    if (!payload?.data) throw new SuwayomiError("the server returned no data");
    return payload.data;
  } finally {
    clearTimeout(timer);
  }
}

function auth(cfg) {
  // Most installs run `server.authMode = NONE`, in which case there is
  // nothing to send and nothing for this service to keep.
  if (!cfg.username) return {};
  const raw = `${cfg.username}:${cfg.password ?? ""}`;
  return { authorization: `Basic ${Buffer.from(raw).toString("base64")}` };
}

/// Is there a Suwayomi at the other end of this URL?
export async function probe(cfg) {
  try {
    await gql(cfg, `{ __type(name: "FetchSourceMangaInput") { name } }`, {}, 15_000);
    return true;
  } catch {
    return false;
  }
}

/// Every extension source the server can reach, as the shim's
/// "plugins" — the same word shelf-novels uses, so the app's existing
/// Discover client does not have to learn a second vocabulary.
export async function sources(cfg) {
  const data = await gql(cfg, `{ sources { nodes { id displayName lang extension { pkgName } } } }`, {}, 30_000);
  return (data.sources?.nodes ?? []).map((s) => ({
    id: String(s.id),
    name: s.displayName ?? String(s.id),
    lang: s.lang ?? null,
    // One extension can be many sources, one for each language.
    extension: s.extension?.pkgName ?? null,
  }));
}

/// Where the PHONE should fetch a cover from.
///
/// Never Suwayomi's own address. This service dials it at a container
/// name on a private network; a cover pointed there is a grey box on
/// every row of every search, and nothing else looks broken, so it
/// takes a while to work out why. `cfg.publicBase` is the Shelf
/// origin the phone already holds a credential for.
/// Anything else on Suwayomi the phone needs to see — extension
/// icons, so far. Same rule as `coverURL`: built on the origin the
/// phone can reach, never on the one this service dials.
function assetURL(cfg, path) {
  const target = `manga/asset?path=${encodeURIComponent(path)}`;
  return cfg.publicBase ? new URL(target, cfg.publicBase).toString() : `/${target}`;
}

function coverURL(cfg, mangaId) {
  const path = `manga/cover?manga=${encodeURIComponent(mangaId)}`;
  return cfg.publicBase ? new URL(path, cfg.publicBase).toString() : `/${path}`;
}

const SEARCH = `
  mutation Search($s: LongString!, $q: String!) {
    fetchSourceManga(input: { source: $s, type: SEARCH, query: $q, page: 1 }) {
      mangas { id title inLibrary thumbnailUrl }
    }
  }`;

/// Search one source. The caller runs these in parallel and keeps
/// whatever comes back: sources are many, slow and uneven, and one
/// that fails costs the search nothing but its own results.
///
/// Everything the source answered, in its own order: ranking and
/// cutting are in search.mjs.
export async function searchSource(cfg, source, query) {
  const data = await gql(cfg, SEARCH, { s: source.id, q: query }, 90_000);
  const mangas = data.fetchSourceManga?.mangas ?? [];
  return mangas.map((m) => ({
    // `source:mangaId` — the line that goes into library.txt, and the
    // same shape of handle as shelf-novels' `plugin:path`.
    ref: `${source.id}:${m.id}`,
    plugin: source.id,
    source: source.name,
    lang: source.lang,
    name: m.title ?? "Untitled",
    path: String(m.id),
    // Deliberately NOT an absolute Suwayomi URL. This service dials
    // Suwayomi at a container name the phone cannot resolve, so a
    // cover addressed there is a grey box on every row. The shim
    // serves it instead, from the one origin the phone already has a
    // credential for. See `/cover` in server.mjs.
    cover: m.thumbnailUrl ? coverURL(cfg, m.id) : null,
    inLibrary: Boolean(m.inLibrary),
    score: 0,
  }));
}

export async function details(cfg, mangaId) {
  const data = await gql(
    cfg,
    `query S($id: Int!) {
      manga(id: $id) {
        id title author artist status description genre thumbnailUrl
        source { displayName lang }
        chapters { totalCount }
      }
    }`,
    { id: Number(mangaId) }
  );
  const manga = data.manga;
  if (!manga) throw new SuwayomiError("no such series");
  return {
    id: manga.id,
    title: manga.title ?? "Untitled",
    author: manga.author || null,
    artist: manga.artist || null,
    status: manga.status ?? null,
    summary: manga.description || null,
    genres: manga.genre ?? [],
    cover: manga.thumbnailUrl ? new URL(manga.thumbnailUrl, cfg.baseUrl).toString() : null,
    sourceName: manga.source?.displayName ?? null,
    sourceLanguage: manga.source?.lang ?? null,
    chapterCount: manga.chapters?.totalCount ?? null,
    // The one a phone or a browser can load, unlike `cover`.
    publicCover: manga.thumbnailUrl ? coverURL(cfg, manga.id) : null,
  };
}

/// A series found by searching is a stub — title and cover and nothing
/// else — until somebody asks. Without this a freshly followed series
/// looks like it has no chapters, when really nobody had ever looked.
export async function refresh(cfg, mangaId) {
  await gql(
    cfg,
    `mutation R($id: Int!) {
      fetchMangaAndChapters(input: { id: $id, fetchManga: true, fetchChapters: true }) {
        manga { id }
      }
    }`,
    { id: Number(mangaId) }
  );
}

/// Every chapter, in one request.
///
/// All of them deliberately. Suwayomi's own OPDS feed pages at a
/// hundred, newest first, which is how a 276-chapter series once
/// reached a shelf with 200 of them starting at chapter 77.
export async function chapters(cfg, mangaId) {
  const data = await gql(
    cfg,
    `query C($id: Int!) {
      manga(id: $id) {
        chapters { nodes {
          id sourceOrder name chapterNumber scanlator uploadDate isDownloaded
        } }
      }
    }`,
    { id: Number(mangaId) }
  );
  return (data.manga?.chapters?.nodes ?? [])
    .map((n) => ({
      id: n.id,
      // Where it sits in the series. Suwayomi's OPDS feed addresses
      // chapters by THIS and not by `id`, which is the nastiest trap
      // here: for the first series you ever add the two coincide, so
      // confusing them works perfectly on the thing you tested with
      // and fetches the wrong chapter of everything else. Nothing in
      // this file addresses a chapter by anything but `id`.
      position: n.sourceOrder,
      name: n.name ?? "",
      number: typeof n.chapterNumber === "number" ? n.chapterNumber : n.sourceOrder,
      scanlator: n.scanlator || null,
      uploadedAt: n.uploadDate ?? null,
      isDownloaded: Boolean(n.isDownloaded),
    }))
    // Oldest first, because that is reading order and because the
    // sync writes in this order: chapter one should land while you are
    // still looking at the screen, not after four hundred megabytes.
    .sort((a, b) => a.position - b.position);
}

/// Ask Suwayomi to fetch these chapters from the source.
///
/// Required before the archive endpoint will answer. `/download`
/// returns 400 for a chapter the server has not already pulled —
/// checked against a live server, and the reason this service cannot
/// simply stream straight through.
export async function enqueue(cfg, chapterIds) {
  if (!chapterIds.length) return;
  await gql(
    cfg,
    `mutation D($ids: [Int!]!) {
      enqueueChapterDownloads(input: { ids: $ids }) { clientMutationId }
    }`,
    { ids: chapterIds.map(Number) }
  );
  // The downloader is idle on a fresh server and an enqueue alone does
  // not start it, so a first sync would otherwise wait forever.
  await gql(cfg, `mutation { startDownloader(input: {}) { clientMutationId } }`).catch(() => {});
}

/// Take chapters back out of the queue, for a series somebody stopped
/// following while it was still arriving.
export async function dequeue(cfg, chapterIds) {
  if (!chapterIds.length) return;
  await gql(
    cfg,
    `mutation Q($ids: [Int!]!) {
      dequeueChapterDownloads(input: { ids: $ids }) { clientMutationId }
    }`,
    { ids: chapterIds.map(Number) }
  );
}

/// Which of these chapters Suwayomi now holds.
export async function downloadedSet(cfg, mangaId) {
  const list = await chapters(cfg, mangaId);
  return new Set(list.filter((c) => c.isDownloaded).map((c) => c.id));
}

/// One manga's thumbnail, as bytes, with the type it came as.
///
/// Proxied rather than redirected: a redirect would send the phone to
/// an address only this container can resolve, which is the same bug
/// in a different hat.
export async function thumbnail(cfg, mangaId) {
  const url = new URL(`/api/v1/manga/${Number(mangaId)}/thumbnail`, cfg.baseUrl);
  const res = await fetch(url, { headers: auth(cfg) });
  if (!res.ok) throw new SuwayomiError(`no thumbnail for ${mangaId} (${res.status})`);
  return {
    type: res.headers.get("content-type") || "image/jpeg",
    bytes: Buffer.from(await res.arrayBuffer()),
  };
}

/// One of Suwayomi's own assets, as bytes.
///
/// Only paths under `/api/`, and only ones this service built itself:
/// a proxy that will fetch whatever it is handed is a way into every
/// other service on the same private network.
export async function asset(cfg, path) {
  if (!path.startsWith("/api/")) throw new SuwayomiError("not an asset path");
  const res = await fetch(new URL(path, cfg.baseUrl), { headers: auth(cfg) });
  if (!res.ok) throw new SuwayomiError(`no asset at ${path} (${res.status})`);
  return {
    type: res.headers.get("content-type") || "application/octet-stream",
    bytes: Buffer.from(await res.arrayBuffer()),
  };
}

/// The chapter as a CBZ, exactly as Suwayomi builds it.
///
/// Worth knowing what is inside, because it is what makes this whole
/// design work: the archive carries a `ComicInfo.xml` with Series,
/// Number, Title, Summary and Writer, which is what lets the catalog
/// group four hundred files into one series on the shelf.
export async function archive(cfg, chapterId) {
  const url = new URL(`/api/v1/chapter/${Number(chapterId)}/download?markAsRead=false`, cfg.baseUrl);
  const res = await fetch(url, { headers: auth(cfg) });
  if (!res.ok) {
    throw new SuwayomiError(`chapter ${chapterId} would not export (${res.status})`);
  }
  return Buffer.from(await res.arrayBuffer());
}

/// Give the space back.
///
/// Once the archive is in the catalog, Suwayomi's own copy is a second
/// copy of the same bytes. Keeping both doubles a library that is
/// already the largest thing on the disk.
export async function forget(cfg, chapterIds) {
  if (!chapterIds.length) return;
  await gql(
    cfg,
    `mutation F($ids: [Int!]!) {
      deleteDownloadedChapters(input: { ids: $ids }) { clientMutationId }
    }`,
    { ids: chapterIds.map(Number) }
  );
}

// ------------------------------------------------------- extensions
//
// Suwayomi only searches the extensions it has installed, and a fresh
// one has none. So a server that nobody has ever set up answers every
// search with nothing, correctly and uselessly — which makes this the
// first thing a new install needs, not an advanced feature.

/// How this Suwayomi says an extension is for adults. The field was
/// renamed, and GraphQL refuses a whole query over one unknown name, so
/// the first answer is remembered and the last resort is not knowing.
const ADULT_FIELDS = ["contentWarning", "isNsfw", ""];
let adultField = 0;

export async function extensions(cfg) {
  let data;
  for (;;) {
    try {
      data = await gql(
        cfg,
        `{ extensions { nodes {
            pkgName name lang versionName isInstalled hasUpdate isObsolete iconUrl
            ${ADULT_FIELDS[adultField]}
        } } }`,
        {},
        60_000
      );
      break;
    } catch (e) {
      const unknownField = e instanceof SuwayomiError && /undefined|validation|unknown/i.test(e.message);
      if (!unknownField || adultField === ADULT_FIELDS.length - 1) throw e;
      adultField += 1;
    }
  }
  return (data.extensions?.nodes ?? []).map((node) => ({
    pkgName: node.pkgName,
    name: node.name,
    language: node.lang ?? "",
    version: node.versionName ?? "",
    isInstalled: Boolean(node.isInstalled),
    hasUpdate: Boolean(node.hasUpdate),
    isObsolete: Boolean(node.isObsolete),
    ...(adultField < 2 && { isNsfw: node.contentWarning === "NSFW" || node.isNsfw === true }),
    // Through this service, for the same reason covers are: the icon
    // lives at an address only this container can resolve.
    icon: node.iconUrl ? assetURL(cfg, node.iconUrl) : null,
  }));
}

/// Suwayomi passes on what the download said, a Java stack trace after it.
const isGone = (e) => e instanceof SuwayomiError && /HTTP error 404\b/.test(e.message);

/// Install, remove or update one extension.
///
/// This asks another machine to install software. Worth noticing every
/// time it is read, which is why the action is spelled out rather than
/// hidden behind a boolean.
export async function setExtension(cfg, pkgName, action) {
  const patch = { install: "install: true", uninstall: "uninstall: true", update: "update: true" }[action];
  if (!patch) throw new SuwayomiError(`unknown extension action: ${action}`);
  const ask = () => gql(
    cfg,
    `mutation E($id: String!) {
      updateExtension(input: { id: $id, patch: { ${patch} } }) {
        extension { pkgName isInstalled hasUpdate }
      }
    }`,
    { id: pkgName },
    180_000
  );
  let data;
  try {
    data = await ask();
  } catch (e) {
    if (!isGone(e)) throw e;
    // A repository deletes an extension's file when it puts out the next
    // version, and Suwayomi goes on asking for the one it read about.
    try {
      await refreshExtensions(cfg);
    } catch {
      throw new SuwayomiError("your server’s list of extensions is old, and it couldn’t get a new one. Try again in a few minutes.");
    }
    try {
      data = await ask();
    } catch (again) {
      if (!isGone(again)) throw again;
      throw new SuwayomiError("its download is missing, even in the newest list. Try again tomorrow, or choose another extension.");
    }
  }
  // Suwayomi does not call either of these an error: it answers with no
  // extension for one it does not know, and with the extension as it was
  // when the download failed.
  const now = data.updateExtension?.extension;
  if (!now && action !== "uninstall") {
    throw new SuwayomiError("your server doesn’t know that extension. Check for updates to the list, then try again.");
  }
  if (now && now.isInstalled !== (action !== "uninstall")) {
    throw new SuwayomiError(`Suwayomi could not ${action} it. Try again in a minute.`);
  }
}

/// Re-read the repositories, so newly published extensions appear.
export async function refreshExtensions(cfg) {
  await gql(cfg, `mutation { fetchExtensions(input: {}) { clientMutationId } }`, {}, 180_000);
}
