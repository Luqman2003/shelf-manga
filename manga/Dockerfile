# The manga shim.
#
# No dependencies, so no install step: everything it needs is Node and
# a CA bundle. The work it does is HTTP to Suwayomi and bytes to disk.

FROM node:22-alpine

RUN apk add --no-cache ca-certificates tzdata

WORKDIR /app

COPY package.json ./
COPY server.mjs suwayomi.mjs ./

# Everything this owns lives under /data, which is shared with
# shelf-server: the catalog's books folder is in there, and the
# chapters this writes have to land where opdshelf is looking.
ENV MANGA_HOST=0.0.0.0 \
    MANGA_PORT=3002 \
    DATA_DIR=/data \
    LIBRARY_FILE=/data/manga-library.txt \
    SOURCES_FILE=/data/manga-sources.txt \
    BOOKS_DIR=/data/books

EXPOSE 3002

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
    CMD wget -qO- http://127.0.0.1:3002/healthz || exit 1

CMD ["node", "server.mjs"]
