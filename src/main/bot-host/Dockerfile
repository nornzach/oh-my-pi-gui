FROM oven/bun:1.4.4

COPY --from=docker:cli /usr/local/bin/docker /usr/local/bin/docker

WORKDIR /app
COPY src/shared ./src/shared
COPY src/main/rpc-bridge.ts ./src/main/rpc-bridge.ts
COPY src/main/bot-host ./src/main/bot-host

ENV OMP_BOT_ROLE=host
CMD ["bun", "run", "src/main/bot-host/index.ts"]
