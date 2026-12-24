# The manga shim.
#
# One dependency: fflate, to put the series cover and the edition stamp
# into a chapter archive. Everything else is Node and a CA bundle — the work
# this does is HTTP to Suwayomi and bytes to disk.

FROM node:22-alpine

RUN apk add --no-cache ca-certificates tzdata

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev --no-fund --no-audit

COPY server.mjs suwayomi.mjs search.mjs archive.mjs page.mjs page.html Manrope.ttf Manrope-OFL.txt ./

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
