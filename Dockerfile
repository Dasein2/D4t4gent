# Deliberately no `# syntax=docker/dockerfile:1`: nothing here needs the external frontend image
# (multi-stage, COPY --chown and HEALTHCHECK are all core syntax), and pinning it makes every build
# depend on a registry mirror staying up — a 503 there fails the whole pipeline before it starts.
# `node:sqlite` is still experimental in Node 24 and its API may change between minors, so pin the
# version instead of tracking `24-alpine`; re-test before bumping.
FROM node:24.14-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
# The presentation bundle also imports shared assets from the web root.
# .dockerignore excludes locally generated web/presentation/dist files.
COPY web ./web
RUN npm run build && npm prune --omit=dev

FROM node:24.14-alpine
WORKDIR /app
ENV NODE_ENV=production
# The service writes result files, audit logs and the pi auth/models files here.
RUN mkdir -p /data && chown -R node:node /data /app
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./
COPY --from=build --chown=node:node /app/web ./web
COPY --chown=node:node vendor ./vendor
COPY skills ./skills
USER node
ENV DATA_AGENT_DATA_DIR=/data DATA_AGENT_HOST=0.0.0.0 DATA_AGENT_PORT=8787
EXPOSE 8787
# Liveness only. Readiness (a resolvable model credential) is /readyz, deliberately not wired here so
# a container that is waiting to be configured through the console is not reported as broken.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8787/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/server.js"]
