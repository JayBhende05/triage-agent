# One image, one service: Fastify on Bun serves /api and the built React app on the same origin.

# 1. Build the frontend
FROM node:22-alpine AS web
WORKDIR /web
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend/ ./
RUN npm run build

# 2. Backend dependencies (production only)
FROM oven/bun:1-alpine AS deps
WORKDIR /app
COPY backend/package.json backend/bun.lock ./
RUN bun install --frozen-lockfile --production

# 3. Runtime
FROM oven/bun:1-alpine
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    STATIC_DIR=/app/public
COPY --from=deps /app/node_modules ./node_modules
COPY backend/package.json ./
COPY backend/src ./src
COPY --from=web /web/dist ./public
USER bun
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD wget -qO- "http://localhost:${PORT}/api/health" || exit 1
CMD ["bun", "run", "src/main.ts"]
