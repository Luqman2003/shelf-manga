# Working on shelf-manga

Two files do everything.

| File | What lives there |
|---|---|
| `manga/suwayomi.mjs` | Everything that knows the word GraphQL. Sources, search, details, chapters, enqueue, archive, reclaim. |
| `manga/server.mjs` | The HTTP shim, the job model, `manga-library.txt`, and the sync loop. Knows nothing about GraphQL. |

If you are adding a second kind of upstream — a Komga, a Kavita, a folder of files someone drops in — it is a sibling of `suwayomi.mjs` with the same six functions, and `server.mjs` should not need an edit beyond picking which one to import.

## The one rule

**The shim's routes are shelf-novels' routes.** Same paths, same job fields, same result keys (`ref`, `plugin`, `source`, `name`, `path`, `cover`, `score`). That is not tidiness — it is the reason the app has one Discover client instead of two, and the reason manga arrives on the shelf without the app knowing manga exists.

If you are about to add a field that only makes sense for manga, add it to both shims or to neither.

## Things that are true and are not guessable

**Suwayomi only exports a chapter it already holds.** `GET /api/v1/chapter/<id>/download` answers **400** otherwise. Verified against a live server. This is why `syncSeries` is enqueue → poll → take → reclaim rather than one request, and it is the single fact the whole sync loop is shaped around.

**The downloader can be stopped.** An `enqueueChapterDownloads` on a freshly started Suwayomi queues the chapter and then nothing happens, forever. `enqueue()` calls `startDownloader` after every enqueue for exactly this reason.

**Chapter id is not chapter position.** Suwayomi's `sourceOrder` is where a chapter sits in the series; `id` is the database row. For the first series you ever add the two coincide, so confusing them works perfectly on the thing you tested with and fetches the wrong chapter of everything else. Nothing in this repo addresses a chapter by anything but `id`.

**The CBZ carries `ComicInfo.xml`.** Series, Number, Title, Summary, Writer. This is load-bearing: it is what lets OPDShelf file four hundred files under one series instead of listing four hundred books. If a future upstream does not write one, this service has to.

**Chapters are written oldest first.** Deliberate, and worth keeping. Chapter one lands within seconds of tapping follow even on a long series, and the rest arrives behind the reader.

**Writes are `.part` then `rename`.** OPDShelf watches the folder. A CBZ it picks up mid-copy is a broken book on somebody's shelf, and rename is the only atomic step available.

## Testing it

There is no test suite yet; this was built and checked against a live Suwayomi. The useful manual pass, from the server:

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
