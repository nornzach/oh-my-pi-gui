#!/usr/bin/env bash
set -euo pipefail

# omp Bot Host one-command installer (standalone or piped over SSH from omp GUI).
# Emits structured marker lines on success:
#   OMP_BOT_HOST_URL=<https://... or http://...>
#   OMP_BOT_PAIRING_CODE=<6-char code>

INSTALL_DIR="${OMP_BOT_HOST_DIR:-$HOME/.omp-bot-host}"
EXPOSURE_MODE="cloudflare-tunnel"
TUNNEL_TOKEN="${CLOUDFLARED_TUNNEL_TOKEN:-}"
PUBLIC_URL=""
BIND_ADDR="127.0.0.1:8080"
CONTROL_IMAGE="${OMP_BOT_CONTROL_IMAGE:-ghcr.io/nornzach/omp-bot-control:latest}"
DESKTOP_IMAGE="${OMP_BOT_DESKTOP_IMAGE:-ghcr.io/nornzach/omp-bot-desktop:latest}"
SKIP_PULL="0"

require_arg() {
  if [ "$#" -lt 2 ] || [ -z "${2:-}" ]; then
    echo "[omp-bot-host] Missing value for option: $1" >&2
    exit 2
  fi
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dir)
      require_arg "$@"
      INSTALL_DIR="$2"
      shift 2
      ;;
    --mode)
      require_arg "$@"
      EXPOSURE_MODE="$2"
      shift 2
      ;;
    --tunnel-token)
      require_arg "$@"
      TUNNEL_TOKEN="$2"
      shift 2
      ;;
    --public-url)
      require_arg "$@"
      PUBLIC_URL="$2"
      shift 2
      ;;
    --bind)
      require_arg "$@"
      BIND_ADDR="$2"
      shift 2
      ;;
    --control-image)
      require_arg "$@"
      CONTROL_IMAGE="$2"
      shift 2
      ;;
    --desktop-image)
      require_arg "$@"
      DESKTOP_IMAGE="$2"
      shift 2
      ;;
    --skip-pull)
      SKIP_PULL="1"
      shift
      ;;
    *)
      echo "[omp-bot-host] Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

case "$EXPOSURE_MODE" in
  cloudflare-tunnel|direct) ;;
  *)
    echo "[omp-bot-host] Invalid --mode '$EXPOSURE_MODE' (expected cloudflare-tunnel or direct)." >&2
    exit 2
    ;;
esac

if [ "$EXPOSURE_MODE" = "cloudflare-tunnel" ] && [ -n "$TUNNEL_TOKEN" ] && [ -z "$PUBLIC_URL" ]; then
  echo "[omp-bot-host] Named Cloudflare Tunnel requires --public-url https://your-domain to auto-pair." >&2
  exit 2
fi

# Expand leading ~/ when passed inside single quotes over SSH.
case "$INSTALL_DIR" in
  "~") INSTALL_DIR="$HOME" ;;
  "~/"*) INSTALL_DIR="$HOME/${INSTALL_DIR#~/}" ;;
esac

echo "[phase:checking-docker] Checking Docker Engine and Compose plugin..."
if ! command -v docker >/dev/null 2>&1; then
  echo "[omp-bot-host] Docker is not installed. Install Docker Engine first: https://docs.docker.com/engine/install/" >&2
  exit 1
fi
if ! docker info >/dev/null 2>&1; then
  echo "[omp-bot-host] Docker daemon is not reachable by $(whoami). Start dockerd or add user to the docker group." >&2
  exit 1
fi
if ! docker compose version >/dev/null 2>&1; then
  echo "[omp-bot-host] Docker Compose v2 plugin is required ('docker compose')." >&2
  exit 1
fi

echo "[phase:uploading-config] Preparing $INSTALL_DIR..."
mkdir -p "$INSTALL_DIR"
chmod 700 "$INSTALL_DIR"

