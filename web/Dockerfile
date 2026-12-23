# syntax=docker/dockerfile:1.7

FROM node:26-bookworm-slim AS deps
WORKDIR /app
RUN apt-get update -y && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund

FROM deps AS builder
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY . .
RUN npx prisma generate
RUN npm run build && npx prisma --version > /dev/null

FROM node:26-bookworm-slim AS runner
WORKDIR /app

ARG BANDIVAL_VERSION=dev
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    BANDIVAL_VERSION=${BANDIVAL_VERSION}

# ffmpeg converts uploaded recordings (M4A, CAF, AMR, 3GP, OPUS, WAV, videos …) to MP3.
RUN apt-get update -y && apt-get install -y --no-install-recommends openssl ca-certificates ffmpeg && rm -rf /var/lib/apt/lists/* \
  && groupadd --gid 1001 nodejs && useradd --uid 1001 --gid 1001 --create-home app

COPY --from=builder --chown=app:nodejs /app/package.json /app/package-lock.json ./
COPY --from=builder --chown=app:nodejs /app/node_modules ./node_modules
COPY --from=builder --chown=app:nodejs /app/.next ./.next
COPY --from=builder --chown=app:nodejs /app/public ./public
COPY --from=builder --chown=app:nodejs /app/prisma ./prisma
COPY --from=builder --chown=app:nodejs /app/prisma.config.ts ./prisma.config.ts
COPY --from=builder --chown=app:nodejs /app/scripts ./scripts
COPY --from=builder --chown=app:nodejs /app/next.config.ts ./next.config.ts

# Uploads live outside of public/ – Next.js serves public/ statically, bypassing the permission checks.
RUN mkdir -p /app/data/uploads /app/backups /app/.next/cache \
  && chown -R app:nodejs /app/data /app/backups /app/.next/cache

USER app
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["sh", "-c", "node scripts/migrate.mjs && exec npx next start -p ${PORT}"]
