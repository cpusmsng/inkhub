# inkhub server image. Build context = repository root (monorepo):
#   docker-compose build eink-server
FROM node:22-bookworm-slim AS build
WORKDIR /repo
RUN corepack enable
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0

# manifests first, so the dependency layer gets cached
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/render-core/package.json packages/render-core/
COPY apps/server/package.json apps/server/
RUN pnpm install --frozen-lockfile --filter "@inkhub/server..."

COPY packages/protocol packages/protocol
COPY packages/render-core packages/render-core
COPY apps/server apps/server
RUN pnpm --filter "@inkhub/server..." run build \
 && pnpm --filter @inkhub/server deploy --prod --legacy /out

FROM node:22-bookworm-slim
ARG GIT_COMMIT=dev
ARG BUILD_DATE=
ENV NODE_ENV=production \
    GIT_COMMIT=${GIT_COMMIT} \
    BUILD_DATE=${BUILD_DATE} \
    DATA_DIR=/app/data
WORKDIR /app
# npm 10 in node:22 ships vulnerable brace-expansion, picomatch, ip-address, pacote, sigstore
# (even the latest 10.9.10 does not fix them). The server does not use npm at runtime, the image just contains it.
RUN npm install -g npm@11.21.2 && npm cache clean --force
COPY --from=build /out .
RUN mkdir -p /app/data && chown node:node /app/data
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/index.js"]