ENV_FILE="$INSTALL_DIR/.env"
SUPERVISOR_TOKEN=""
if [ -f "$ENV_FILE" ]; then
  SUPERVISOR_TOKEN="$(grep -E '^SUPERVISOR_TOKEN=' "$ENV_FILE" | head -n 1 | cut -d= -f2- || true)"
fi
if [ -z "$SUPERVISOR_TOKEN" ]; then
  if command -v openssl >/dev/null 2>&1; then
    SUPERVISOR_TOKEN="$(openssl rand -hex 24)"
  else
    SUPERVISOR_TOKEN="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  fi
fi

if [ "$EXPOSURE_MODE" = "direct" ] && [ "$BIND_ADDR" = "127.0.0.1:8080" ]; then
  BIND_ADDR="0.0.0.0:8080"
fi

cat > "$ENV_FILE" <<EOF
SUPERVISOR_TOKEN=$SUPERVISOR_TOKEN
OMP_BOT_CONTROL_IMAGE=$CONTROL_IMAGE
OMP_BOT_DESKTOP_IMAGE=$DESKTOP_IMAGE
OMP_BOT_BIND=$BIND_ADDR
OMP_BOT_AUTH_FILE=${OMP_BOT_AUTH_FILE:-}
CLOUDFLARED_TUNNEL_TOKEN=$TUNNEL_TOKEN
EOF
chmod 600 "$ENV_FILE"

cat > "$INSTALL_DIR/compose.yml" <<'EOF'
services:
  supervisor:
    image: ${OMP_BOT_CONTROL_IMAGE:-ghcr.io/nornzach/omp-bot-control:latest}
    init: true
    command: ["bun", "run", "src/main/bot-host/index.ts"]
    environment:
      OMP_BOT_ROLE: supervisor
      SUPERVISOR_TOKEN: ${SUPERVISOR_TOKEN:?SUPERVISOR_TOKEN must be set}
      OMP_BOT_IMAGE: ${OMP_BOT_DESKTOP_IMAGE:-ghcr.io/nornzach/omp-bot-desktop:latest}
      OMP_BOT_CPUS: ${OMP_BOT_CPUS:-2}
      OMP_BOT_MEMORY_MB: ${OMP_BOT_MEMORY_MB:-4096}
      OMP_BOT_AUTH_FILE: ${OMP_BOT_AUTH_FILE:-}
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
    restart: unless-stopped
    networks: [omp-bot]

  host:
    image: ${OMP_BOT_CONTROL_IMAGE:-ghcr.io/nornzach/omp-bot-control:latest}
    init: true
    command: ["bun", "run", "src/main/bot-host/index.ts"]
    environment:
      OMP_BOT_ROLE: host
      OMP_BOT_SUPERVISOR_URL: http://supervisor:7800
      SUPERVISOR_TOKEN: ${SUPERVISOR_TOKEN:?SUPERVISOR_TOKEN must be set}
      OMP_BOT_DB: /data/bot-host.db
      OMP_BOT_IMAGE: ${OMP_BOT_DESKTOP_IMAGE:-ghcr.io/nornzach/omp-bot-desktop:latest}
      OMP_BOT_CPUS: ${OMP_BOT_CPUS:-2}
      OMP_BOT_MEMORY_MB: ${OMP_BOT_MEMORY_MB:-4096}
      OMP_BOT_PORT: 8080
    ports:
      - "${OMP_BOT_BIND:-127.0.0.1:8080}:8080"
    volumes:
      - bot-host-data:/data
    depends_on: [supervisor]
    restart: unless-stopped
    networks: [omp-bot]

  cloudflared:
    image: cloudflare/cloudflared:latest
    profiles: ["tunnel"]
    command: ["tunnel", "--no-autoupdate", "--url", "http://host:8080"]
    depends_on: [host]
    restart: unless-stopped
    networks: [omp-bot]

  cloudflared-named:
    image: cloudflare/cloudflared:latest
    profiles: ["tunnel-named"]
    command: ["tunnel", "--no-autoupdate", "run"]
    environment:
      TUNNEL_TOKEN: ${CLOUDFLARED_TUNNEL_TOKEN:-}
    depends_on: [host]
    restart: unless-stopped
    networks: [omp-bot]

