# shelf-manga

Searches the Tachiyomi extensions through [Suwayomi](https://github.com/Suwayomi/Suwayomi-Server), pulls what you follow, and writes each chapter as a CBZ into the folder your Shelf catalog already serves.

It is the manga twin of [shelf-novels](https://github.com/Luqman2003/shelf-novels), and on purpose it is the *same shape*: the same routes, the same job model, the same result fields. The app already speaks that, so manga shows up in Discover without the app learning a second vocabulary — and shows up on the shelf as ordinary catalog entries, without the app learning what a manga server is.

```
GET  /healthz
GET  /plugins?lang=en
POST /search   {q, lang?, plugins?[], all?, limit?}  -> {jobId}
GET  /search/:jobId                                  -> partial results
POST /follow   {ref}                                 -> {jobId}
POST /unfollow {ref}                                 -> what is on the shelf stays
GET  /details?ref=                                   -> summary, author, chapter count
GET  /jobs                                           -> every follow and sync
GET  /jobs/:jobId
GET  /library
GET  /sync                                           -> {jobId}
```

A `ref` is `sourceId:mangaId`, the manga equivalent of the novel shim's `plugin:path`. It is one line in `manga-library.txt`, which is the source of truth and is meant to be edited by hand too.

## Why files instead of streaming

This is a self-hosted library. The point is that the thing is **on your disk**, in a format anything can open, with its metadata inside it — so it survives this service, Suwayomi, and the source going away.

It also collapses two stacks into one. A CBZ in the catalog is the same kind of object as an EPUB in the catalog: same shelf, same identity, same offline story, same reader entry point. The alternative — streaming pages live from a manga server — means a second library model, a second progress model and a second discovery path living beside the first.

Suwayomi's CBZ carries a `ComicInfo.xml`:

```xml
<Series>Kagurabachi</Series>
<Number>1</Number>
<Title>#001 - Chapter 1: Mission</Title>
<Writer>Takeru Hokazono</Writer>
```

which is what lets the catalog file four hundred files under one series instead of listing four hundred books.

## The folder is the identity

Chapters land at `books/manga/<source>/<series>/<series> #0001.cbz`, and the source half is not decoration.

A series title is not an identity. Two extensions both carry Black Clover; an aggregator carries it once per scanlation group. Flat, those copies' chapter files have identical names, so the second source silently overwrites the first and you end up with one series' worth of files holding two translations under one set of chapter numbers.

It is also the only thing a catalog passes on about where a file came from. OPDS has no field for it and OPDShelf adds none — but every entry carries the file's path, so a reader can take the source back out of the folder and keep the two copies apart on the shelf. Shelf does exactly that.

A series pulled before this layout existed is **moved** on the next sync, not re-fetched.

### Two entries, one title

`<source>/<series>` stops two *extensions* colliding, not two entries from the same extension — which an aggregator has, one per scanlation group, under the same title to the character. Their chapter files are named identically, so the second series pulled would overwrite the first chapter by chapter and leave one folder holding two translations spliced together. Silently, and the bytes would be gone.

So a folder is **claimed** by the ref that fetched it, in a `.shelf-ref` dotfile inside it. Later syncs of that ref find their own folder; another ref finding the name taken gets `<series> [<mangaId>]`. The common case keeps the clean name and only the collision pays. If both names belong to other refs the sync refuses that series rather than write over somebody's chapters.

## What a sync actually does

Suwayomi will only hand over a chapter it has already fetched — `/api/v1/chapter/<id>/download` answers **400** for anything else. So each chapter is four steps, not one:

1. `enqueueChapterDownloads`, and start the downloader if it is idle
2. poll until the server holds it
3. take the archive, write it beside the target and rename it into place
4. `deleteDownloadedChapters`, because once the CBZ is in the catalog Suwayomi's copy is the same bytes a second time

Chapters are written **oldest first**. Chapter one lands within seconds of tapping follow, even on a four-hundred-chapter series, and the rest arrives behind you while you read.

Re-running is cheap: a chapter already on the disk is never asked for again, so a sync with nothing new is one round trip and no bytes.

## Install

shelf-server first — it creates the `shelf` network and owns the books folder.

```bash
git clone https://github.com/Luqman2003/shelf-manga
cd shelf-manga
./install.sh ../shelf-server
```

New to this? [The guide](https://luqman2003.github.io/shelf-server/manga) goes one step at a time.

`install.sh` reads your shelf-server `.env` for the password, address and data folder, and writes a matching `.env` here.

This fetches *through* Suwayomi, so the installer starts one beside it, in the `suwayomi` profile of `docker-compose.yml`. If a container called `suwayomi` is already on the `shelf` network, it uses that one instead: two answering to the same name would each get half the requests. `COMPOSE_PROFILES` in `.env` records which. No port is published, because nothing outside the network needs to reach it.

It then points Suwayomi at an extension repository. A fresh one has none, and with none there is nothing to install, so every search answers nothing. It adds to whatever repositories are already set rather than replacing them, and a second run changes nothing. `EXTENSION_REPOS=` in `.env` picks a different one, or blank leaves Suwayomi alone.

**No Caddyfile edit.** shelf-server already routes `/manga`; set `MANGA_UPSTREAM` in *its* `.env` only if you rename this service.

## The web page

Open `<your origin>/manga/` in a browser and sign in with your Shelf
login. Install an extension for a site you use, search, and press + on
what you want. Adding carries on if you close the page. What you add is
written to the library folder and shows up in the app; stopping leaves
the chapters you already have.

A search asks every extension you have installed, whatever its language.
If a site doesn't answer, the page says which one and why.

The page only answers itself: a request that another website started is
refused, because your browser would send your login along with it.

## Configuration

| Variable | Default | What it does |
|---|---|---|
| `SHELF_DATA` | — | Your shelf-server's `data` folder. Required. |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | `shelf` / — | Must match shelf-server, or Discover gets a 401 from an origin the catalog just allowed. |
| `SUWAYOMI_URL` | `http://suwayomi:4567` | How *this* reaches Suwayomi. Not the address your phone uses. |
| `SUWAYOMI_USERNAME` / `SUWAYOMI_PASSWORD` | empty | Only for `authMode = BASIC_AUTH`. The default, `NONE`, needs neither and stores nothing. |
| `SYNC_INTERVAL_HOURS` | `24` | Hours between automatic pulls. `0` for manual only. |
| `MANGA_BATCH` | `3` | Chapters fetched at once. |
| `MANGA_BATCH_TIMEOUT_SECONDS` | `300` | How long one batch may take before it is left for the next sync. |
| `MANGA_POLL_SECONDS` | `2` | How often to ask Suwayomi how a download is going. |
| `MANGA_RECLAIM` | `true` | Delete Suwayomi's copy after the CBZ is safely written. |
| `MANGA_SERIES_COVER` | `true` | Put the series cover first in each archive, so the catalog shows it. Costs one page per chapter — see below. |
| `MANGA_SUBDIR` | `manga` | Where under `books/` the chapters land, as `<subdir>/<source>/<series>/`. |

## Covers

A catalog takes a comic's cover from the **first image in the archive**, and the first image of a scanlated chapter is very often a credits page or a "join our Discord" banner. A shelf of four hundred chapters then shows four hundred tiles of somebody's forum ad.

So the series' own cover is written in as the first entry, named `000_cover.*` — ahead of any page a source might call `001`.

**Into one chapter only**: the lowest-numbered one, which is the file a shelf takes its tile from. A cover in every chapter means every chapter opens on the same picture before its own first page and reads one page longer than it is, and nothing needs it there — a reader shows the artwork once, on the series.

Which chapter that is gets recomputed every sync, not remembered, so a source that later publishes something earlier than chapter one hands the cover over to it. Existing files are brought into line in place — local work, no re-download — the first chapter gaining the cover and every other losing it.

`MANGA_SERIES_COVER=false` turns it off entirely, and the shelf then shows whatever each chapter's own first page is, which for a scanlation is often a credits banner.

## What this does not do

No page streaming, no live unread counts, no follow state in Suwayomi's sense. Those belong to a manga server, and this exists so that the app does not need one.
