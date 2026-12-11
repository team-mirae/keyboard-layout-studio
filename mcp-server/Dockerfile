# keyboard-studio: Keyboard Layout Studio (this repository) with a server-side
# layout store and an MCP endpoint. See README.md.

# 1. The studio web app, built at / with the sync script added before the app's module.
FROM node:24-alpine AS web
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY . ./
COPY mcp-server/web/ks-sync.js ./public/ks-sync.js
RUN npx vite build --base / \
 && sed -i 's#<head>#<head>\n    <script src="/ks-sync.js"></script>#' dist/index.html \
 && grep -q 'ks-sync.js' dist/index.html

# 2. The server, bundled with the studio modules it reuses (validation, exporters, keycodes).
FROM node:24-alpine AS server
WORKDIR /build/server
COPY mcp-server/server/package.json mcp-server/server/package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund && node node_modules/esbuild/install.js
COPY --from=web /src /build/upstream
COPY mcp-server/server/ ./
RUN node build.mjs

# 3. Runtime.
FROM node:24-alpine
# Fonts for render_as PNGs: Noto CJK covers Latin, Japanese and Korean legends; DejaVu is the fallback.
RUN apk add --no-cache font-noto-cjk font-dejavu
WORKDIR /app
COPY --from=server /build/server/dist/server.js ./server.js
COPY --from=server /build/server/node_modules/@resvg ./node_modules/@resvg
COPY --from=web /src/dist ./web
COPY src/presets ./presets
ARG KS_VERSION=dev
ENV NODE_ENV=production DATA_DIR=/data WEB_DIR=/app/web PRESETS_DIR=/app/presets KS_VERSION=$KS_VERSION
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 8850 8851
HEALTHCHECK --interval=60s --timeout=5s CMD wget -qO- --header "Host: ${APP_HOST:-localhost}" --header "X-CS-Peer: ${HEALTH_PEER:-127.0.0.1}" http://127.0.0.1:8850/api/health >/dev/null || exit 1
CMD ["node", "server.js"]
