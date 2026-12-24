# Working on shelf-manga

Four files do the work, a few more are the web page, and the tests cover the parts that can fail quietly.

| File | What lives there |
|---|---|
| `manga/suwayomi.mjs` | Everything that knows the word GraphQL. Sources, search, details, chapters, enqueue, archive, reclaim. |
| `manga/server.mjs` | The HTTP shim, the job model, `manga-library.txt`, and the sync loop. Knows nothing about GraphQL. |
| `manga/search.mjs` | Which sources a search asks, how results are ranked, and a site's failure in plain words. No network. |
| `manga/archive.mjs` | What changes inside a chapter archive: the series cover and the edition stamp. Bytes in, bytes out. |
| `manga/page.html`, `manga/page.mjs` | The web page at `/manga/`, and the check that refuses requests other websites start. The same files as in shelf-novels: change one, copy to the other. |
| `manga/Manrope.ttf`, `manga/Manrope-OFL.txt` | The app's typeface, served to the page, and its licence. Also in both. |
| `manga/test.mjs` | Tests for `archive.mjs`. `npm test` in `manga/`. No Suwayomi needed. |
| `manga/search.test.mjs`, `manga/fake-suwayomi.mjs` | Tests that run `server.mjs` against a stand-in Suwayomi: installing then searching, following to disk, stopping part way. |

If you are adding a second kind of upstream — a Komga, a Kavita, a folder of files someone drops in — it is a sibling of `suwayomi.mjs` with the same six functions, and `server.mjs` should not need an edit beyond picking which one to import.

## The one rule

**The shim's routes are shelf-novels' routes.** Same paths, same job fields, same result keys (`ref`, `plugin`, `source`, `name`, `path`, `cover`, `score`). That is not tidiness — it is the reason the app has one Discover client instead of two, and the reason manga arrives on the shelf without the app knowing manga exists.

If you are about to add a field that only makes sense for manga, add it to both shims or to neither.

## Things that are true and are not guessable

**Suwayomi only exports a chapter it already holds.** `GET /api/v1/chapter/<id>/download` answers **400** otherwise. Verified against a live server. This is why `syncSeries` is enqueue → poll → take → reclaim rather than one request, and it is the single fact the whole sync loop is shaped around.

**The downloader can be stopped.** An `enqueueChapterDownloads` on a freshly started Suwayomi queues the chapter and then nothing happens, forever. `enqueue()` calls `startDownloader` after every enqueue for exactly this reason.

**Chapter id is not chapter position.** Suwayomi's `sourceOrder` is where a chapter sits in the series; `id` is the database row. For the first series you ever add the two coincide, so confusing them works perfectly on the thing you tested with and fetches the wrong chapter of everything else. Nothing in this repo addresses a chapter by anything but `id`.

**The CBZ carries `ComicInfo.xml`.** Series, Number, Title, Summary, Writer. This is load-bearing: it is what lets OPDShelf file four hundred files under one series instead of listing four hundred books. If a future upstream does not write one, `archive.mjs` writes a small one.

**Every chapter is stamped with its series' ref.** `<shelf:SourceRef>sourceId:mangaId</shelf:SourceRef>`, added to Suwayomi's ComicInfo.xml under the same vocabulary shelf-novels stamps EPUBs with. A reading group compares this, not the title: two sources can carry one series in two translations, and page 12 of one is not page 12 of the other. New chapters are stamped on write; chapters already on disk are stamped by the next sync's pass over the files, which rewrites a file only when its cover or stamp is wrong. The stamp is written uncompressed, so the app can read it with two small Range requests instead of downloading the chapter.

The ref is this server's own: `mangaId` is a row in this Suwayomi's database. Two members on two different servers hold different refs for the same series, so a group member gets the book from the proposer's library.

**Chapters are written oldest first.** Deliberate, and worth keeping. Chapter one lands within seconds of tapping follow even on a long series, and the rest arrives behind the reader.

**Writes are `.part` then `rename`.** OPDShelf watches the folder. A CBZ it picks up mid-copy is a broken book on somebody's shelf, and rename is the only atomic step available.

**Results are ranked before they are cut.** Sites return matches in their own order, and the title you typed is often not in the first five. `rank` scores all of them, then keeps the best.

**Edits to `manga-library.txt` take turns.** Each one reads the file and writes it back, so several series added at once used to leave only the last one followed. Go through `appendLine` and `removeLine`.

**An extension's file goes away when its next version comes out.** Suwayomi keeps the list it last read, so an install from an old list gets a 404. `setExtension` then reads the list again and asks once more. A second 404 means the newest list is wrong too, and the reader is told so.

## The page

It is a website in Shelf's style, not a copy of the app: the same type, colours, buttons and covers, laid out under an ordinary header at every width. To work on it without a real Suwayomi, run the stand-in and point the service at it:

```bash
PORT=4567 node manga/fake-suwayomi.mjs
```

```bash
SUWAYOMI_URL=http://127.0.0.1:4567 DATA_DIR=/tmp/shelf-dev BOOKS_DIR=/tmp/shelf-dev/books node manga/server.mjs
```

## Testing it

`npm test` in `manga/` covers the archive rewriting, the page's cross-site check, and searching, adding and stopping against the stand-in. It cannot tell you how real sites behave. The useful manual pass, from the server:

```bash
curl -s localhost:3002/healthz
```

```bash
curl -s -u "$ADMIN_USERNAME:$ADMIN_PASSWORD" localhost:3002/plugins | head -c 400
```

```bash
curl -s -u "$ADMIN_USERNAME:$ADMIN_PASSWORD" -X POST -H 'content-type: application/json' -d '{"q":"kagurabachi","lang":"en"}' localhost:3002/search
```

Then poll `/search/<jobId>` until `state` is `done`, `POST /follow` with a `ref`, and poll `/jobs/<jobId>`. A good follow ends with `state: done`, `partial: false`, and the files on disk under `<SHELF_DATA>/books/manga/<Series>/`.

A re-run of `/sync` with nothing new should log `already complete` and write zero files. If it re-downloads, the filename `padNumber` and the on-disk name have drifted apart.

## What belongs somewhere else

- Reading, progress and offline are the app's and the catalog's. This writes files and stops.
- Serving those files is OPDShelf's. This never serves a page.
- Scraping is Suwayomi's. This never talks to a manga site.
