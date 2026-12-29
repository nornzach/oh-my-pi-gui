FROM oven/bun:1.4.4

RUN apt-get update \
	&& apt-get install -y --no-install-recommends git ca-certificates \
	&& rm -rf /var/lib/apt/lists/*

COPY --from=docker:cli /usr/local/bin/docker /usr/local/bin/docker

WORKDIR /app
COPY src/shared ./src/shared
COPY src/main/rpc-bridge.ts ./src/main/rpc-bridge.ts
COPY src/main/workspace-paths.ts ./src/main/workspace-paths.ts
COPY src/main/shell-env.ts ./src/main/shell-env.ts
COPY src/main/activity-hub ./src/main/activity-hub
COPY src/main/bot-host ./src/main/bot-host

ARG OMP_BOT_GIT_COMMIT=""
ENV OMP_BOT_GIT_COMMIT=$OMP_BOT_GIT_COMMIT
ENV OMP_BOT_ROLE=host
CMD ["bun", "run", "src/main/bot-host/index.ts"]
