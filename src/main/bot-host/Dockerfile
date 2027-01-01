FROM oven/bun:1.4.4 AS base

RUN apt-get update \
	&& apt-get install -y --no-install-recommends git ca-certificates \
	&& rm -rf /var/lib/apt/lists/* \
	&& groupadd --gid 10001 omp \
	&& useradd --uid 10001 --gid 10001 --create-home --shell /bin/sh omp \
	&& mkdir -p /data \
	&& chown -R omp:omp /data

WORKDIR /app
COPY src/shared ./src/shared
COPY src/main/rpc-bridge.ts ./src/main/rpc-bridge.ts
COPY src/main/workspace-paths.ts ./src/main/workspace-paths.ts
COPY src/main/shell-env.ts ./src/main/shell-env.ts
COPY src/main/activity-hub ./src/main/activity-hub
COPY src/main/bot-host ./src/main/bot-host
RUN chown -R omp:omp /app

# Dedicated non-root control-plane host image without the docker CLI (optional --target host).
# Note: mounted /data volumes must be writable by UID 10001 (omp).
FROM base AS host
ARG OMP_BOT_GIT_COMMIT=""
ENV OMP_BOT_GIT_COMMIT=$OMP_BOT_GIT_COMMIT
ENV OMP_BOT_ROLE=host
ENV HOME=/home/omp
ENV USER=omp
USER omp
CMD ["bun", "run", "src/main/bot-host/index.ts"]

# Default combined control image (backwards-compatible with single-image compose):
# updates HOME/USER to /home/omp, ensures /data ownership on legacy root volumes,
# and drops root privileges via setpriv (--no-new-privs) when OMP_BOT_ROLE=host
# while keeping docker.sock access for OMP_BOT_ROLE=supervisor (P4-05, RT4-07).
FROM base AS control
COPY --from=docker:cli /usr/local/bin/docker /usr/local/bin/docker
RUN printf '%s\n' \
	'#!/bin/sh' \
	'set -e' \
	'if [ "${OMP_BOT_ROLE:-host}" = "host" ] && [ "$(id -u)" = "0" ]; then' \
	'  chown -R omp:omp /data 2>/dev/null || true' \
	'  if ! setpriv --reuid=10001 --regid=10001 --clear-groups -- test -w /data; then' \
	'    echo "[omp-bot-host] WARNING: /data is not writable by uid 10001 (omp); check volume permissions." >&2' \
	'  fi' \
	'  export HOME=/home/omp USER=omp' \
	'  exec setpriv --reuid=10001 --regid=10001 --clear-groups --no-new-privs -- "$@"' \
	'fi' \
	'exec "$@"' \
	> /usr/local/bin/omp-control-entrypoint.sh \
	&& chmod +x /usr/local/bin/omp-control-entrypoint.sh

ARG OMP_BOT_GIT_COMMIT=""
ENV OMP_BOT_GIT_COMMIT=$OMP_BOT_GIT_COMMIT
ENV OMP_BOT_ROLE=host
ENTRYPOINT ["/usr/local/bin/omp-control-entrypoint.sh"]
CMD ["bun", "run", "src/main/bot-host/index.ts"]
