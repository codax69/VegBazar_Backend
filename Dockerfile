# Install pure-JS production deps on BUILDPLATFORM to avoid QEMU arm64 SIGILL under node:22-alpine
FROM --platform=$BUILDPLATFORM node:22-alpine AS deps

WORKDIR /opt/app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:22-alpine

ENV NODE_ENV=production \
    PORT=4000

WORKDIR /opt/app

COPY --from=deps --chown=node:node /opt/app/node_modules ./node_modules
COPY --chown=node:node package.json package-lock.json ./
COPY --chown=node:node app.js index.js const.js ./
COPY --chown=node:node config ./config
COPY --chown=node:node font ./font
COPY --chown=node:node src ./src
RUN mkdir -p /opt/app/temp /opt/app/public/temp /opt/app/src/temp \
    && chown -R node:node /opt/app

USER node

EXPOSE 4000

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4000/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "--max-old-space-size=384", "index.js"]
