# Build the static dashboard. No secrets are copied into this stage.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

# Runtime: Node and the built files. The server uses only Node built-ins.
FROM node:22-alpine AS runtime
RUN apk add --no-cache imagemagick
ENV NODE_ENV=production
WORKDIR /app
COPY --chown=node:node server ./server
COPY --from=build --chown=node:node /app/dist ./dist
RUN mkdir -p /app/state && chown node:node /app/state
USER node
EXPOSE 8787
# BusyBox wget probes loopback without starting a second Node process every 30 seconds.
# Loopback requests do not need the access key (isLocalRequest in server/index.mjs).
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${HOMEHQ_PORT:-8787}/api/health" || exit 1
CMD ["node", "server/index.mjs"]
