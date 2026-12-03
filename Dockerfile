FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/gateway-client/package.json packages/gateway-client/package.json
COPY packages/client/package.json packages/client/package.json
RUN npm install -g npm@latest && npm install --include=dev --no-audit --no-fund && ./node_modules/.bin/tsc --version
# screenshot-desktop precisa de um X display para capturar: no container o BFF
# roda com network_mode: host + DISPLAY do servidor (mesma tela do Gateway).
RUN apt-get update && apt-get install -y --no-install-recommends imagemagick x11-utils x11-apps x11-xserver-utils libx11-6 libxext6 && rm -rf /var/lib/apt/lists/*
COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production PORT=47831
WORKDIR /app
COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/apps/server ./apps/server
COPY --from=build /app/apps/web/dist ./apps/web/dist
COPY --from=build /app/packages ./packages
USER node
EXPOSE 47831
HEALTHCHECK --interval=15s --timeout=4s --start-period=15s --retries=4 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||47831)+'/healthz').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["node", "apps/server/dist/index.js"]
