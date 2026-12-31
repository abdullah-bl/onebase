# Build the single-file onebase binary, then ship it in a slim image.
# The binary targets the platform the image is built for (amd64 or arm64).
FROM oven/bun:1.5.0 AS build
WORKDIR /src
COPY package.json bun.lock tsconfig.json ./
# The lockfile covers the workspaces, so a frozen install needs their manifests (.dockerignore
# leaves out the rest of packages/).
COPY packages ./packages
RUN bun install --frozen-lockfile
COPY src ./src
COPY scripts ./scripts
RUN bun run build:binary

FROM debian:bookworm-slim
RUN useradd --system --create-home --home-dir /app onebase \
 && mkdir -p /app/onebase_data \
 && chown onebase:onebase /app/onebase_data
COPY --from=build /src/dist/onebase /usr/local/bin/onebase
USER onebase
WORKDIR /app
# Bun sends 256 HTTP requests at a time unless this says otherwise, and reads it only as it starts: with
# 256 actions waiting for a slow service, everyone else's would wait for one of them to end.
ENV BUN_CONFIG_MAX_HTTP_REQUESTS=1024
VOLUME /app/onebase_data
EXPOSE 8090
# The image has no curl, so the check speaks HTTP over bash's /dev/tcp. /api/health answers 200
# only when the database answers, and 503 while the server is shutting down.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/${PORT:-8090} && printf 'GET /api/health HTTP/1.1\\r\\nHost: localhost\\r\\nConnection: close\\r\\n\\r\\n' >&3 && head -n 1 <&3 | grep -q ' 200 '"]
# onebase runs as the container's process 1, which can't be killed from inside, so its watchdog exits
# instead (see src/engine/watchdog.ts). Run it with a restart policy to have it come back.
CMD ["onebase", "serve"]

# This image runs a bare server. Push your functions to it with `onebase deploy`
# (the deployment is stored in the database on the volume). To bake them in
# instead, copy `onebase/` (and `public/`) into /app in a derived image.
