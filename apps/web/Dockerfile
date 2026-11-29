# inkhub-nginx: built web (SPA/PWA) + nginx.conf (proxy to the server, the server checks login).
# Build context = repo root.
FROM node:22-bookworm-slim AS build
WORKDIR /repo
RUN corepack enable
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/render-core/package.json packages/render-core/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile --filter "@inkhub/web..."
COPY packages/protocol packages/protocol
COPY packages/render-core packages/render-core
COPY apps/web apps/web
ARG GIT_COMMIT=dev
ARG BUILD_DATE=
RUN pnpm --filter @inkhub/protocol run build  && pnpm --filter @inkhub/render-core run build \
 && GIT_COMMIT="$GIT_COMMIT" BUILD_DATE="$BUILD_DATE" pnpm --filter @inkhub/web run build

# nginx 1.31 mainline
FROM nginx:1.31-alpine
# security fixes for system packages beyond the base image
# (libxslt 1.1.43-r4: CVE-2026-125350, CVE-2026-87636, CVE-2026-9947; zlib)
RUN apk upgrade --no-cache libxslt zlib
COPY --from=build /repo/apps/web/dist /usr/share/nginx/html
COPY nginx.conf /etc/nginx/nginx.conf
EXPOSE 80
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD wget -q -O /dev/null http://127.0.0.1/health || exit 1