networks:
  omp-bot:
    name: omp-bot

volumes:
  bot-host-data:
    name: omp-bot-host-data
EOF

cd "$INSTALL_DIR"

TUNNEL_PROFILE=""
TUNNEL_SERVICE=""
if [ "$EXPOSURE_MODE" = "cloudflare-tunnel" ]; then
  if [ -n "$TUNNEL_TOKEN" ]; then
    TUNNEL_PROFILE="tunnel-named"
    TUNNEL_SERVICE="cloudflared-named"
  else
    TUNNEL_PROFILE="tunnel"
    TUNNEL_SERVICE="cloudflared"
  fi
fi

if [ "$SKIP_PULL" != "1" ]; then
  echo "[phase:pulling-images] Pulling Bot Host and desktop container images..."
  if [ -n "$TUNNEL_PROFILE" ]; then
    docker compose --profile "$TUNNEL_PROFILE" pull supervisor host "$TUNNEL_SERVICE"
  else
    docker compose pull supervisor host
  fi
  docker pull "$DESKTOP_IMAGE" || echo "[omp-bot-host] Warning: could not pre-pull $DESKTOP_IMAGE (will retry on first bot boot)."
fi

START_TS="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "[phase:starting-services] Starting Bot Host stack..."
if [ -n "$TUNNEL_PROFILE" ]; then
  docker compose --profile "$TUNNEL_PROFILE" up -d supervisor host "$TUNNEL_SERVICE"
else
  docker compose up -d supervisor host
fi

echo "[phase:waiting-tunnel] Waiting for pairing code and endpoint..."
PAIRING_CODE=""
for _ in $(seq 1 40); do
  PAIRING_CODE="$(docker compose logs host 2>&1 | grep -oE 'pairing code [A-Z0-9]{6}' | tail -n 1 | awk '{print $3}' || true)"
  if [ -n "$PAIRING_CODE" ]; then
    break
  fi
  sleep 1
done

if [ -z "$PAIRING_CODE" ]; then
  echo "[omp-bot-host] Timed out waiting for host pairing code. Check 'docker compose logs host'." >&2
  exit 1
fi

HOST_URL="$PUBLIC_URL"
if [ -z "$HOST_URL" ]; then
  if [ "$EXPOSURE_MODE" = "cloudflare-tunnel" ]; then
    for _ in $(seq 1 35); do
      HOST_URL="$(docker compose --profile tunnel logs --since "$START_TS" cloudflared 2>&1 | grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' | tail -n 1 || true)"
      if [ -n "$HOST_URL" ]; then
        break
      fi
      sleep 1
    done
    if [ -z "$HOST_URL" ]; then
      echo "[omp-bot-host] Timed out waiting for Cloudflare Quick Tunnel URL. Check 'docker compose --profile tunnel logs cloudflared'." >&2
      exit 1
    fi
  else
    PORT_NUM="${BIND_ADDR##*:}"
    HOST_IP=""
    if command -v tailscale >/dev/null 2>&1; then
      HOST_IP="$(tailscale ip -4 2>/dev/null | head -n 1 || true)"
    fi
    if [ -z "$HOST_IP" ]; then
      HOST_IP="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
    fi
    HOST_URL="http://${HOST_IP:-127.0.0.1}:${PORT_NUM:-8080}"
  fi
fi

echo "OMP_BOT_HOST_URL=$HOST_URL"
echo "OMP_BOT_PAIRING_CODE=$PAIRING_CODE"
echo "[phase:done] Bot Host is ready."
