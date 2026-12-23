# VoltRealm multiplayer server image: serves the game + relay on one port.
# Build the game first: npm run build (creates dist/), then:
#   docker build -t voltrealm .
#   docker run -d --name voltrealm --restart unless-stopped -p 4174:4174 voltrealm
FROM node:20-bookworm-slim

ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server ./server
COPY dist ./dist

ENV PORT=4174
EXPOSE 4174
USER node

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4174) + '/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server/multiplayer.cjs"]
