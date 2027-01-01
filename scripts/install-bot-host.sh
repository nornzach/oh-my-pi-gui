#!/usr/bin/env bash
set -euo pipefail

# omp Bot Host one-command installer (standalone or piped over SSH from omp GUI).
# Supports two backends:
#   --backend native  Run directly on macOS / Linux host OS (ZERO Docker, native apps & GPU)
#   --backend docker  Run isolated Docker containers (ideal for headless Linux VPS)
#   --backend auto    Auto-select native on macOS / GUI Linux (or when Docker is absent), docker on headless Linux
#
# Structured output markers:
#   OMP_BOT_PREFLIGHT_JSON=<json>
#   OMP_BOT_BACKEND=<native|docker>
#   OMP_BOT_HOST_URL=<https://... or http://...>
#   OMP_BOT_PAIRING_CODE=<6-char code>

# Ensure common Bun / Docker / Homebrew / OrbStack paths exist under non-interactive SSH.
export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH:/usr/local/bin:/opt/homebrew/bin:$HOME/.orbstack/bin:/Applications/Docker.app/Contents/Resources/bin:/usr/sbin:/sbin"

CLEANUP_DIRS=()
cleanup_temp_dirs() {
  local dir
  for dir in "${CLEANUP_DIRS[@]:-}"; do
    if [ -n "$dir" ] && [ -d "$dir" ]; then
      rm -rf "$dir" 2>/dev/null || true
    fi
  done
}
trap cleanup_temp_dirs EXIT

INSTALL_DIR="${OMP_BOT_HOST_DIR:-$HOME/.omp-bot-host}"
BACKEND_CHOICE="${OMP_BOT_BACKEND:-auto}"
EXPOSURE_MODE="cloudflare-tunnel"
TUNNEL_TOKEN="${CLOUDFLARED_TUNNEL_TOKEN:-}"
PUBLIC_URL=""
BIND_ADDR="127.0.0.1:18780"
BIND_ADDR_EXPLICIT="0"
INTERNAL_NO_PROXY="127.0.0.1,127.0.0.0/8,localhost,::1,host.docker.internal,169.254.0.0/16,metadata.google.internal,omp-bot-host-supervisor,supervisor,host"
CONTROL_IMAGE="${OMP_BOT_CONTROL_IMAGE:-ghcr.io/nornzach/omp-bot-control:latest}"
DESKTOP_IMAGE="${OMP_BOT_DESKTOP_IMAGE:-ghcr.io/nornzach/omp-bot-desktop:latest}"
HEADLESS_IMAGE="${OMP_BOT_HEADLESS_IMAGE:-ghcr.io/nornzach/omp-bot-headless:latest}"
GUI_REPO_URL="${OMP_GUI_REPO_URL:-https://github.com/nornzach/oh-my-pi-gui.git}"
SKIP_PULL="0"
PREFLIGHT_ONLY="0"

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
    --backend)
      require_arg "$@"
      BACKEND_CHOICE="$2"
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
      BIND_ADDR_EXPLICIT="1"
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
    --headless-image)
      require_arg "$@"
      HEADLESS_IMAGE="$2"
      shift 2
      ;;
    --skip-pull)
      SKIP_PULL="1"
      shift
      ;;
    --preflight-only)
      PREFLIGHT_ONLY="1"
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

case "$BACKEND_CHOICE" in
  auto|native|docker) ;;
  *)
    echo "[omp-bot-host] Invalid --backend '$BACKEND_CHOICE' (expected auto, native, or docker)." >&2
    exit 2
    ;;
esac

# Expand leading ~/ when passed inside single quotes over SSH.
case "$INSTALL_DIR" in
  "~") INSTALL_DIR="$HOME" ;;
  "~/"*) INSTALL_DIR="$HOME/${INSTALL_DIR#~/}" ;;
esac

OS_KERNEL_INIT="$(uname -s 2>/dev/null || echo unknown)"
RESOLVED_BACKEND="$BACKEND_CHOICE"
if [ "$RESOLVED_BACKEND" = "auto" ]; then
  # Preserve an existing installation's backend on upgrade/re-run before falling back to OS detection.
  if [ -f "$INSTALL_DIR/.env" ] && grep -Eq '^OMP_BOT_BACKEND="?native"?' "$INSTALL_DIR/.env" 2>/dev/null; then
    RESOLVED_BACKEND="native"
  elif [ -f "$INSTALL_DIR/compose.yml" ]; then
    RESOLVED_BACKEND="docker"
  elif [ "$OS_KERNEL_INIT" = "Darwin" ]; then
    RESOLVED_BACKEND="native"
  elif [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ] \
    || { [ -d /tmp/.X11-unix ] && [ -n "$(ls -A /tmp/.X11-unix 2>/dev/null || true)" ]; } \
    || ls "/run/user/$(id -u)"/wayland-* >/dev/null 2>&1; then
    RESOLVED_BACKEND="native"
  elif ! command -v docker >/dev/null 2>&1; then
    RESOLVED_BACKEND="native"
  else
    RESOLVED_BACKEND="docker"
  fi
fi

read_env_file_var() {
  local env_file="$1"
  local key="$2"
  if [ ! -f "$env_file" ]; then
    return 0
  fi
  local found=""
  local line trimmed raw_val inner last_idx i ch next out
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    trimmed="${line#"${line%%[![:space:]]*}"}"
    case "$trimmed" in
      ""|\#*) continue ;;
      export[[:space:]]*)
        trimmed="${trimmed#export}"
        trimmed="${trimmed#"${trimmed%%[![:space:]]*}"}"
        ;;
    esac
    case "$trimmed" in
      "${key}="*)
        raw_val="${trimmed#"${key}="}"
        if [ "${#raw_val}" -ge 2 ]; then
          last_idx=$((${#raw_val} - 1))
          if [ "${raw_val:0:1}" = '"' ] && [ "${raw_val:$last_idx:1}" = '"' ]; then
            inner="${raw_val:1:$((${#raw_val} - 2))}"
            out=""
            i=0
            while [ "$i" -lt "${#inner}" ]; do
              ch="${inner:$i:1}"
              if [ "$ch" = '\' ] && [ $((i + 1)) -lt "${#inner}" ]; then
                next="${inner:$((i + 1)):1}"
                case "$next" in
                  '"'|'\'|'$'|'`')
                    out="${out}${next}"
                    i=$((i + 2))
                    continue
                    ;;
                esac
              fi
              out="${out}${ch}"
              i=$((i + 1))
            done
            found="$out"
            continue
          elif [ "${raw_val:0:1}" = "'" ] && [ "${raw_val:$last_idx:1}" = "'" ]; then
            inner="${raw_val:1:$((${#raw_val} - 2))}"
            found="${inner//\'\\\'\'/\'}"
            continue
          fi
        fi
        # Unquoted value: preserve verbatim (trim trailing whitespace only) without shell evaluation.
        found="${raw_val%"${raw_val##*[![:space:]]}"}"
        ;;
    esac
  done < "$env_file"
  printf '%s' "$found"
}

merge_no_proxy() {
  local merged=""
  local seen=","
  local list item trimmed lower
  local old_ifs="$IFS"
  for list in "$@" "$INTERNAL_NO_PROXY"; do
    IFS=','
    for item in $list; do
      trimmed="$(printf '%s' "$item" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')"
      if [ -z "$trimmed" ]; then
        continue
      fi
      lower="$(printf '%s' "$trimmed" | tr '[:upper:]' '[:lower:]')"
      case "$seen" in
        *,"${lower}",*) continue ;;
      esac
      seen="${seen}${lower},"
      if [ -z "$merged" ]; then
        merged="$trimmed"
      else
        merged="${merged},${trimmed}"
      fi
    done
  done
  IFS="$old_ifs"
  printf '%s' "$merged"
}

if [ "$BIND_ADDR_EXPLICIT" = "0" ] && [ -f "$INSTALL_DIR/.env" ]; then
  if [ "$RESOLVED_BACKEND" = "native" ]; then
    PREV_NATIVE_PORT="$(read_env_file_var "$INSTALL_DIR/.env" OMP_BOT_PORT)"
    PREV_NATIVE_HOST="$(read_env_file_var "$INSTALL_DIR/.env" OMP_BOT_HOST)"
    PREV_NATIVE_BIND="$(read_env_file_var "$INSTALL_DIR/.env" OMP_BOT_BIND)"
    if [ -z "$PREV_NATIVE_PORT" ] && [ -n "$PREV_NATIVE_BIND" ] && [[ "$PREV_NATIVE_BIND" == *:* ]]; then
      PREV_NATIVE_PORT="${PREV_NATIVE_BIND##*:}"
    fi
    if [ -z "$PREV_NATIVE_HOST" ] && [ -n "$PREV_NATIVE_BIND" ] && [[ "$PREV_NATIVE_BIND" == *:* ]]; then
      PREV_NATIVE_HOST="${PREV_NATIVE_BIND%:*}"
    fi
    if [[ "$PREV_NATIVE_PORT" =~ ^[0-9]+$ ]] && [ "$PREV_NATIVE_PORT" -ge 1 ] && [ "$PREV_NATIVE_PORT" -le 65535 ]; then
      if [ "$EXPOSURE_MODE" = "direct" ]; then
        if [ -n "$PREV_NATIVE_HOST" ] && [ "$PREV_NATIVE_HOST" != "127.0.0.1" ]; then
          BIND_ADDR="${PREV_NATIVE_HOST}:${PREV_NATIVE_PORT}"
        else
          BIND_ADDR="0.0.0.0:${PREV_NATIVE_PORT}"
        fi
      else
        if [ -n "$PREV_NATIVE_HOST" ] && [ "$PREV_NATIVE_HOST" != "0.0.0.0" ] && [ "$PREV_NATIVE_HOST" != "::" ]; then
          BIND_ADDR="${PREV_NATIVE_HOST}:${PREV_NATIVE_PORT}"
        else
          BIND_ADDR="127.0.0.1:${PREV_NATIVE_PORT}"
        fi
      fi
    fi
  else
    PREV_DOCKER_BIND="$(read_env_file_var "$INSTALL_DIR/.env" OMP_BOT_BIND)"
    if [ -n "$PREV_DOCKER_BIND" ] && [[ "$PREV_DOCKER_BIND" == *:* ]]; then
      PREV_DOCKER_HOST="${PREV_DOCKER_BIND%:*}"
      PREV_DOCKER_PORT="${PREV_DOCKER_BIND##*:}"
      if [[ "$PREV_DOCKER_PORT" =~ ^[0-9]+$ ]] && [ "$PREV_DOCKER_PORT" -ge 1 ] && [ "$PREV_DOCKER_PORT" -le 65535 ]; then
        if [ "$EXPOSURE_MODE" = "direct" ]; then
          if [ -n "$PREV_DOCKER_HOST" ] && [ "$PREV_DOCKER_HOST" != "127.0.0.1" ]; then
            BIND_ADDR="${PREV_DOCKER_HOST}:${PREV_DOCKER_PORT}"
          else
            BIND_ADDR="0.0.0.0:${PREV_DOCKER_PORT}"
          fi
        else
          if [ -n "$PREV_DOCKER_HOST" ] && [ "$PREV_DOCKER_HOST" != "0.0.0.0" ] && [ "$PREV_DOCKER_HOST" != "::" ]; then
            BIND_ADDR="${PREV_DOCKER_HOST}:${PREV_DOCKER_PORT}"
          else
            BIND_ADDR="127.0.0.1:${PREV_DOCKER_PORT}"
          fi
        fi
      fi
    fi
  fi
fi

if [ "$EXPOSURE_MODE" = "direct" ] && [ "$BIND_ADDR" = "127.0.0.1:18780" ]; then
  BIND_ADDR="0.0.0.0:18780"
fi

json_escape() {
  local s="${1:-}"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/ }"
  s="${s//$'\r'/ }"
  s="${s//$'\t'/ }"
  printf '%s' "$s"
}

PREFLIGHT_CHECKS_JSON=""
PREFLIGHT_FAILED="0"
PREFLIGHT_FAIL_MESSAGES=()

add_check() {
  local id="$1"
  local status="$2"
  local title="$3"
  local detail="$4"
  local remediation="${5:-}"

  if [ "$status" = "fail" ]; then
    PREFLIGHT_FAILED="1"
    if [ -n "$remediation" ]; then
      PREFLIGHT_FAIL_MESSAGES+=("[$title] $detail — $remediation")
    else
      PREFLIGHT_FAIL_MESSAGES+=("[$title] $detail")
    fi
  fi

  local item="{\"id\":\"$(json_escape "$id")\",\"status\":\"$(json_escape "$status")\",\"title\":\"$(json_escape "$title")\",\"detail\":\"$(json_escape "$detail")\""
  if [ -n "$remediation" ]; then
    item="${item},\"remediation\":\"$(json_escape "$remediation")\""
  fi
  item="${item}}"

  if [ -z "$PREFLIGHT_CHECKS_JSON" ]; then
    PREFLIGHT_CHECKS_JSON="$item"
  else
    PREFLIGHT_CHECKS_JSON="${PREFLIGHT_CHECKS_JSON},${item}"
  fi
}

check_ghcr_manifest() {
  local image="$1"
  local stripped="${image#ghcr.io/}"
  local repo="${stripped%%:*}"
  repo="${repo%%@*}"
  local tag="latest"
  if [[ "$stripped" == *:* ]]; then
    tag="${stripped##*:}"
  fi

  if ! command -v curl >/dev/null 2>&1; then
    echo "no-curl"
    return 0
  fi

  local token_resp=""
  token_resp="$(curl -fsS --connect-timeout 6 --max-time 10 "https://ghcr.io/token?scope=repository:${repo}:pull" 2>/dev/null || true)"
  if [ -z "$token_resp" ]; then
    echo "unreachable"
    return 0
  fi

  local token=""
  token="$(printf '%s' "$token_resp" | sed -n 's/.*"token"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
  if [ -z "$token" ]; then
    echo "unreachable"
    return 0
  fi

  local code=""
  code="$(curl -sS --connect-timeout 6 --max-time 10 -o /dev/null -w '%{http_code}' \
    -H "Authorization: Bearer ${token}" \
    -H "Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json" \
    "https://ghcr.io/v2/${repo}/manifests/${tag}" 2>/dev/null || echo "000")"
  echo "$code"
}

nearest_existing_dir() {
  local target="$1"
  while [ ! -e "$target" ] && [ "$target" != "/" ] && [ -n "$target" ]; do
    target="$(dirname "$target")"
  done
  printf '%s' "${target:-/}"
}

SUMMARY_OS=""
SUMMARY_ARCH=""
SUMMARY_USER=""
SUMMARY_DOCKER_VERSION=""
SUMMARY_COMPOSE_VERSION=""
SUMMARY_DISK_FREE_GB=""
SUMMARY_MEM_GB=""
SUMMARY_EXISTING_STACK="false"
SUMMARY_TAILSCALE_IP=""

run_preflight() {
  echo "[phase:checking-docker] Running Docker environment preflight checks..."

  # 1. OS & CPU Architecture (Docker-locked: Linux or macOS, amd64 or arm64)
  local os_kernel
  os_kernel="$(uname -s 2>/dev/null || echo unknown)"
  local arch_raw
  arch_raw="$(uname -m 2>/dev/null || echo unknown)"

  local os_pretty="$os_kernel"
  if [ "$os_kernel" = "Linux" ] && [ -r /etc/os-release ]; then
    local pretty_line
    pretty_line="$(grep -E '^PRETTY_NAME=' /etc/os-release | head -n 1 | cut -d= -f2- | tr -d '"' || true)"
    if [ -n "$pretty_line" ]; then
      os_pretty="$pretty_line"
    fi
  elif [ "$os_kernel" = "Darwin" ]; then
    local mac_ver
    mac_ver="$(sw_vers -productVersion 2>/dev/null || true)"
    if [ -n "$mac_ver" ]; then
      os_pretty="macOS $mac_ver"
    else
      os_pretty="macOS"
    fi
  fi

  local arch_norm=""
  case "$arch_raw" in
    x86_64|amd64) arch_norm="amd64" ;;
    aarch64|arm64) arch_norm="arm64" ;;
    *) arch_norm="" ;;
  esac

  SUMMARY_OS="$os_pretty"
  SUMMARY_ARCH="${arch_norm:-$arch_raw}"

  if [ "$os_kernel" != "Linux" ] && [ "$os_kernel" != "Darwin" ]; then
    add_check "os" "fail" "Host OS & Architecture" \
      "Unsupported operating system: ${os_kernel} (${arch_raw})." \
      "Remote Bot Host requires a Linux or macOS host (amd64 / arm64) running Docker."
  elif [ -z "$arch_norm" ]; then
    add_check "os" "fail" "Host OS & Architecture" \
      "Unsupported CPU architecture: ${arch_raw} on ${os_pretty}." \
      "Prebuilt Bot Host Docker images support amd64 (x86_64) and arm64 (aarch64) only."
  else
    add_check "os" "pass" "Host OS & Architecture" "${os_pretty} (${arch_norm})"
  fi

  # 2. Docker Engine, Compose v2 & 3. Account Permissions
  local current_user
  current_user="$(whoami 2>/dev/null || id -un 2>/dev/null || echo unknown)"
  local current_uid
  current_uid="$(id -u 2>/dev/null || echo 1000)"
  SUMMARY_USER="$current_user"

  local install_parent
  install_parent="$(nearest_existing_dir "$INSTALL_DIR")"
  local dir_writable="0"
  if [ -e "$INSTALL_DIR" ]; then
    if [ -d "$INSTALL_DIR" ] && [ -w "$INSTALL_DIR" ]; then
      dir_writable="1"
    fi
  elif [ -w "$install_parent" ]; then
    dir_writable="1"
  fi

  local has_nopass_sudo="0"
  if [ "$current_uid" = "0" ] || sudo -n true >/dev/null 2>&1; then
    has_nopass_sudo="1"
  fi

  local docker_ok="0"
  local docker_perm_denied="0"
  local docker_info_err=""

  if [ "$RESOLVED_BACKEND" = "native" ]; then
    if ! command -v curl >/dev/null 2>&1; then
      add_check "docker" "fail" "Runtime Backend" \
        "curl is required to install Native Bot Host runtime." \
        "Install curl on this host and retry."
    elif ! command -v git >/dev/null 2>&1; then
      add_check "docker" "fail" "Runtime Backend" \
        "git is required to sync Native Bot Host runtime." \
        "Install git (macOS: xcode-select --install; Linux: sudo apt-get install -y git) and retry."
    elif ! command -v bun >/dev/null 2>&1 && ! command -v unzip >/dev/null 2>&1; then
      add_check "docker" "fail" "Runtime Backend" \
        "unzip is required to install Bun runtime on this host." \
        "Install unzip (e.g. sudo apt-get install -y unzip) or pre-install Bun, then retry."
    else
      add_check "docker" "pass" "Runtime Backend" \
        "Native Host Mode (${os_pretty}) — zero Docker required, direct host CPU/GPU & apps."
    fi
    if [ "$dir_writable" != "1" ]; then
      add_check "permissions" "fail" "Account & Directory Permissions" \
        "User '${current_user}' cannot write to install path ${INSTALL_DIR}." \
        "Fix directory ownership or pass a writable --dir path."
    else
      add_check "permissions" "pass" "Account & Directory Permissions" \
        "User '${current_user}' can run Native Bot Host in ${INSTALL_DIR}"
    fi
  elif ! command -v docker >/dev/null 2>&1; then
    local install_hint="curl -fsSL https://get.docker.com | sh && sudo usermod -aG docker ${current_user}"
    if [ "$os_kernel" = "Darwin" ]; then
      install_hint="Install OrbStack (https://orbstack.dev) or Docker Desktop on this Mac, then start it."
    fi
    add_check "docker" "fail" "Docker Engine & Compose v2" \
      "Docker CLI is not installed on this host." \
      "$install_hint"
  else
    if docker_info_err="$(docker info 2>&1 >/dev/null)"; then
      local docker_ver compose_ver
      docker_ver="$(docker version --format '{{.Server.Version}}' 2>/dev/null || echo unknown)"
      SUMMARY_DOCKER_VERSION="$docker_ver"
      if compose_ver="$(docker compose version --short 2>/dev/null)"; then
        SUMMARY_COMPOSE_VERSION="$compose_ver"
        docker_ok="1"
        add_check "docker" "pass" "Docker Engine & Compose v2" \
          "Docker ${docker_ver} · Compose v${compose_ver#v}"
      else
        add_check "docker" "fail" "Docker Engine & Compose v2" \
          "Docker ${docker_ver} is running, but the Compose v2 plugin ('docker compose') is missing." \
          "Install docker-compose-plugin (e.g. sudo apt-get install -y docker-compose-plugin)."
      fi
    else
      if printf '%s' "$docker_info_err" | grep -qiE 'permission denied|connect: permission'; then
        docker_perm_denied="1"
        add_check "docker" "warn" "Docker Engine & Compose v2" \
          "Docker CLI found, but daemon access was denied for user '${current_user}'." \
          "Grant '${current_user}' access to the docker group (see Account Permissions below)."
      else
        local start_hint="sudo systemctl enable --now docker"
        if [ "$os_kernel" = "Darwin" ]; then
          start_hint="Start OrbStack or Docker Desktop on this Mac and wait for the engine to become ready."
        fi
        add_check "docker" "fail" "Docker Engine & Compose v2" \
          "Docker daemon is not reachable (${docker_info_err%%$'\n'*})." \
          "$start_hint"
      fi
    fi
  fi

  if [ "$RESOLVED_BACKEND" != "native" ]; then
    if [ "$dir_writable" != "1" ]; then
      add_check "permissions" "fail" "Account & Directory Permissions" \
        "User '${current_user}' cannot write to install path ${INSTALL_DIR}." \
        "Fix directory ownership or pass a writable --dir path."
    elif [ "$docker_perm_denied" = "1" ]; then
      add_check "permissions" "fail" "Account & Directory Permissions" \
        "User '${current_user}' lacks permission to access /var/run/docker.sock." \
        "Run on server: sudo usermod -aG docker ${current_user} && newgrp docker (or reconnect SSH)."
    elif [ "$docker_ok" = "1" ]; then
      local perm_note="User '${current_user}' can manage Docker containers and write to ${INSTALL_DIR}"
      if [ "$current_uid" = "0" ]; then
        perm_note="${perm_note} (root)"
      elif [ "$has_nopass_sudo" = "1" ]; then
        perm_note="${perm_note} (docker group, sudo ready)"
      else
        perm_note="${perm_note} (docker group, no sudo needed)"
      fi
      add_check "permissions" "pass" "Account & Directory Permissions" "$perm_note"
    else
      add_check "permissions" "warn" "Account & Directory Permissions" \
        "Install directory ${INSTALL_DIR} is writable by '${current_user}', pending Docker daemon availability."
    fi
  fi

  # 4. Disk Space & Memory
  local disk_kb=""
  disk_kb="$(df -Pk "$install_parent" 2>/dev/null | awk 'NR==2 {print $4}' || true)"
  if [ -d /var/lib/docker ] && [ -r /var/lib/docker ]; then
    local docker_disk_kb=""
    docker_disk_kb="$(df -Pk /var/lib/docker 2>/dev/null | awk 'NR==2 {print $4}' || true)"
    if [ -n "$docker_disk_kb" ] && [ -n "$disk_kb" ] && [ "$docker_disk_kb" -lt "$disk_kb" ]; then
      disk_kb="$docker_disk_kb"
    fi
  fi

  local mem_mb=""
  if [ "$os_kernel" = "Linux" ] && [ -r /proc/meminfo ]; then
    local mem_kb
    mem_kb="$(awk '/^MemTotal:/ {print $2}' /proc/meminfo 2>/dev/null || true)"
    if [ -n "$mem_kb" ]; then
      mem_mb=$((mem_kb / 1024))
    fi
  elif [ "$os_kernel" = "Darwin" ]; then
    local mem_bytes
    mem_bytes="$(sysctl -n hw.memsize 2>/dev/null || true)"
    if [ -n "$mem_bytes" ]; then
      mem_mb=$((mem_bytes / 1024 / 1024))
    fi
  fi

  local disk_gb_str=""
  local mem_gb_str=""
  if [ -n "$disk_kb" ]; then
    disk_gb_str="$(LC_ALL=C awk -v kb="$disk_kb" 'BEGIN {printf "%.1f", kb / 1048576}')"
    SUMMARY_DISK_FREE_GB="$disk_gb_str"
  fi
  if [ -n "$mem_mb" ]; then
    mem_gb_str="$(LC_ALL=C awk -v mb="$mem_mb" 'BEGIN {printf "%.1f", mb / 1024}')"
    SUMMARY_MEM_GB="$mem_gb_str"
  fi

  local res_detail=""
  if [ -n "$disk_gb_str" ] && [ -n "$mem_gb_str" ]; then
    res_detail="${disk_gb_str} GB free disk · ${mem_gb_str} GB RAM"
  elif [ -n "$disk_gb_str" ]; then
    res_detail="${disk_gb_str} GB free disk"
  else
    res_detail="Could not determine disk/memory capacity"
  fi

  if [ "$RESOLVED_BACKEND" = "native" ]; then
    if [ -n "$disk_kb" ] && [ "$disk_kb" -lt 1048576 ]; then
      add_check "resources" "warn" "Disk Space & Memory" \
        "${res_detail} — low free disk space (< 1 GB)."
    else
      add_check "resources" "pass" "Disk Space & Memory" "$res_detail"
    fi
  elif [ -n "$disk_kb" ] && [ "$disk_kb" -lt 3145728 ]; then
    add_check "resources" "fail" "Disk Space & Memory" \
      "Only ${disk_gb_str} GB free disk space (at least 3 GB required for Bot Host + Desktop images)." \
      "Free disk space or run 'docker system prune -af' before deploying."
  elif [ -n "$disk_kb" ] && [ "$disk_kb" -lt 6291456 ]; then
    add_check "resources" "warn" "Disk Space & Memory" \
      "${res_detail} — disk space is tight (< 6 GB recommended for desktop containers)."
  elif [ -n "$mem_mb" ] && [ "$mem_mb" -lt 2048 ]; then
    add_check "resources" "warn" "Disk Space & Memory" \
      "${res_detail} — under 2 GB RAM; desktop bots may run slowly or hit OOM."
  else
    add_check "resources" "pass" "Disk Space & Memory" "$res_detail"
  fi

  # 5. Port Availability & Existing Stack Detection
  local port_num="${BIND_ADDR##*:}"
  port_num="${port_num:-18780}"
  local existing_omp="0"
  local legacy_conflict=""
  if [ "$RESOLVED_BACKEND" = "native" ]; then
    if { [ -f "$INSTALL_DIR/.env" ] && grep -qE '^OMP_BOT_BACKEND=native([[:space:]]|$)' "$INSTALL_DIR/.env" 2>/dev/null; } || [ -f "$HOME/Library/LaunchAgents/sh.omp.bot-host.plist" ] || [ -f "$HOME/.config/systemd/user/omp-bot-host.service" ]; then
      existing_omp="1"
      SUMMARY_EXISTING_STACK="true"
    elif command -v curl >/dev/null 2>&1 && curl -fsS --noproxy '*' --max-time 2 "http://127.0.0.1:${port_num}/health" 2>/dev/null | grep -q '"hostVersion"'; then
      existing_omp="1"
      SUMMARY_EXISTING_STACK="true"
    fi
  elif [ "$docker_ok" = "1" ]; then
    local omp_containers=""
    if [ -f "$INSTALL_DIR/compose.yml" ]; then
      omp_containers="$(docker compose -f "$INSTALL_DIR/compose.yml" ps -q host 2>/dev/null || true)"
    fi
    if [ -z "$omp_containers" ]; then
      omp_containers="$(docker ps -a --filter 'name=omp-bot-host-host' --format '{{.Names}}' 2>/dev/null || true)"
    fi
    if [ -n "$omp_containers" ]; then
      existing_omp="1"
      SUMMARY_EXISTING_STACK="true"
    elif command -v curl >/dev/null 2>&1 && curl -fsS --noproxy '*' --max-time 2 "http://127.0.0.1:${port_num}/health" 2>/dev/null | grep -q '"hostVersion"'; then
      existing_omp="1"
      SUMMARY_EXISTING_STACK="true"
    fi
    legacy_conflict="$(docker ps -a --filter 'network=omp-bot' --format '{{.Names}}' 2>/dev/null | grep -E '^bot-host-(supervisor|host|cloudflared)' | tr '\n' ' ' | sed 's/[[:space:]]*$//' || true)"
  fi

  if [ -n "$legacy_conflict" ]; then
    add_check "port" "warn" "Port & Existing Stack" \
      "Legacy conflicting containers detected on omp-bot network (${legacy_conflict}) — deploy will stop and remove them to prevent Supervisor 401 conflicts."
  elif [ "$existing_omp" = "1" ]; then
    add_check "port" "pass" "Port & Existing Stack" \
      "Existing omp Bot Host stack detected (port ${port_num}) — deploy will update in place and refresh pairing."
  else
    local port_in_use="0"
    if command -v ss >/dev/null 2>&1; then
      if ss -tlnH "sport = :${port_num}" 2>/dev/null | grep -q .; then
        port_in_use="1"
      fi
    elif command -v lsof >/dev/null 2>&1; then
      if lsof -nP -iTCP:"${port_num}" -sTCP:LISTEN >/dev/null 2>&1; then
        port_in_use="1"
      fi
    elif command -v netstat >/dev/null 2>&1; then
      if netstat -tln 2>/dev/null | grep -qE "[:.]${port_num}[[:space:]]"; then
        port_in_use="1"
      fi
    fi

    if [ "$port_in_use" = "1" ]; then
      add_check "port" "fail" "Port & Existing Stack" \
        "Port ${port_num} is already occupied by another process on this host." \
        "Free port ${port_num} or pass --bind 0.0.0.0:<other-port>."
    else
      add_check "port" "pass" "Port & Existing Stack" "Port ${port_num} is available."
    fi
  fi

  # 6. Network & Image Registry Reachability + Exposure Mode Validation
  if command -v tailscale >/dev/null 2>&1; then
    SUMMARY_TAILSCALE_IP="$(tailscale ip -4 2>/dev/null | head -n 1 || true)"
  fi

  if [ "$EXPOSURE_MODE" = "cloudflare-tunnel" ] && [ -n "$TUNNEL_TOKEN" ] && [ -z "$PUBLIC_URL" ]; then
    add_check "network" "fail" "Network & Image Registry" \
      "Named Cloudflare Tunnel token was provided without a Public Host URL." \
      "Fill in the Public Host URL (e.g. https://bots.example.com) in Advanced options, or clear the token to use Quick Tunnel."
  elif [ "$RESOLVED_BACKEND" = "native" ]; then
    add_check "network" "pass" "Network & Runtime" \
      "Native Host Mode — no Docker image pulls required."
  elif [ "$SKIP_PULL" = "1" ]; then
    add_check "network" "pass" "Network & Image Registry" "Image pull check skipped (--skip-pull)."
  else
    local ctrl_status="" desk_status="" net_issues=()
    if [[ "$CONTROL_IMAGE" == ghcr.io/* ]]; then
      ctrl_status="$(check_ghcr_manifest "$CONTROL_IMAGE")"
    else
      ctrl_status="custom"
    fi
    if [[ "$DESKTOP_IMAGE" == ghcr.io/* ]]; then
      desk_status="$(check_ghcr_manifest "$DESKTOP_IMAGE")"
    else
      desk_status="custom"
    fi

    local ghcr_unreachable="0"
    local ghcr_denied="0"
    local ghcr_missing="0"
    for st in "$ctrl_status" "$desk_status"; do
      case "$st" in
        unreachable|000) ghcr_unreachable="1" ;;
        401|403) ghcr_denied="1" ;;
        404) ghcr_missing="1" ;;
      esac
    done

    local cf_unreachable="0"
    if [ "$EXPOSURE_MODE" = "cloudflare-tunnel" ] && command -v curl >/dev/null 2>&1; then
      if ! curl -fsS --connect-timeout 6 --max-time 10 -o /dev/null "https://www.cloudflare.com" 2>/dev/null; then
        cf_unreachable="1"
      fi
    fi

    if [ "$ghcr_unreachable" = "1" ]; then
      add_check "network" "fail" "Network & Image Registry" \
        "Remote host cannot reach ghcr.io to pull Bot Host images." \
        "Verify outbound HTTPS/DNS or configure Docker HTTP/HTTPS proxy on the remote host."
    elif [ "$ghcr_denied" = "1" ]; then
      add_check "network" "fail" "Network & Image Registry" \
        "Registry denied anonymous pull (control=${ctrl_status}, desktop=${desk_status})." \
        "Make the GHCR packages public or run 'docker login ghcr.io' on the remote host."
    elif [ "$ghcr_missing" = "1" ]; then
      add_check "network" "fail" "Network & Image Registry" \
        "Requested image tag was not found in GHCR (control=${ctrl_status}, desktop=${desk_status})." \
        "Verify the image tags or publish the Bot Host images first."
    elif [ "$cf_unreachable" = "1" ]; then
      add_check "network" "fail" "Network & Image Registry" \
        "GHCR is reachable, but outbound HTTPS to Cloudflare failed." \
        "Switch exposure mode to IP / Tailscale Direct, or fix outbound HTTPS to Cloudflare."
    else
      local net_detail="GHCR images reachable"
      if [ "$ctrl_status" = "no-curl" ]; then
        net_detail="curl not installed on remote host — skipped pre-pull HTTP probe"
      elif [ "$EXPOSURE_MODE" = "cloudflare-tunnel" ]; then
        net_detail="GHCR images & Cloudflare HTTPS reachable"
      elif [ -n "$SUMMARY_TAILSCALE_IP" ]; then
        net_detail="GHCR images reachable · Tailscale IP ${SUMMARY_TAILSCALE_IP}"
      else
        net_detail="GHCR images reachable · Direct mode ready"
      fi
      add_check "network" "pass" "Network & Image Registry" "$net_detail"
    fi
  fi

  local ok_bool="true"
  if [ "$PREFLIGHT_FAILED" = "1" ]; then
    ok_bool="false"
  fi

  local summary_json="{"
  summary_json="${summary_json}\"os\":\"$(json_escape "$SUMMARY_OS")\""
  summary_json="${summary_json},\"arch\":\"$(json_escape "$SUMMARY_ARCH")\""
  summary_json="${summary_json},\"username\":\"$(json_escape "$SUMMARY_USER")\""
  if [ -n "$SUMMARY_DOCKER_VERSION" ]; then
    summary_json="${summary_json},\"dockerVersion\":\"$(json_escape "$SUMMARY_DOCKER_VERSION")\""
  fi
  if [ -n "$SUMMARY_COMPOSE_VERSION" ]; then
    summary_json="${summary_json},\"composeVersion\":\"$(json_escape "$SUMMARY_COMPOSE_VERSION")\""
  fi
  if [ -n "$SUMMARY_DISK_FREE_GB" ]; then
    summary_json="${summary_json},\"diskFreeGb\":${SUMMARY_DISK_FREE_GB}"
  fi
  if [ -n "$SUMMARY_MEM_GB" ]; then
    summary_json="${summary_json},\"memoryGb\":${SUMMARY_MEM_GB}"
  fi
  summary_json="${summary_json},\"existingStack\":${SUMMARY_EXISTING_STACK}"
  if [ -n "$SUMMARY_TAILSCALE_IP" ]; then
    summary_json="${summary_json},\"tailscaleIp\":\"$(json_escape "$SUMMARY_TAILSCALE_IP")\""
  fi
  summary_json="${summary_json},\"recommendedBackend\":\"$(json_escape "$RESOLVED_BACKEND")\""
  summary_json="${summary_json}}"

  echo "OMP_BOT_PREFLIGHT_JSON={\"ok\":${ok_bool},\"exposureMode\":\"$(json_escape "$EXPOSURE_MODE")\",\"summary\":${summary_json},\"checks\":[${PREFLIGHT_CHECKS_JSON}]}"
}

run_preflight

if [ "$PREFLIGHT_ONLY" = "1" ]; then
  exit 0
fi

if [ "$PREFLIGHT_FAILED" = "1" ]; then
  echo "[omp-bot-host] Preflight environment check failed:" >&2
  for msg in "${PREFLIGHT_FAIL_MESSAGES[@]}"; do
    echo "[omp-bot-host] $msg" >&2
  done
  exit 1
fi

has_systemd_user() {
  command -v systemctl >/dev/null 2>&1 || return 1
  local state=""
  state="$(systemctl --user is-system-running 2>/dev/null || true)"
  case "$state" in
    running|degraded|starting|maintenance) return 0 ;;
  esac
  systemctl --user show-environment >/dev/null 2>&1
}

has_macos_gui_session() {
  [ "$OS_KERNEL_INIT" = "Darwin" ] && launchctl print "gui/$(id -u)" >/dev/null 2>&1
}

detect_host_ip() {
  local ip="${SUMMARY_TAILSCALE_IP:-}"
  if [ -n "$ip" ]; then
    printf '%s' "$ip"
    return 0
  fi
  if [ "$OS_KERNEL_INIT" = "Darwin" ]; then
    ip="$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || true)"
    if [ -z "$ip" ] && command -v route >/dev/null 2>&1; then
      local default_if=""
      default_if="$(route -n get default 2>/dev/null | awk '/interface:/{print $2; exit}' || true)"
      if [ -n "$default_if" ]; then
        ip="$(ipconfig getifaddr "$default_if" 2>/dev/null || true)"
      fi
    fi
  else
    ip="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
    if [ -z "$ip" ] && command -v ip >/dev/null 2>&1; then
      ip="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src"){print $(i+1); exit}}' || true)"
    fi
  fi
  printf '%s' "$ip"
}

is_port_listening() {
  local port="$1"
  if command -v ss >/dev/null 2>&1; then
    ss -tlnH "sport = :${port}" 2>/dev/null | grep -q .
    return $?
  elif command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"${port}" -sTCP:LISTEN >/dev/null 2>&1
    return $?
  elif command -v curl >/dev/null 2>&1; then
    curl -fsS --noproxy '*' --max-time 1 "http://127.0.0.1:${port}/health" >/dev/null 2>&1
    return $?
  fi
  return 1
}

stop_pid_and_wait() {
  local pid_file="$1"
  local port="${2:-}"
  local old_pid=""
  if [ -f "$pid_file" ]; then
    old_pid="$(cat "$pid_file" 2>/dev/null || true)"
  fi
  if [ -n "$old_pid" ] && kill -0 "$old_pid" 2>/dev/null; then
    kill "$old_pid" 2>/dev/null || true
  fi
  local i=0
  while [ "$i" -lt 40 ]; do
    local pid_alive="0"
    if [ -n "$old_pid" ] && kill -0 "$old_pid" 2>/dev/null; then
      pid_alive="1"
      if [ "$i" -eq 28 ]; then
        kill -9 "$old_pid" 2>/dev/null || true
      fi
    fi
    local port_busy="0"
    if [ -n "$port" ] && is_port_listening "$port"; then
      port_busy="1"
    fi
    if [ "$pid_alive" = "0" ] && [ "$port_busy" = "0" ]; then
      break
    fi
    sleep 0.25
    i=$((i + 1))
  done
  rm -f "$pid_file"
}

stop_native_tunnel() {
  if [ "$OS_KERNEL_INIT" = "Darwin" ]; then
    local cf_plist="$HOME/Library/LaunchAgents/sh.omp.bot-host-tunnel.plist"
    launchctl bootout "gui/$(id -u)/sh.omp.bot-host-tunnel" 2>/dev/null || launchctl unload "$cf_plist" 2>/dev/null || true
    rm -f "$cf_plist"
  fi
  if command -v systemctl >/dev/null 2>&1; then
    local cf_unit="$HOME/.config/systemd/user/omp-bot-host-tunnel.service"
    if [ -f "$cf_unit" ] || has_systemd_user; then
      systemctl --user disable --now omp-bot-host-tunnel.service 2>/dev/null || systemctl --user stop omp-bot-host-tunnel.service 2>/dev/null || true
      rm -f "$cf_unit"
      systemctl --user daemon-reload 2>/dev/null || true
    fi
  fi
  stop_pid_and_wait "$INSTALL_DIR/cloudflared.pid"
  rm -f "$INSTALL_DIR/run-tunnel.sh" "$INSTALL_DIR/.tunnel.env"
}

stop_native_host_if_present() {
  local port="${1:-}"
  stop_native_tunnel
  if [ "$OS_KERNEL_INIT" = "Darwin" ]; then
    local plist="$HOME/Library/LaunchAgents/sh.omp.bot-host.plist"
    launchctl bootout "gui/$(id -u)/sh.omp.bot-host" 2>/dev/null || launchctl unload "$plist" 2>/dev/null || true
    rm -f "$plist"
  fi
  if command -v systemctl >/dev/null 2>&1; then
    local unit="$HOME/.config/systemd/user/omp-bot-host.service"
    if [ -f "$unit" ] || has_systemd_user; then
      systemctl --user disable --now omp-bot-host.service >/dev/null 2>&1 || systemctl --user stop omp-bot-host.service >/dev/null 2>&1 || true
      rm -f "$unit"
      systemctl --user daemon-reload >/dev/null 2>&1 || true
    fi
  fi
  stop_pid_and_wait "$INSTALL_DIR/bot-host.pid" "$port"
}

stop_docker_stack_if_present() {
  if [ -f "$INSTALL_DIR/compose.yml" ] && command -v docker >/dev/null 2>&1; then
    echo "[omp-bot-host] Stopping existing Docker Bot Host stack before switching to Native mode..."
    docker compose -f "$INSTALL_DIR/compose.yml" --profile tunnel --profile tunnel-named down >/dev/null 2>&1 || true
  fi
}

describe_port_holder() {
  local port="$1"
  if command -v ss >/dev/null 2>&1; then
    ss -tlnp "sport = :${port}" 2>/dev/null | tail -n +2 | head -n 2 | tr '\n' ' ' | sed 's/[[:space:]]\+/ /g; s/^ //; s/ $//'
  elif command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"${port}" -sTCP:LISTEN 2>/dev/null | tail -n +2 | head -n 2 | awk '{print $1 "(pid=" $2 ")"}' | tr '\n' ' ' | sed 's/^ //; s/ $//'
  fi
}

resolve_utf8_locale() {
  case "${LC_ALL:-${LANG:-}}" in
    *.UTF-8|*.utf8)
      printf '%s' "${LC_ALL:-${LANG:-}}"
      return 0
      ;;
  esac
  if command -v locale >/dev/null 2>&1; then
    local available=""
    available="$(locale -a 2>/dev/null || true)"
    for cand in C.UTF-8 C.utf8 en_US.UTF-8 en_US.utf8; do
      if printf '%s\n' "$available" | grep -Fxq "$cand"; then
        printf '%s' "$cand"
        return 0
      fi
    done
  fi
  printf '%s' "C.UTF-8"
}

install_native_host() {
  echo "[phase:uploading-config] Preparing Native Bot Host in $INSTALL_DIR..."
  mkdir -p "$INSTALL_DIR/data" "$INSTALL_DIR/logs" "$INSTALL_DIR/bin"
  chmod 700 "$INSTALL_DIR" "$INSTALL_DIR/data" "$INSTALL_DIR/logs"

  # 1. Ensure bun is installed
  if ! command -v bun >/dev/null 2>&1; then
    echo "[phase:pulling-images] Installing Bun runtime..."
    curl -fsSL https://bun.sh/install | bash
    export PATH="$HOME/.bun/bin:$PATH"
  fi
  BUN_BIN="$(command -v bun)"

  # 2. Sync ONLY bot-host + shared TypeScript sources via git sparse-checkout (cone mode: directories only, zero Electron / bun install!)
  APP_DIR="$INSTALL_DIR/app"
  echo "[phase:pulling-images] Syncing lightweight Bot Host runtime (zero Docker, zero Electron)..."
  if [ -d "$APP_DIR/.git" ]; then
    GIT_TERMINAL_PROMPT=0 git -C "$APP_DIR" sparse-checkout set src/main src/shared >/dev/null 2>&1 || true
    GIT_TERMINAL_PROMPT=0 git -C "$APP_DIR" fetch -q --depth=1 origin main
    GIT_TERMINAL_PROMPT=0 git -C "$APP_DIR" reset -q --hard origin/main
  else
    rm -rf "$APP_DIR"
    if GIT_TERMINAL_PROMPT=0 git clone -q --depth=1 --filter=blob:none --sparse "$GUI_REPO_URL" "$APP_DIR" 2>/dev/null; then
      GIT_TERMINAL_PROMPT=0 git -C "$APP_DIR" sparse-checkout set src/main src/shared >/dev/null 2>&1 || true
    else
      rm -rf "$APP_DIR"
      GIT_TERMINAL_PROMPT=0 git clone -q --depth=1 "$GUI_REPO_URL" "$APP_DIR"
    fi
  fi

  # 3. Ensure our fork omp CLI sidecar (with get_mcp_servers/get_plugins/get_marketplaces RPC support) is provisioned
  echo "[phase:pulling-images] Verifying omp CLI sidecar (with connector/MCP/plugin RPC support)..."
  CURRENT_OMP_BIN="${OMP_BOT_BIN:-$(command -v omp || true)}"
  EXPLICIT_OMP_BIN_FLAG="0"
  if [ -n "${OMP_BOT_BIN:-}" ]; then
    EXPLICIT_OMP_BIN_FLAG="1"
  fi
  OMP_PROBE_OUT="$(cd "$APP_DIR" && "$BUN_BIN" -e '
    import { ensureNativeForkOmpBinary } from "./src/main/bot-host/native-omp-provisioner";
    const res = await ensureNativeForkOmpBinary({
      currentBin: process.argv[1] || "",
      hostDir: process.argv[2],
      explicitBin: process.argv[3] === "1",
    });
    const diag = (res.diagnostic || "").replace(/[\r\n|]+/g, " ").trim();
    process.stdout.write(`${res.supportsConnectorRpc ? "1" : "0"}|${res.source}|${res.binPath}|${diag}`);
  ' "$CURRENT_OMP_BIN" "$INSTALL_DIR" "$EXPLICIT_OMP_BIN_FLAG" 2>/dev/null || true)"
  IFS='|' read -r OMP_SUPPORTS_RPC OMP_SOURCE OMP_BIN OMP_DIAG <<< "$OMP_PROBE_OUT" || true
  OMP_SUPPORTS_RPC="${OMP_SUPPORTS_RPC:-0}"
  OMP_BIN="${OMP_BIN:-}"
  OMP_DIAG="${OMP_DIAG:-}"
  if [ "$OMP_SUPPORTS_RPC" != "1" ] && [ -n "$OMP_DIAG" ]; then
    echo "[omp-bot-host] Sidecar auto-provision note: $OMP_DIAG" >&2
  fi
  if [ -z "$OMP_BIN" ] || [ ! -x "$OMP_BIN" ]; then
    if ! command -v omp >/dev/null 2>&1; then
      echo "[phase:pulling-images] Falling back to npm omp CLI installation..."
      NPM_FALLBACK_OK="0"
      for npm_attempt in 1 2; do
        if "$BUN_BIN" install -g @oh-my-pi/pi-coding-agent; then
          NPM_FALLBACK_OK="1"
          break
        fi
        if [ "$npm_attempt" -lt 2 ]; then
          echo "[omp-bot-host] npm install attempt ${npm_attempt} failed, retrying..." >&2
          sleep 2
        fi
      done
      if [ "$NPM_FALLBACK_OK" != "1" ]; then
        echo "[omp-bot-host] Failed to provision omp CLI: fork sidecar download (${OMP_DIAG:-unavailable}) and npm fallback both failed." >&2
        echo "[omp-bot-host] Remediation: ensure outbound HTTPS access to GitHub/npm (or configure proxy), install omp.app on this Mac, or re-deploy from omp GUI so it pushes the local sidecar directly over SSH." >&2
        exit 1
      fi
      export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH"
    fi
    OMP_BIN="${OMP_BOT_BIN:-$(command -v omp || true)}"
    OMP_SUPPORTS_RPC="0"
  fi
  if [ -z "$OMP_BIN" ] || [ ! -x "$OMP_BIN" ]; then
    echo "[omp-bot-host] Failed to locate executable 'omp' CLI after installation." >&2
    exit 1
  fi
  if [ "$OMP_SUPPORTS_RPC" != "1" ]; then
    echo "[omp-bot-host] Warning: omp binary at $OMP_BIN lacks connector/plugin RPC support; install omp.app or check GitHub Release access to enable remote Connectors." >&2
  fi
  OMP_CHECK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/omp-ver-XXXXXX")"
  CLEANUP_DIRS+=("$OMP_CHECK_DIR")
  if ! PI_CODING_AGENT_DIR="$OMP_CHECK_DIR" OMP_CODING_AGENT_DIR="$OMP_CHECK_DIR" "$OMP_BIN" --version >/dev/null 2>&1; then
    rm -rf "$OMP_CHECK_DIR"
    echo "[omp-bot-host] 'omp' binary at $OMP_BIN failed health check." >&2
    exit 1
  fi
  rm -rf "$OMP_CHECK_DIR"

  # 4. Safely merge local agent seed (agent.db, models.yml, mcp.json, skills, installed plugins) into ~/.omp without clobbering existing credentials
  if [ -n "${OMP_BOT_AGENT_SEED_TGZ_B64:-}" ]; then
    mkdir -p "$HOME/.omp/agent"
    chmod 700 "$HOME/.omp/agent"
    SEED_ERR=""
    if ! SEED_ERR="$(cd "$APP_DIR" && printf '%s' "$OMP_BOT_AGENT_SEED_TGZ_B64" | "$BUN_BIN" -e '
      import { NativeHostSupervisor } from "./src/main/bot-host/native-supervisor";
      const b64 = (await new Response(Bun.stdin.stream()).text()).trim();
      if (b64) {
        const sup = new NativeHostSupervisor({ dataDir: process.argv[1], agentDir: process.argv[2] });
        await sup.applyAgentSeed(b64);
      }
    ' "$INSTALL_DIR/data" "$HOME/.omp/agent" 2>&1)"; then
      echo "[omp-bot-host] Warning: local agent seed merge failed: ${SEED_ERR:-unknown error}" >&2
    fi
    unset OMP_BOT_AGENT_SEED_TGZ_B64
  fi

  BIND_HOST="${BIND_ADDR%:*}"
  if [ "$BIND_HOST" = "$BIND_ADDR" ] || [ -z "$BIND_HOST" ]; then
    BIND_HOST="$( [ "$EXPOSURE_MODE" = "direct" ] && echo "0.0.0.0" || echo "127.0.0.1" )"
  fi
  PORT_NUM="${BIND_ADDR##*:}"
  PORT_NUM="${PORT_NUM:-18780}"
  LOG_FILE="$INSTALL_DIR/logs/bot-host.log"
  TUNNEL_LOG="$INSTALL_DIR/logs/cloudflared.log"
  SAFE_UTF8_LOCALE="$(resolve_utf8_locale)"

  # Preserve proxy settings, trust-proxy, and recovery token across Native redeploys.
  NATIVE_ENV_FILE="$INSTALL_DIR/.env"
  NATIVE_HTTP_PROXY="${HTTP_PROXY:-$(read_env_file_var "$NATIVE_ENV_FILE" HTTP_PROXY)}"
  NATIVE_HTTPS_PROXY="${HTTPS_PROXY:-$(read_env_file_var "$NATIVE_ENV_FILE" HTTPS_PROXY)}"
  NATIVE_ALL_PROXY="${ALL_PROXY:-$(read_env_file_var "$NATIVE_ENV_FILE" ALL_PROXY)}"
  NATIVE_PI_PROXY="${PI_PROXY:-$(read_env_file_var "$NATIVE_ENV_FILE" PI_PROXY)}"
  NATIVE_HTTP_PROXY_LOWER="${http_proxy:-$(read_env_file_var "$NATIVE_ENV_FILE" http_proxy)}"
  NATIVE_HTTPS_PROXY_LOWER="${https_proxy:-$(read_env_file_var "$NATIVE_ENV_FILE" https_proxy)}"
  NATIVE_ALL_PROXY_LOWER="${all_proxy:-$(read_env_file_var "$NATIVE_ENV_FILE" all_proxy)}"
  NATIVE_NO_PROXY="$(merge_no_proxy "${NO_PROXY:-}" "${no_proxy:-}" "$(read_env_file_var "$NATIVE_ENV_FILE" NO_PROXY)" "$(read_env_file_var "$NATIVE_ENV_FILE" no_proxy)")"
  NATIVE_TRUST_PROXY="${OMP_BOT_TRUST_PROXY:-$(read_env_file_var "$NATIVE_ENV_FILE" OMP_BOT_TRUST_PROXY)}"
  NATIVE_RECOVERY_TOKEN="${OMP_BOT_RECOVERY_TOKEN:-$(read_env_file_var "$NATIVE_ENV_FILE" OMP_BOT_RECOVERY_TOKEN)}"

  # Record whether a Named Tunnel was previously configured BEFORE mutating .tunnel.env.
  PREV_WAS_NAMED_TUNNEL="0"
  if [ -f "$INSTALL_DIR/.tunnel.env" ]; then
    PREV_WAS_NAMED_TUNNEL="1"
  fi

  # Quote every value cleanly in .env (0600)
  {
    printf 'OMP_BOT_BACKEND=%q\n' "native"
    printf 'OMP_BOT_HOST=%q\n' "$BIND_HOST"
    printf 'OMP_BOT_PORT=%q\n' "$PORT_NUM"
    printf 'OMP_BOT_BIND=%q\n' "${BIND_HOST}:${PORT_NUM}"
    printf 'OMP_BOT_DATA_DIR=%q\n' "$INSTALL_DIR/data"
    printf 'OMP_BOT_HOST_DIR=%q\n' "$INSTALL_DIR"
    printf 'OMP_BOT_DB=%q\n' "$INSTALL_DIR/data/bot-host.db"
    printf 'OMP_BOT_BIN=%q\n' "$OMP_BIN"
    printf 'LANG=%q\n' "$SAFE_UTF8_LOCALE"
    [ -n "$NATIVE_TRUST_PROXY" ] && printf 'OMP_BOT_TRUST_PROXY=%q\n' "$NATIVE_TRUST_PROXY"
    [ -n "$NATIVE_RECOVERY_TOKEN" ] && printf 'OMP_BOT_RECOVERY_TOKEN=%q\n' "$NATIVE_RECOVERY_TOKEN"
    [ -n "$NATIVE_HTTP_PROXY" ] && printf 'HTTP_PROXY=%q\n' "$NATIVE_HTTP_PROXY"
    [ -n "$NATIVE_HTTPS_PROXY" ] && printf 'HTTPS_PROXY=%q\n' "$NATIVE_HTTPS_PROXY"
    [ -n "$NATIVE_ALL_PROXY" ] && printf 'ALL_PROXY=%q\n' "$NATIVE_ALL_PROXY"
    [ -n "$NATIVE_PI_PROXY" ] && printf 'PI_PROXY=%q\n' "$NATIVE_PI_PROXY"
    [ -n "$NATIVE_HTTP_PROXY_LOWER" ] && printf 'http_proxy=%q\n' "$NATIVE_HTTP_PROXY_LOWER"
    [ -n "$NATIVE_HTTPS_PROXY_LOWER" ] && printf 'https_proxy=%q\n' "$NATIVE_HTTPS_PROXY_LOWER"
    [ -n "$NATIVE_ALL_PROXY_LOWER" ] && printf 'all_proxy=%q\n' "$NATIVE_ALL_PROXY_LOWER"
    printf 'NO_PROXY=%q\n' "$NATIVE_NO_PROXY"
    printf 'no_proxy=%q\n' "$NATIVE_NO_PROXY"
  } > "$INSTALL_DIR/.env"
  chmod 600 "$INSTALL_DIR/.env"

  if [ -n "$TUNNEL_TOKEN" ]; then
    printf 'TUNNEL_TOKEN=%q\n' "$TUNNEL_TOKEN" > "$INSTALL_DIR/.tunnel.env"
    chmod 600 "$INSTALL_DIR/.tunnel.env"
  elif [ "$EXPOSURE_MODE" = "cloudflare-tunnel" ] && [ -n "$PUBLIC_URL" ] && [ -f "$INSTALL_DIR/.tunnel.env" ]; then
    # Preserve existing Named Tunnel token across SSH upgrades when caller omits TUNNEL_TOKEN.
    :
  else
    rm -f "$INSTALL_DIR/.tunnel.env"
  fi

  cat > "$INSTALL_DIR/run.sh" <<EOF
#!/usr/bin/env bash
set -euo pipefail
if [ -n "\${OMP_BOT_LOG_FILE:-}" ]; then
  mkdir -p "\$(dirname "\$OMP_BOT_LOG_FILE")"
  exec >> "\$OMP_BOT_LOG_FILE" 2>&1
fi
export PATH="$HOME/.bun/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:\$PATH"
export LANG="$SAFE_UTF8_LOCALE"
set -a
. "$INSTALL_DIR/.env"
set +a
cd "$APP_DIR"
exec "$BUN_BIN" run src/main/bot-host/index.ts
EOF
  chmod +x "$INSTALL_DIR/run.sh"

  # In-place self-upgrade script (used by POST /api/host/upgrade) — zero bun install!
  cat > "$INSTALL_DIR/upgrade.sh" <<EOF
#!/usr/bin/env bash
# omp-upgrade-v2
set -euo pipefail
UPGRADE_LOG_FILE="\${OMP_UPGRADE_LOG_FILE:-$INSTALL_DIR/logs/upgrade.log}"
if [ -n "\${OMP_UPGRADE_LOG_FILE:-}" ] || [ ! -t 1 ]; then
  mkdir -p "\$(dirname "\$UPGRADE_LOG_FILE")" 2>/dev/null || true
  exec >> "\$UPGRADE_LOG_FILE" 2>&1
fi
export PATH="$HOME/.bun/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:\$PATH"
GIT_TERMINAL_PROMPT=0 git -C "$APP_DIR" sparse-checkout set src/main src/shared >/dev/null 2>&1 || true
GIT_TERMINAL_PROMPT=0 git -C "$APP_DIR" fetch -q --depth=1 origin main && GIT_TERMINAL_PROMPT=0 git -C "$APP_DIR" reset -q --hard origin/main
# Refresh managed fork omp sidecar if a newer digest is published, and keep .env's OMP_BOT_BIN in sync.
if [ -f "$INSTALL_DIR/.env" ]; then
  set -a
  . "$INSTALL_DIR/.env"
  set +a
fi
NEXT_OMP_BIN="\$(cd "$APP_DIR" && "$BUN_BIN" -e '
  import { ensureNativeForkOmpBinary } from "./src/main/bot-host/native-omp-provisioner";
  const res = await ensureNativeForkOmpBinary({
    currentBin: process.env.OMP_BOT_BIN || "",
    hostDir: process.argv[1],
    forceCheckUpdate: true,
  });
  if (res.supportsConnectorRpc && res.binPath) process.stdout.write(res.binPath);
' "$INSTALL_DIR" 2>/dev/null || true)"
if [ -n "\$NEXT_OMP_BIN" ] && [ -x "\$NEXT_OMP_BIN" ] && [ -f "$INSTALL_DIR/.env" ]; then
  TMP_ENV="$INSTALL_DIR/.env.tmp.\$\$"
  grep -v '^OMP_BOT_BIN=' "$INSTALL_DIR/.env" > "\$TMP_ENV" || true
  printf 'OMP_BOT_BIN=%q\n' "\$NEXT_OMP_BIN" >> "\$TMP_ENV"
  chmod 600 "\$TMP_ENV"
  mv -f "\$TMP_ENV" "$INSTALL_DIR/.env"
fi
has_systemd_user_upgrade() {
  command -v systemctl >/dev/null 2>&1 || return 1
  local state=""
  state="\$(systemctl --user is-system-running 2>/dev/null || true)"
  case "\$state" in
    running|degraded|starting|maintenance) return 0 ;;
  esac
  systemctl --user show-environment >/dev/null 2>&1
}
port_listening_upgrade() {
  local p="$PORT_NUM"
  if command -v ss >/dev/null 2>&1; then
    ss -tlnH "sport = :\${p}" 2>/dev/null | grep -q .
    return \$?
  elif command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"\${p}" -sTCP:LISTEN >/dev/null 2>&1
    return \$?
  elif command -v curl >/dev/null 2>&1; then
    curl -fsS --noproxy '*' --max-time 1 "http://127.0.0.1:\${p}/health" >/dev/null 2>&1
    return \$?
  fi
  return 1
}
if [ "\$(uname -s)" = "Darwin" ] && [ -f "$HOME/Library/LaunchAgents/sh.omp.bot-host.plist" ] && launchctl print "gui/\$(id -u)" >/dev/null 2>&1; then
  launchctl kickstart -k "gui/\$(id -u)/sh.omp.bot-host" 2>/dev/null || {
    launchctl bootout "gui/\$(id -u)/sh.omp.bot-host" 2>/dev/null || launchctl unload "$HOME/Library/LaunchAgents/sh.omp.bot-host.plist" 2>/dev/null || true
    sleep 1
    launchctl bootstrap "gui/\$(id -u)" "$HOME/Library/LaunchAgents/sh.omp.bot-host.plist" 2>/dev/null || launchctl load -w "$HOME/Library/LaunchAgents/sh.omp.bot-host.plist"
  }
elif [ -f "$HOME/.config/systemd/user/omp-bot-host.service" ] && has_systemd_user_upgrade; then
  SERVICE_UNIT="$HOME/.config/systemd/user/omp-bot-host.service"
  if ! grep -Eq '^[[:space:]]*KillMode=process([[:space:]]|$)' "\$SERVICE_UNIT" 2>/dev/null; then
    TMP_UNIT="\${SERVICE_UNIT}.tmp.\$\$"
    if awk '
      BEGIN { inserted = 0 }
      /^[[:space:]]*KillMode=/ { next }
      { print }
      !inserted && /^\[Service\][[:space:]]*\$/ {
        print "KillMode=process"
        inserted = 1
      }
    ' "\$SERVICE_UNIT" > "\$TMP_UNIT" && [ -s "\$TMP_UNIT" ]; then
      mv -f "\$TMP_UNIT" "\$SERVICE_UNIT"
      systemctl --user daemon-reload >/dev/null 2>&1 || true
    else
      rm -f "\$TMP_UNIT"
    fi
  fi
  systemctl --user restart --no-block omp-bot-host.service
else
  OLD_PID=""
  if [ -f "$INSTALL_DIR/bot-host.pid" ]; then
    OLD_PID="\$(cat "$INSTALL_DIR/bot-host.pid" 2>/dev/null || true)"
  fi
  if [ -n "\$OLD_PID" ] && kill -0 "\$OLD_PID" 2>/dev/null; then
    kill "\$OLD_PID" 2>/dev/null || true
  fi
  i=0
  while [ "\$i" -lt 40 ]; do
    pid_alive="0"
    if [ -n "\$OLD_PID" ] && kill -0 "\$OLD_PID" 2>/dev/null; then
      pid_alive="1"
      if [ "\$i" -eq 28 ]; then
        kill -9 "\$OLD_PID" 2>/dev/null || true
      fi
    fi
    port_busy="0"
    if port_listening_upgrade; then
      port_busy="1"
    fi
    if [ "\$pid_alive" = "0" ] && [ "\$port_busy" = "0" ]; then
      break
    fi
    sleep 0.25
    i=\$((i + 1))
  done
  rm -f "$INSTALL_DIR/bot-host.pid"
  nohup "$INSTALL_DIR/run.sh" >> "$LOG_FILE" 2>&1 </dev/null &
  echo \$! > "$INSTALL_DIR/bot-host.pid"
fi
EOF
  chmod +x "$INSTALL_DIR/upgrade.sh"

  echo "[phase:starting-services] Starting Native Bot Host service..."
  # Stop any prior Docker stack in $INSTALL_DIR so port $PORT_NUM is never held by an old Docker host container.
  stop_docker_stack_if_present
  SYSTEMD_ACTIVE="0"
  if [ "$OS_KERNEL_INIT" = "Darwin" ]; then
    PLIST_PATH="$HOME/Library/LaunchAgents/sh.omp.bot-host.plist"
    mkdir -p "$HOME/Library/LaunchAgents"
    # Stop existing launchd / nohup instances BEFORE truncating log file so stale pairing codes never leak.
    launchctl bootout "gui/$(id -u)/sh.omp.bot-host" 2>/dev/null || launchctl unload "$PLIST_PATH" 2>/dev/null || true
    stop_pid_and_wait "$INSTALL_DIR/bot-host.pid" "$PORT_NUM"
    : > "$LOG_FILE"
    LAUNCHD_STARTED="0"
    if has_macos_gui_session; then
      cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>sh.omp.bot-host</string>
  <key>ProgramArguments</key>
  <array><string>/usr/bin/env</string><string>bash</string><string>$INSTALL_DIR/run.sh</string></array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>LANG</key><string>$SAFE_UTF8_LOCALE</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>AbandonProcessGroup</key><true/>
  <key>StandardOutPath</key><string>$LOG_FILE</string>
  <key>StandardErrorPath</key><string>$LOG_FILE</string>
</dict>
</plist>
EOF
      if launchctl bootstrap "gui/$(id -u)" "$PLIST_PATH" 2>/dev/null || launchctl load -w "$PLIST_PATH" 2>/dev/null; then
        LAUNCHD_STARTED="1"
      fi
    fi
    if [ "$LAUNCHD_STARTED" != "1" ]; then
      echo "[omp-bot-host] macOS GUI launchd session unavailable (headless SSH); starting Native Bot Host in background..."
      rm -f "$PLIST_PATH"
      nohup "$INSTALL_DIR/run.sh" >> "$LOG_FILE" 2>&1 </dev/null &
      echo $! > "$INSTALL_DIR/bot-host.pid"
    fi
  elif has_systemd_user; then
    UNIT_DIR="$HOME/.config/systemd/user"
    mkdir -p "$UNIT_DIR"
    systemctl --user stop omp-bot-host.service >/dev/null 2>&1 || true
    stop_pid_and_wait "$INSTALL_DIR/bot-host.pid" "$PORT_NUM"
    : > "$LOG_FILE"
    cat > "$UNIT_DIR/omp-bot-host.service" <<EOF
[Unit]
Description=omp Native Bot Host
After=network-online.target

[Service]
Type=simple
KillMode=process
Environment="OMP_BOT_LOG_FILE=$LOG_FILE"
ExecStart=/usr/bin/env bash "$INSTALL_DIR/run.sh"
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
EOF
    if systemctl --user daemon-reload >/dev/null 2>&1 \
      && systemctl --user enable -q omp-bot-host.service >/dev/null 2>&1 \
      && systemctl --user restart omp-bot-host.service >/dev/null 2>&1; then
      SYSTEMD_ACTIVE="1"
      if command -v loginctl >/dev/null 2>&1; then
        loginctl enable-linger "$(whoami)" >/dev/null 2>&1 || true
      fi
    else
      echo "[omp-bot-host] systemd --user start failed; falling back to background process..."
      nohup "$INSTALL_DIR/run.sh" >> "$LOG_FILE" 2>&1 </dev/null &
      echo $! > "$INSTALL_DIR/bot-host.pid"
    fi
  else
    stop_pid_and_wait "$INSTALL_DIR/bot-host.pid" "$PORT_NUM"
    : > "$LOG_FILE"
    nohup "$INSTALL_DIR/run.sh" >> "$LOG_FILE" 2>&1 </dev/null &
    echo $! > "$INSTALL_DIR/bot-host.pid"
  fi

  echo "[phase:waiting-tunnel] Waiting for pairing code and endpoint..."
  PAIRING_CODE=""
  for _ in $(seq 1 40); do
    PAIRING_CODE="$(grep -oE 'pairing code [A-Z0-9]{6,16}' "$LOG_FILE" 2>/dev/null | tail -n 1 | awk '{print $3}' || true)"
    if [ -n "$PAIRING_CODE" ]; then
      break
    fi
    sleep 1
  done
  if [ -z "$PAIRING_CODE" ]; then
    LOG_TAIL="$(tail -n 10 "$LOG_FILE" 2>/dev/null | tr '\r' '\n' | grep -v '^[[:space:]]*$' | tail -n 6 || true)"
    if [ -z "$LOG_TAIL" ] && [ "$SYSTEMD_ACTIVE" = "1" ] && command -v journalctl >/dev/null 2>&1; then
      LOG_TAIL="$(journalctl --user -u omp-bot-host.service -n 8 --no-pager -o cat 2>/dev/null | grep -v '^[[:space:]]*$' | tail -n 6 || true)"
    fi
    PORT_HOLDER=""
    if is_port_listening "$PORT_NUM"; then
      PORT_HOLDER="$(describe_port_holder "$PORT_NUM" || true)"
    fi
    echo "[omp-bot-host] Timed out waiting for native Bot Host pairing code (port ${PORT_NUM})." >&2
    if [ -n "$PORT_HOLDER" ]; then
      echo "[omp-bot-host] Port ${PORT_NUM} is already in use by: ${PORT_HOLDER}" >&2
    fi
    if [ -n "$LOG_TAIL" ]; then
      while IFS= read -r err_line; do
        echo "[omp-bot-host] ${err_line}" >&2
      done <<< "$LOG_TAIL"
    else
      echo "[omp-bot-host] No output recorded in $LOG_FILE." >&2
    fi
    exit 1
  fi

  HOST_URL="$PUBLIC_URL"
  # Launch cloudflared whenever cloudflare-tunnel mode is requested (including Named Tunnel with PUBLIC_URL!).
  if [ "$EXPOSURE_MODE" = "cloudflare-tunnel" ]; then
    CF_BIN="$(command -v cloudflared || true)"
    if [ -z "$CF_BIN" ] && [ -x "$INSTALL_DIR/bin/cloudflared" ]; then
      CF_BIN="$INSTALL_DIR/bin/cloudflared"
    fi
    if [ -z "$CF_BIN" ] && [ "$OS_KERNEL_INIT" = "Darwin" ]; then
      if command -v brew >/dev/null 2>&1; then
        brew install cloudflared >/dev/null 2>&1 || true
        CF_BIN="$(command -v cloudflared || true)"
      fi
      if [ -z "$CF_BIN" ]; then
        CF_ARCH="amd64"
        case "$(uname -m 2>/dev/null || echo x86_64)" in
          aarch64|arm64) CF_ARCH="arm64" ;;
        esac
        echo "[phase:waiting-tunnel] Downloading cloudflared (darwin-${CF_ARCH})..."
        CF_TMP="$(mktemp -d "${TMPDIR:-/tmp}/omp-cf-XXXXXX")"
        if curl -fsSL "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-darwin-${CF_ARCH}.tgz" -o "$CF_TMP/cloudflared.tgz" \
          && tar -xzf "$CF_TMP/cloudflared.tgz" -C "$CF_TMP" \
          && [ -f "$CF_TMP/cloudflared" ]; then
          mv "$CF_TMP/cloudflared" "$INSTALL_DIR/bin/cloudflared"
          chmod +x "$INSTALL_DIR/bin/cloudflared"
          CF_BIN="$INSTALL_DIR/bin/cloudflared"
        fi
        rm -rf "$CF_TMP"
      fi
    elif [ -z "$CF_BIN" ] && [ "$OS_KERNEL_INIT" = "Linux" ]; then
      CF_ARCH="amd64"
      case "$(uname -m 2>/dev/null || echo x86_64)" in
        aarch64|arm64) CF_ARCH="arm64" ;;
      esac
      echo "[phase:waiting-tunnel] Downloading cloudflared (${CF_ARCH})..."
      if curl -fsSL "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${CF_ARCH}" -o "$INSTALL_DIR/bin/cloudflared"; then
        chmod +x "$INSTALL_DIR/bin/cloudflared"
        CF_BIN="$INSTALL_DIR/bin/cloudflared"
      fi
    fi
    if [ -z "$CF_BIN" ]; then
      echo "[omp-bot-host] cloudflared could not be installed for cloudflare-tunnel mode. Install cloudflared or use --mode direct." >&2
      exit 1
    fi

    TUNNEL_ORIGIN_HOST="127.0.0.1"
    if [ -n "$BIND_HOST" ] && [ "$BIND_HOST" != "0.0.0.0" ] && [ "$BIND_HOST" != "::" ] && [ "$BIND_HOST" != "[::]" ]; then
      TUNNEL_ORIGIN_HOST="$BIND_HOST"
    fi
    # Check whether the PREVIOUS tunnel script was already a Quick Tunnel targeting the same origin
    # BEFORE overwriting run-tunnel.sh (and verify we were not previously running a Named Tunnel).
    CF_SAME_ORIGIN="0"
    if [ "$PREV_WAS_NAMED_TUNNEL" = "0" ] \
      && [ -f "$INSTALL_DIR/run-tunnel.sh" ] \
      && grep -Fq "http://${TUNNEL_ORIGIN_HOST}:${PORT_NUM}" "$INSTALL_DIR/run-tunnel.sh" 2>/dev/null; then
      CF_SAME_ORIGIN="1"
    fi
    cat > "$INSTALL_DIR/run-tunnel.sh" <<EOF
#!/usr/bin/env bash
set -euo pipefail
if [ -n "\${OMP_BOT_TUNNEL_LOG_FILE:-}" ]; then
  mkdir -p "\$(dirname "\$OMP_BOT_TUNNEL_LOG_FILE")"
  exec >> "\$OMP_BOT_TUNNEL_LOG_FILE" 2>&1
fi
if [ -f "$INSTALL_DIR/.tunnel.env" ]; then
  set -a
  . "$INSTALL_DIR/.tunnel.env"
  set +a
  exec "$CF_BIN" tunnel --no-autoupdate run
else
  exec "$CF_BIN" tunnel --no-autoupdate --url "http://${TUNNEL_ORIGIN_HOST}:${PORT_NUM}"
fi
EOF
    chmod +x "$INSTALL_DIR/run-tunnel.sh"

    # Preserve active Quick Tunnel URL on SSH redeploy when cloudflared is already running for the same origin port.
    NATIVE_CF_REUSED="0"
    if [ -z "$TUNNEL_TOKEN" ] && [ -z "$PUBLIC_URL" ] && [ ! -f "$INSTALL_DIR/.tunnel.env" ]; then
      EXISTING_CF_URL=""
      if [ -f "$INSTALL_DIR/.tunnel-url" ]; then
        EXISTING_CF_URL="$(tr -d ' \r\n' < "$INSTALL_DIR/.tunnel-url" 2>/dev/null || true)"
      fi
      if [ -z "$EXISTING_CF_URL" ]; then
        EXISTING_CF_URL="$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "$TUNNEL_LOG" 2>/dev/null | tail -n 1 || true)"
      fi
      CF_ALIVE="0"
      if [ "$OS_KERNEL_INIT" = "Darwin" ] && launchctl print "gui/$(id -u)/sh.omp.bot-host-tunnel" >/dev/null 2>&1; then
        CF_ALIVE="1"
      elif has_systemd_user && [ "$(systemctl --user is-active omp-bot-host-tunnel.service 2>/dev/null || true)" = "active" ]; then
        CF_ALIVE="1"
      elif [ -f "$INSTALL_DIR/cloudflared.pid" ] && kill -0 "$(cat "$INSTALL_DIR/cloudflared.pid" 2>/dev/null || echo 0)" 2>/dev/null; then
        CF_ALIVE="1"
      fi
      if [ "$CF_SAME_ORIGIN" = "1" ] && [ "$CF_ALIVE" = "1" ] && [ -n "$EXISTING_CF_URL" ]; then
        HOST_URL="$EXISTING_CF_URL"
        NATIVE_CF_REUSED="1"
      fi
    fi

    if [ "$NATIVE_CF_REUSED" = "0" ]; then
      if [ "$OS_KERNEL_INIT" = "Darwin" ]; then
        CF_PLIST="$HOME/Library/LaunchAgents/sh.omp.bot-host-tunnel.plist"
        launchctl bootout "gui/$(id -u)/sh.omp.bot-host-tunnel" 2>/dev/null || launchctl unload "$CF_PLIST" 2>/dev/null || true
        stop_pid_and_wait "$INSTALL_DIR/cloudflared.pid"
        : > "$TUNNEL_LOG"
        CF_LAUNCHD_STARTED="0"
        if has_macos_gui_session; then
          cat > "$CF_PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>sh.omp.bot-host-tunnel</string>
  <key>ProgramArguments</key>
  <array><string>/usr/bin/env</string><string>bash</string><string>$INSTALL_DIR/run-tunnel.sh</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$TUNNEL_LOG</string>
  <key>StandardErrorPath</key><string>$TUNNEL_LOG</string>
</dict>
</plist>
EOF
          if launchctl bootstrap "gui/$(id -u)" "$CF_PLIST" 2>/dev/null || launchctl load -w "$CF_PLIST" 2>/dev/null; then
            CF_LAUNCHD_STARTED="1"
          fi
        fi
        if [ "$CF_LAUNCHD_STARTED" != "1" ]; then
          rm -f "$CF_PLIST"
          nohup "$INSTALL_DIR/run-tunnel.sh" >> "$TUNNEL_LOG" 2>&1 </dev/null &
          echo $! > "$INSTALL_DIR/cloudflared.pid"
        fi
      elif has_systemd_user; then
        UNIT_DIR="$HOME/.config/systemd/user"
        mkdir -p "$UNIT_DIR"
        systemctl --user stop omp-bot-host-tunnel.service 2>/dev/null || true
        stop_pid_and_wait "$INSTALL_DIR/cloudflared.pid"
        : > "$TUNNEL_LOG"
        cat > "$UNIT_DIR/omp-bot-host-tunnel.service" <<EOF
[Unit]
Description=omp Native Bot Host Tunnel
After=omp-bot-host.service

[Service]
Type=simple
Environment="OMP_BOT_TUNNEL_LOG_FILE=$TUNNEL_LOG"
ExecStart=/usr/bin/env bash "$INSTALL_DIR/run-tunnel.sh"
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
EOF
        if ! (systemctl --user daemon-reload >/dev/null 2>&1 \
          && systemctl --user enable -q omp-bot-host-tunnel.service >/dev/null 2>&1 \
          && systemctl --user restart omp-bot-host-tunnel.service >/dev/null 2>&1); then
          nohup "$INSTALL_DIR/run-tunnel.sh" >> "$TUNNEL_LOG" 2>&1 </dev/null &
          echo $! > "$INSTALL_DIR/cloudflared.pid"
        fi
      else
        stop_pid_and_wait "$INSTALL_DIR/cloudflared.pid"
        : > "$TUNNEL_LOG"
        nohup "$INSTALL_DIR/run-tunnel.sh" >> "$TUNNEL_LOG" 2>&1 </dev/null &
        echo $! > "$INSTALL_DIR/cloudflared.pid"
      fi
    fi

    if [ -z "$HOST_URL" ]; then
      for _ in $(seq 1 35); do
        HOST_URL="$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "$TUNNEL_LOG" 2>/dev/null | tail -n 1 || true)"
        if [ -n "$HOST_URL" ]; then
          break
        fi
        sleep 1
      done
      if [ -z "$HOST_URL" ]; then
        TUNNEL_TAIL="$(tail -n 6 "$TUNNEL_LOG" 2>/dev/null | tr '\r' '\n' | grep -v '^[[:space:]]*$' | tail -n 4 || true)"
        echo "[omp-bot-host] Timed out waiting for Cloudflare Quick Tunnel URL." >&2
        if [ -n "$TUNNEL_TAIL" ]; then
          while IFS= read -r err_line; do
            echo "[omp-bot-host] ${err_line}" >&2
          done <<< "$TUNNEL_TAIL"
        fi
        exit 1
      fi
    fi
    if [ -z "$TUNNEL_TOKEN" ] && [ -n "$HOST_URL" ]; then
      printf '%s\n' "$HOST_URL" > "$INSTALL_DIR/.tunnel-url"
      chmod 600 "$INSTALL_DIR/.tunnel-url"
    fi
  else
    # Switching to direct mode: ensure any previous cloudflared tunnel service/process is stopped and disabled.
    stop_native_tunnel
    if [ -z "$HOST_URL" ]; then
      HOST_IP="$(detect_host_ip)"
      HOST_URL="http://${HOST_IP:-127.0.0.1}:${PORT_NUM}"
    fi
  fi

  echo "OMP_BOT_BACKEND=native"
  echo "OMP_BOT_HOST_URL=$HOST_URL"
  echo "OMP_BOT_PAIRING_CODE=$PAIRING_CODE"
  echo "[phase:done] Native Bot Host is ready."
  exit 0
}

if [ "$RESOLVED_BACKEND" = "native" ]; then
  install_native_host
fi

# Stop any prior Native Bot Host service before binding the Docker host port.
DOCKER_PRE_PORT="${BIND_ADDR##*:}"
stop_native_host_if_present "${DOCKER_PRE_PORT:-18780}"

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

DOCKER_SEED_MERGE_TGZ=""
DOCKER_SEED_RECEIVED="0"
if [ -n "${OMP_BOT_AGENT_SEED_TGZ_B64:-}" ]; then
  DOCKER_SEED_RECEIVED="1"
  SEED_DIR="$INSTALL_DIR/agent-seed"
  # Never rm -rf "$SEED_DIR": preserve the directory inode so an already-running supervisor's /omp-seed bind mount never detaches.
  mkdir -p "$SEED_DIR"
  chmod u+rwx "$SEED_DIR" 2>/dev/null || true
  DOCKER_SEED_TMP="$(mktemp -d "${TMPDIR:-/tmp}/omp-docker-seed-XXXXXX")"
  CLEANUP_DIRS+=("$DOCKER_SEED_TMP")
  chmod 700 "$DOCKER_SEED_TMP"
  DOCKER_SEED_RAW="$DOCKER_SEED_TMP/seed.tar.gz"
  DOCKER_SEED_EXTRACT="$DOCKER_SEED_TMP/extracted"
  mkdir -p "$DOCKER_SEED_EXTRACT"
  if (printf '%s' "$OMP_BOT_AGENT_SEED_TGZ_B64" | base64 -d > "$DOCKER_SEED_RAW" 2>/dev/null || printf '%s' "$OMP_BOT_AGENT_SEED_TGZ_B64" | base64 -D > "$DOCKER_SEED_RAW" 2>/dev/null) \
    && tar -xzf "$DOCKER_SEED_RAW" --no-same-owner --no-same-permissions -C "$DOCKER_SEED_EXTRACT" 2>/dev/null; then
    # Populate missing/empty files in-place without clobbering existing merged credentials; existing files are smart-merged via supervisor /seed/apply.
    NEEDS_SUPERVISOR_MERGE="0"
    for f in agent.db models.yml auth.json mcp.json; do
      if [ -f "$DOCKER_SEED_EXTRACT/$f" ] && [ -s "$DOCKER_SEED_EXTRACT/$f" ]; then
        if [ ! -s "$SEED_DIR/$f" ]; then
          cp "$DOCKER_SEED_EXTRACT/$f" "$SEED_DIR/${f}.tmp.$$" && mv -f "$SEED_DIR/${f}.tmp.$$" "$SEED_DIR/$f"
        else
          NEEDS_SUPERVISOR_MERGE="1"
        fi
      fi
    done
    if [ -f "$DOCKER_SEED_EXTRACT/config.yml" ] && [ -s "$DOCKER_SEED_EXTRACT/config.yml" ]; then
      cp "$DOCKER_SEED_EXTRACT/config.yml" "$SEED_DIR/config.yml.tmp.$$" && mv -f "$SEED_DIR/config.yml.tmp.$$" "$SEED_DIR/config.yml"
    fi
    for skill_root in skills managed-skills; do
      if [ -d "$DOCKER_SEED_EXTRACT/$skill_root" ]; then
        mkdir -p "$SEED_DIR/$skill_root"
        cp -Rp "$DOCKER_SEED_EXTRACT/$skill_root/." "$SEED_DIR/$skill_root/" 2>/dev/null || cp -R "$DOCKER_SEED_EXTRACT/$skill_root/." "$SEED_DIR/$skill_root/" 2>/dev/null || true
      fi
    done
    if [ -d "$DOCKER_SEED_EXTRACT/omp-plugins" ]; then
      if [ ! -d "$SEED_DIR/omp-plugins" ]; then
        mkdir -p "$SEED_DIR/omp-plugins"
        cp -Rp "$DOCKER_SEED_EXTRACT/omp-plugins/." "$SEED_DIR/omp-plugins/" 2>/dev/null || cp -R "$DOCKER_SEED_EXTRACT/omp-plugins/." "$SEED_DIR/omp-plugins/" 2>/dev/null || true
      else
        NEEDS_SUPERVISOR_MERGE="1"
      fi
    fi
    if [ "$(id -u)" = "1000" ]; then
      find "$SEED_DIR" -type d -exec chmod 700 {} + 2>/dev/null || true
      # Preserve owner execute bits on skill/plugin scripts while keeping files owner-private.
      find "$SEED_DIR" -type f -exec chmod u+rw,go-rwx {} + 2>/dev/null || true
    else
      find "$SEED_DIR" -type d -exec chmod 755 {} + 2>/dev/null || true
      find "$SEED_DIR" -type f -exec chmod u+rw,go+r,go-w {} + 2>/dev/null || true
    fi
    OMP_BOT_AGENT_SEED_DIR="$SEED_DIR"
    if [ "$NEEDS_SUPERVISOR_MERGE" = "1" ]; then
      DOCKER_SEED_MERGE_TGZ="$DOCKER_SEED_RAW"
    else
      rm -rf "$DOCKER_SEED_TMP"
    fi
  else
    rm -rf "$DOCKER_SEED_TMP"
  fi
  unset OMP_BOT_AGENT_SEED_TGZ_B64
elif [ -z "${OMP_BOT_AGENT_SEED_DIR:-}" ] && [ -d "$INSTALL_DIR/agent-seed" ]; then
  OMP_BOT_AGENT_SEED_DIR="$INSTALL_DIR/agent-seed"
fi

if [ -n "${OMP_BOT_AUTH_B64:-}" ]; then
  if printf '%s' "$OMP_BOT_AUTH_B64" | base64 -d > "$INSTALL_DIR/auth.json" 2>/dev/null || printf '%s' "$OMP_BOT_AUTH_B64" | base64 -D > "$INSTALL_DIR/auth.json" 2>/dev/null; then
    if [ "$(id -u)" = "1000" ]; then
      chmod 600 "$INSTALL_DIR/auth.json"
    else
      # Parent INSTALL_DIR is chmod 700; allow uid 1000 inside bot container to read mounted :ro file.
      chmod 644 "$INSTALL_DIR/auth.json"
    fi
    OMP_BOT_AUTH_FILE="$INSTALL_DIR/auth.json"
  else
    rm -f "$INSTALL_DIR/auth.json"
  fi
  unset OMP_BOT_AUTH_B64
elif [ -z "${OMP_BOT_AUTH_FILE:-}" ] && [ -f "$INSTALL_DIR/auth.json" ]; then
  OMP_BOT_AUTH_FILE="$INSTALL_DIR/auth.json"
fi

# Preserve existing proxy / DNS settings across upgrades from prior .env or current shell env.
read_prev_env() {
  local key="$1"
  if [ -f "$ENV_FILE" ]; then
    grep -E "^${key}=" "$ENV_FILE" | tail -n 1 | cut -d= -f2- || true
  fi
}
PERSIST_HTTP_PROXY="${HTTP_PROXY:-$(read_prev_env HTTP_PROXY)}"
PERSIST_HTTPS_PROXY="${HTTPS_PROXY:-$(read_prev_env HTTPS_PROXY)}"
PERSIST_ALL_PROXY="${ALL_PROXY:-$(read_prev_env ALL_PROXY)}"
PERSIST_HTTP_PROXY_LOWER="${http_proxy:-$(read_prev_env http_proxy)}"
PERSIST_HTTPS_PROXY_LOWER="${https_proxy:-$(read_prev_env https_proxy)}"
PERSIST_ALL_PROXY_LOWER="${all_proxy:-$(read_prev_env all_proxy)}"
PERSIST_NO_PROXY="$(merge_no_proxy "${NO_PROXY:-}" "${no_proxy:-}" "$(read_prev_env NO_PROXY)" "$(read_prev_env no_proxy)")"
PERSIST_PI_PROXY="${PI_PROXY:-$(read_prev_env PI_PROXY)}"
PERSIST_OMP_BOT_RECOVERY_TOKEN="${OMP_BOT_RECOVERY_TOKEN:-$(read_prev_env OMP_BOT_RECOVERY_TOKEN)}"
# Preserve existing Named Cloudflare Tunnel token across SSH upgrades when caller omits CLOUDFLARED_TUNNEL_TOKEN.
if [ "$EXPOSURE_MODE" = "cloudflare-tunnel" ] && [ -z "$TUNNEL_TOKEN" ] && [ -n "$PUBLIC_URL" ]; then
  TUNNEL_TOKEN="$(read_prev_env CLOUDFLARED_TUNNEL_TOKEN)"
fi
# Preserve explicitly configured custom DNS (OMP_BOT_DNS_CUSTOM=1 or caller-provided OMP_BOT_DNS);
# otherwise re-derive cleanly on install/upgrade so stale auto-generated resolvers never linger.
PREV_OMP_BOT_DNS_CUSTOM="$(read_prev_env OMP_BOT_DNS_CUSTOM)"
if [ -n "${OMP_BOT_DNS:-}" ]; then
  PERSIST_OMP_BOT_DNS="$OMP_BOT_DNS"
  PERSIST_OMP_BOT_DNS_CUSTOM="1"
elif [ "$PREV_OMP_BOT_DNS_CUSTOM" = "1" ]; then
  PERSIST_OMP_BOT_DNS="$(read_prev_env OMP_BOT_DNS)"
  PERSIST_OMP_BOT_DNS_CUSTOM="1"
else
  PERSIST_OMP_BOT_DNS=""
  PERSIST_OMP_BOT_DNS_CUSTOM=""
fi
# On Linux hosts with Tailscale MagicDNS (100.100.100.100 / fd7a:115c:a1e0::53), systemd-resolved stub (127.0.0.53),
# or TUN fake-ip DNS (198.18.0.0/15), isolated Docker bridge containers often fail or stall lookups unless
# real upstream resolvers (capped to 3 for Docker/glibc MAXNS) are passed via OMP_BOT_DNS / compose dns:.
if [ -z "$PERSIST_OMP_BOT_DNS" ] && [ "$OS_KERNEL_INIT" = "Linux" ]; then
  HOST_RESOLV_SERVER=""
  for resolv_file in /run/systemd/resolve/resolv.conf /etc/resolv.conf; do
    if [ -r "$resolv_file" ]; then
      HOST_RESOLV_SERVER="$(awk '/^[[:space:]]*nameserver[[:space:]]+/ {
        ns=$2
        if (ns ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/ && ns !~ /^127\./ && ns != "100.100.100.100" && ns !~ /^198\.(18|19)\./) {
          print ns
          exit
        }
      }' "$resolv_file" || true)"
      [ -n "$HOST_RESOLV_SERVER" ] && break
    fi
  done
  if [ -r /etc/resolv.conf ] && grep -Eq '^[[:space:]]*nameserver[[:space:]]+(100\.100\.100\.100|127\.|198\.(18|19)\.|fd7a:115c:a1e0::53)' /etc/resolv.conf; then
    if [ -n "$HOST_RESOLV_SERVER" ] && [ "$HOST_RESOLV_SERVER" != "1.1.1.1" ] && [ "$HOST_RESOLV_SERVER" != "8.8.8.8" ]; then
      PERSIST_OMP_BOT_DNS="${HOST_RESOLV_SERVER},1.1.1.1,8.8.8.8"
    else
      PERSIST_OMP_BOT_DNS="1.1.1.1,8.8.8.8"
    fi
  fi
fi
PERSIST_OMP_BOT_AUTH_GATEWAY_URL="${OMP_BOT_AUTH_GATEWAY_URL:-$(read_prev_env OMP_BOT_AUTH_GATEWAY_URL)}"
PERSIST_OMP_BOT_AUTH_GATEWAY_CLIENTS_FILE="${OMP_BOT_AUTH_GATEWAY_CLIENTS_FILE:-$(read_prev_env OMP_BOT_AUTH_GATEWAY_CLIENTS_FILE)}"
PERSIST_OMP_BOT_AUTH_GATEWAY_MODELS="${OMP_BOT_AUTH_GATEWAY_MODELS:-$(read_prev_env OMP_BOT_AUTH_GATEWAY_MODELS)}"
PERSIST_OMP_BOT_CPUS="${OMP_BOT_CPUS:-$(read_prev_env OMP_BOT_CPUS)}"
PERSIST_OMP_BOT_MEMORY_MB="${OMP_BOT_MEMORY_MB:-$(read_prev_env OMP_BOT_MEMORY_MB)}"
PERSIST_OMP_BOT_TRUST_PROXY="${OMP_BOT_TRUST_PROXY:-$(read_prev_env OMP_BOT_TRUST_PROXY)}"
PERSIST_OMP_BOT_DOCKER_SOCK="${OMP_BOT_DOCKER_SOCK:-$(read_prev_env OMP_BOT_DOCKER_SOCK)}"
PERSIST_OMP_BOT_SEED_MCP_SECRETS="${OMP_BOT_SEED_MCP_SECRETS:-$(read_prev_env OMP_BOT_SEED_MCP_SECRETS)}"
if [ -z "$PERSIST_OMP_BOT_SEED_MCP_SECRETS" ] && [ "$DOCKER_SEED_RECEIVED" = "1" ]; then
  PERSIST_OMP_BOT_SEED_MCP_SECRETS="1"
fi

cat > "$ENV_FILE" <<EOF
SUPERVISOR_TOKEN=$SUPERVISOR_TOKEN
OMP_BOT_CONTROL_IMAGE=$CONTROL_IMAGE
OMP_BOT_DESKTOP_IMAGE=$DESKTOP_IMAGE
OMP_BOT_HEADLESS_IMAGE=$HEADLESS_IMAGE
OMP_BOT_BIND=$BIND_ADDR
OMP_BOT_AUTH_FILE=${OMP_BOT_AUTH_FILE:-}
OMP_BOT_AGENT_SEED_DIR=${OMP_BOT_AGENT_SEED_DIR:-}
OMP_BOT_SEED_MCP_SECRETS=${PERSIST_OMP_BOT_SEED_MCP_SECRETS}
OMP_BOT_AUTH_GATEWAY_URL=${PERSIST_OMP_BOT_AUTH_GATEWAY_URL}
OMP_BOT_AUTH_GATEWAY_CLIENTS_FILE=${PERSIST_OMP_BOT_AUTH_GATEWAY_CLIENTS_FILE}
OMP_BOT_AUTH_GATEWAY_MODELS=${PERSIST_OMP_BOT_AUTH_GATEWAY_MODELS}
OMP_BOT_CPUS=${PERSIST_OMP_BOT_CPUS}
OMP_BOT_MEMORY_MB=${PERSIST_OMP_BOT_MEMORY_MB}
OMP_BOT_TRUST_PROXY=${PERSIST_OMP_BOT_TRUST_PROXY}
OMP_BOT_RECOVERY_TOKEN=${PERSIST_OMP_BOT_RECOVERY_TOKEN}
OMP_BOT_DOCKER_SOCK=${PERSIST_OMP_BOT_DOCKER_SOCK}
CLOUDFLARED_TUNNEL_TOKEN=$TUNNEL_TOKEN
HTTP_PROXY=${PERSIST_HTTP_PROXY}
HTTPS_PROXY=${PERSIST_HTTPS_PROXY}
ALL_PROXY=${PERSIST_ALL_PROXY}
http_proxy=${PERSIST_HTTP_PROXY_LOWER}
https_proxy=${PERSIST_HTTPS_PROXY_LOWER}
all_proxy=${PERSIST_ALL_PROXY_LOWER}
NO_PROXY=${PERSIST_NO_PROXY}
no_proxy=${PERSIST_NO_PROXY}
PI_PROXY=${PERSIST_PI_PROXY}
# Set OMP_BOT_DNS_CUSTOM=1 alongside manual OMP_BOT_DNS edits to preserve custom resolvers across upgrades.
OMP_BOT_DNS=${PERSIST_OMP_BOT_DNS}
OMP_BOT_DNS_CUSTOM=${PERSIST_OMP_BOT_DNS_CUSTOM}
EOF
chmod 600 "$ENV_FILE"

PROJECT_NAME="$(basename "$INSTALL_DIR" | tr '[:upper:]' '[:lower:]' | sed 's/^[^a-z0-9]*//; s/[^a-z0-9_-]//g')"
NET_EXTERNAL="false"
if docker network inspect omp-bot >/dev/null 2>&1; then
  NET_OWNER="$(docker network inspect omp-bot --format '{{index .Labels "com.docker.compose.project"}}' 2>/dev/null || true)"
  if [ "$NET_OWNER" != "$PROJECT_NAME" ]; then
    NET_EXTERNAL="true"
  fi
fi

NET_CONTROL_EXTERNAL="false"
if docker network inspect omp-bot-control >/dev/null 2>&1; then
  NET_CTRL_OWNER="$(docker network inspect omp-bot-control --format '{{index .Labels "com.docker.compose.project"}}' 2>/dev/null || true)"
  if [ "$NET_CTRL_OWNER" != "$PROJECT_NAME" ]; then
    NET_CONTROL_EXTERNAL="true"
  fi
fi

NET_EDGE_EXTERNAL="false"
if docker network inspect omp-bot-edge >/dev/null 2>&1; then
  NET_EDGE_OWNER="$(docker network inspect omp-bot-edge --format '{{index .Labels "com.docker.compose.project"}}' 2>/dev/null || true)"
  if [ "$NET_EDGE_OWNER" != "$PROJECT_NAME" ]; then
    NET_EDGE_EXTERNAL="true"
  fi
fi

VOL_EXTERNAL="false"
if docker volume inspect omp-bot-host-data >/dev/null 2>&1; then
  VOL_OWNER="$(docker volume inspect omp-bot-host-data --format '{{index .Labels "com.docker.compose.project"}}' 2>/dev/null || true)"
  if [ "$VOL_OWNER" != "$PROJECT_NAME" ]; then
    VOL_EXTERNAL="true"
  fi
fi

NET_BOT_BLOCK=$'    driver: bridge\n    driver_opts:\n      com.docker.network.bridge.enable_icc: "false"'
if [ "$NET_EXTERNAL" = "true" ]; then
  NET_BOT_BLOCK="    external: true"
fi

NET_CONTROL_BLOCK=$'    internal: true'
if [ "$NET_CONTROL_EXTERNAL" = "true" ]; then
  NET_CONTROL_BLOCK="    external: true"
fi

NET_EDGE_BLOCK=""
if [ "$NET_EDGE_EXTERNAL" = "true" ]; then
  NET_EDGE_BLOCK=$'\n    external: true'
fi

COMPOSE_DNS_BLOCK=""
if [ -n "${PERSIST_OMP_BOT_DNS:-}" ]; then
  dns_lines=""
  dns_count=0
  old_ifs="$IFS"
  IFS=','
  for dns_ip in $PERSIST_OMP_BOT_DNS; do
    dns_ip="$(printf '%s' "$dns_ip" | tr -d '[:space:]')"
    if [ -n "$dns_ip" ] && [ "$dns_count" -lt 3 ]; then
      dns_lines="${dns_lines}"$'\n'"      - ${dns_ip}"
      dns_count=$((dns_count + 1))
    fi
  done
  IFS="$old_ifs"
  if [ -n "$dns_lines" ]; then
    COMPOSE_DNS_BLOCK=$'\n'"    dns:${dns_lines}"
  fi
fi

VOL_EXTERNAL_LINE=""
if [ "$VOL_EXTERNAL" = "true" ]; then
  VOL_EXTERNAL_LINE=$'\n    external: true'
fi

SUPERVISOR_EXTRA_VOLUMES=""
# Always mount writable host seed directory into supervisor so POST /seed/apply persists credentials for future bots.
HOST_SEED_MOUNT_DIR="${OMP_BOT_AGENT_SEED_DIR:-$INSTALL_DIR/agent-seed}"
mkdir -p "$HOST_SEED_MOUNT_DIR"
if [ "$(id -u)" = "1000" ]; then
  chmod 700 "$HOST_SEED_MOUNT_DIR" 2>/dev/null || true
else
  chmod 755 "$HOST_SEED_MOUNT_DIR" 2>/dev/null || true
fi
SUPERVISOR_EXTRA_VOLUMES="${SUPERVISOR_EXTRA_VOLUMES}"$'\n'"      - ${HOST_SEED_MOUNT_DIR}:/omp-seed"
OMP_BOT_AGENT_SEED_DIR="/omp-seed"
if [ -n "${PERSIST_OMP_BOT_AUTH_GATEWAY_CLIENTS_FILE:-}" ]; then
  GW_DIR="$(dirname "${PERSIST_OMP_BOT_AUTH_GATEWAY_CLIENTS_FILE}")"
  mkdir -p "$GW_DIR"
  SUPERVISOR_EXTRA_VOLUMES="${SUPERVISOR_EXTRA_VOLUMES}"$'\n'"      - ${GW_DIR}:${GW_DIR}"
fi

cat > "$INSTALL_DIR/compose.yml" <<EOF
x-logging: &default-logging
  driver: json-file
  options:
    max-size: "20m"
    max-file: "3"

services:
  supervisor:
    image: \${OMP_BOT_CONTROL_IMAGE:-ghcr.io/nornzach/omp-bot-control:latest}
    init: true
    logging: *default-logging
    command: ["bun", "run", "src/main/bot-host/index.ts"]
    extra_hosts:
      - "host.docker.internal:host-gateway"
    environment:
      OMP_BOT_ROLE: supervisor
      SUPERVISOR_TOKEN: \${SUPERVISOR_TOKEN:?SUPERVISOR_TOKEN must be set}
      OMP_BOT_IMAGE: \${OMP_BOT_DESKTOP_IMAGE:-ghcr.io/nornzach/omp-bot-desktop:latest}
      OMP_BOT_HEADLESS_IMAGE: \${OMP_BOT_HEADLESS_IMAGE:-ghcr.io/nornzach/omp-bot-headless:latest}
      OMP_BOT_CPUS: \${OMP_BOT_CPUS:-2}
      OMP_BOT_MEMORY_MB: \${OMP_BOT_MEMORY_MB:-4096}
      OMP_BOT_AUTH_FILE: \${OMP_BOT_AUTH_FILE:-}
      OMP_BOT_AGENT_SEED_DIR: ${OMP_BOT_AGENT_SEED_DIR:-}
      OMP_BOT_SEED_MCP_SECRETS: \${OMP_BOT_SEED_MCP_SECRETS:-}
      OMP_BOT_AUTH_GATEWAY_URL: \${OMP_BOT_AUTH_GATEWAY_URL:-}
      OMP_BOT_AUTH_GATEWAY_CLIENTS_FILE: \${OMP_BOT_AUTH_GATEWAY_CLIENTS_FILE:-}
      OMP_BOT_AUTH_GATEWAY_MODELS: \${OMP_BOT_AUTH_GATEWAY_MODELS:-}
      HTTP_PROXY: \${HTTP_PROXY:-}
      HTTPS_PROXY: \${HTTPS_PROXY:-}
      ALL_PROXY: \${ALL_PROXY:-}
      http_proxy: \${http_proxy:-}
      https_proxy: \${https_proxy:-}
      all_proxy: \${all_proxy:-}
      NO_PROXY: \${NO_PROXY:-127.0.0.1,127.0.0.0/8,localhost,::1,host.docker.internal,169.254.0.0/16,metadata.google.internal,omp-bot-host-supervisor,supervisor,host}
      no_proxy: \${no_proxy:-\${NO_PROXY:-127.0.0.1,127.0.0.0/8,localhost,::1,host.docker.internal,169.254.0.0/16,metadata.google.internal,omp-bot-host-supervisor,supervisor,host}}
      PI_PROXY: \${PI_PROXY:-}
      OMP_BOT_DNS: \${OMP_BOT_DNS:-}
    volumes:
      - \${OMP_BOT_DOCKER_SOCK:-/var/run/docker.sock}:/var/run/docker.sock${SUPERVISOR_EXTRA_VOLUMES}
    restart: unless-stopped
    healthcheck:
      test: ["CMD", "bun", "-e", "const r = await fetch('http://127.0.0.1:7800/health'); if (!r.ok) process.exit(1)"]
      interval: 5s
      timeout: 3s
      retries: 10
      start_period: 3s
    networks:
      omp-control:
        aliases:
          - omp-bot-host-supervisor

  host:
    image: \${OMP_BOT_CONTROL_IMAGE:-ghcr.io/nornzach/omp-bot-control:latest}
    init: true
    logging: *default-logging
    command: ["bun", "run", "src/main/bot-host/index.ts"]
    extra_hosts:
      - "host.docker.internal:host-gateway"
    environment:
      OMP_BOT_ROLE: host
      OMP_BOT_SUPERVISOR_URL: http://omp-bot-host-supervisor:7800
      SUPERVISOR_TOKEN: \${SUPERVISOR_TOKEN:?SUPERVISOR_TOKEN must be set}
      OMP_BOT_DB: /data/bot-host.db
      OMP_BOT_IMAGE: \${OMP_BOT_DESKTOP_IMAGE:-ghcr.io/nornzach/omp-bot-desktop:latest}
      OMP_BOT_HEADLESS_IMAGE: \${OMP_BOT_HEADLESS_IMAGE:-ghcr.io/nornzach/omp-bot-headless:latest}
      OMP_BOT_CPUS: \${OMP_BOT_CPUS:-2}
      OMP_BOT_MEMORY_MB: \${OMP_BOT_MEMORY_MB:-4096}
      OMP_BOT_PORT: 8080
      OMP_BOT_TRUST_PROXY: \${OMP_BOT_TRUST_PROXY:-0}
      OMP_BOT_RECOVERY_TOKEN: \${OMP_BOT_RECOVERY_TOKEN:-}
      HTTP_PROXY: \${HTTP_PROXY:-}
      HTTPS_PROXY: \${HTTPS_PROXY:-}
      ALL_PROXY: \${ALL_PROXY:-}
      http_proxy: \${http_proxy:-}
      https_proxy: \${https_proxy:-}
      all_proxy: \${all_proxy:-}
      NO_PROXY: \${NO_PROXY:-127.0.0.1,127.0.0.0/8,localhost,::1,host.docker.internal,169.254.0.0/16,metadata.google.internal,omp-bot-host-supervisor,supervisor,host}
      no_proxy: \${no_proxy:-\${NO_PROXY:-127.0.0.1,127.0.0.0/8,localhost,::1,host.docker.internal,169.254.0.0/16,metadata.google.internal,omp-bot-host-supervisor,supervisor,host}}
      PI_PROXY: \${PI_PROXY:-}
    ports:
      - "\${OMP_BOT_BIND:-127.0.0.1:18780}:8080"
    volumes:
      - bot-host-data:/data
    depends_on:
      supervisor:
        condition: service_healthy
    restart: unless-stopped${COMPOSE_DNS_BLOCK}
    networks: [omp-control, omp-edge]

  cloudflared:
    image: cloudflare/cloudflared:latest
    profiles: ["tunnel"]
    logging: *default-logging
    command: ["tunnel", "--no-autoupdate", "--url", "http://host:8080"]
    depends_on: [host]
    restart: unless-stopped${COMPOSE_DNS_BLOCK}
    networks: [omp-edge]

  cloudflared-named:
    image: cloudflare/cloudflared:latest
    profiles: ["tunnel-named"]
    logging: *default-logging
    command: ["tunnel", "--no-autoupdate", "run"]
    environment:
      TUNNEL_TOKEN: \${CLOUDFLARED_TUNNEL_TOKEN:-}
    depends_on: [host]
    restart: unless-stopped${COMPOSE_DNS_BLOCK}
    networks: [omp-edge]

networks:
  omp-control:
    name: omp-bot-control
${NET_CONTROL_BLOCK}
  omp-edge:
    name: omp-bot-edge${NET_EDGE_BLOCK}
  omp-bot:
    name: omp-bot
${NET_BOT_BLOCK}

volumes:
  bot-host-data:
    name: omp-bot-host-data${VOL_EXTERNAL_LINE}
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

PREV_HOST_CID="$(docker compose ps -q host 2>/dev/null || true)"
PREV_HOST_STARTED=""
if [ -n "$PREV_HOST_CID" ]; then
  PREV_HOST_STARTED="$(docker inspect -f '{{.State.StartedAt}}' "$PREV_HOST_CID" 2>/dev/null || true)"
fi
PREV_CF_CID=""
PREV_CF_STARTED=""
PREV_CF_RUNNING="0"
if [ "$TUNNEL_SERVICE" = "cloudflared" ]; then
  PREV_CF_CID="$(docker compose --profile tunnel ps -q cloudflared 2>/dev/null || true)"
  if [ -n "$PREV_CF_CID" ]; then
    PREV_CF_STARTED="$(docker inspect -f '{{.State.StartedAt}}' "$PREV_CF_CID" 2>/dev/null || true)"
    if [ "$(docker inspect -f '{{.State.Running}}' "$PREV_CF_CID" 2>/dev/null || true)" = "true" ]; then
      PREV_CF_RUNNING="1"
    fi
  fi
fi

if [ "$SKIP_PULL" != "1" ]; then
  echo "[phase:pulling-images] Pulling Bot Host and desktop container images..."
  if [ "$TUNNEL_SERVICE" = "cloudflared" ] && [ "$PREV_CF_RUNNING" = "1" ]; then
    # Preserve active Quick Tunnel URL by skipping cloudflared pull/recreate on SSH upgrade.
    docker compose pull supervisor host
  elif [ -n "$TUNNEL_PROFILE" ]; then
    docker compose --profile "$TUNNEL_PROFILE" pull supervisor host "$TUNNEL_SERVICE"
  else
    docker compose pull supervisor host
  fi
  docker pull "$DESKTOP_IMAGE" || echo "[omp-bot-host] Warning: could not pre-pull $DESKTOP_IMAGE (will retry on first bot boot)."
  docker pull "$HEADLESS_IMAGE" || echo "[omp-bot-host] Warning: could not pre-pull $HEADLESS_IMAGE (will retry when creating a headless bot)."
fi

START_TS="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "[phase:starting-services] Starting Bot Host stack..."
# Clean up legacy 'bot-host-*' containers sharing the omp-bot network so DNS aliases never conflict.
LEGACY_CONTAINERS="$(docker ps -a --filter 'network=omp-bot' --format '{{.Names}}' 2>/dev/null | grep -E '^bot-host-(supervisor|host|cloudflared)' || true)"
if [ -n "$LEGACY_CONTAINERS" ]; then
  echo "[omp-bot-host] Removing legacy conflicting containers on omp-bot network..."
  # shellcheck disable=SC2086
  docker rm -f $LEGACY_CONTAINERS >/dev/null 2>&1 || true
fi
# Ensure the isolated bot network exists before bot containers launch (enable_icc=false, with rootless/Podman fallback).
if ! docker network inspect omp-bot >/dev/null 2>&1; then
  docker network create --driver bridge --opt com.docker.network.bridge.enable_icc=false omp-bot >/dev/null 2>&1 \
    || docker network create --driver bridge omp-bot >/dev/null
fi
if [ -n "$TUNNEL_PROFILE" ]; then
  if [ "$TUNNEL_SERVICE" = "cloudflared-named" ]; then
    docker compose --profile tunnel stop cloudflared >/dev/null 2>&1 || true
    docker compose --profile tunnel rm -f cloudflared >/dev/null 2>&1 || true
  else
    docker compose --profile tunnel-named stop cloudflared-named >/dev/null 2>&1 || true
    docker compose --profile tunnel-named rm -f cloudflared-named >/dev/null 2>&1 || true
  fi
  if [ "$TUNNEL_SERVICE" = "cloudflared" ] && [ "$PREV_CF_RUNNING" = "1" ]; then
    docker compose --profile tunnel-named stop cloudflared-named >/dev/null 2>&1 || true
    docker compose --profile tunnel-named rm -f cloudflared-named >/dev/null 2>&1 || true
    docker compose up -d supervisor host
  else
    docker compose --profile "$TUNNEL_PROFILE" up -d supervisor host "$TUNNEL_SERVICE"
  fi
else
  docker compose --profile tunnel --profile tunnel-named stop cloudflared cloudflared-named >/dev/null 2>&1 || true
  docker compose --profile tunnel --profile tunnel-named rm -f cloudflared cloudflared-named >/dev/null 2>&1 || true
  docker compose up -d supervisor host
fi

if [ -n "${DOCKER_SEED_MERGE_TGZ:-}" ] && [ -f "$DOCKER_SEED_MERGE_TGZ" ]; then
  # Smart-merge incoming credentials/models/MCP into /omp-seed in-place via supervisor /seed/apply (preserving prior multi-device credentials & directory inode).
  docker compose exec -T supervisor bun -e '
    const body = await Bun.stdin.arrayBuffer();
    if (body.byteLength > 0) {
      const res = await fetch("http://127.0.0.1:7800/seed/apply", {
        method: "POST",
        headers: {
          authorization: `Bearer ${process.env.SUPERVISOR_TOKEN ?? ""}`,
          "content-type": "application/gzip",
        },
        body,
      });
      if (!res.ok) process.exit(1);
    }
  ' < "$DOCKER_SEED_MERGE_TGZ" >/dev/null 2>&1 || true
  rm -rf "$(dirname "$DOCKER_SEED_MERGE_TGZ")"
  DOCKER_SEED_MERGE_TGZ=""
fi

CURR_HOST_CID="$(docker compose ps -q host 2>/dev/null || true)"
CURR_HOST_STARTED=""
if [ -n "$CURR_HOST_CID" ]; then
  CURR_HOST_STARTED="$(docker inspect -f '{{.State.StartedAt}}' "$CURR_HOST_CID" 2>/dev/null || true)"
fi
HOST_UNCHANGED="0"
if [ -n "$PREV_HOST_CID" ] && [ "$PREV_HOST_CID" = "$CURR_HOST_CID" ] && [ -n "$PREV_HOST_STARTED" ] && [ "$PREV_HOST_STARTED" = "$CURR_HOST_STARTED" ]; then
  HOST_UNCHANGED="1"
fi

CF_UNCHANGED="0"
if [ "$TUNNEL_SERVICE" = "cloudflared" ]; then
  CURR_CF_CID="$(docker compose --profile tunnel ps -q cloudflared 2>/dev/null || true)"
  CURR_CF_STARTED=""
  if [ -n "$CURR_CF_CID" ]; then
    CURR_CF_STARTED="$(docker inspect -f '{{.State.StartedAt}}' "$CURR_CF_CID" 2>/dev/null || true)"
  fi
  if [ -n "$PREV_CF_CID" ] && [ "$PREV_CF_CID" = "$CURR_CF_CID" ] && [ -n "$PREV_CF_STARTED" ] && [ "$PREV_CF_STARTED" = "$CURR_CF_STARTED" ]; then
    CF_UNCHANGED="1"
  fi
fi

echo "[phase:waiting-tunnel] Waiting for host health, pairing code, and endpoint..."
DOCKER_BIND_HOST="${BIND_ADDR%:*}"
DOCKER_PORT_NUM="${BIND_ADDR##*:}"
DOCKER_PORT_NUM="${DOCKER_PORT_NUM:-18780}"
HEALTH_PROBE_HOST="127.0.0.1"
if [ -n "$DOCKER_BIND_HOST" ] && [ "$DOCKER_BIND_HOST" != "$BIND_ADDR" ] && [ "$DOCKER_BIND_HOST" != "0.0.0.0" ] && [ "$DOCKER_BIND_HOST" != "::" ] && [ "$DOCKER_BIND_HOST" != "[::]" ]; then
  HEALTH_PROBE_HOST="$DOCKER_BIND_HOST"
fi

check_docker_host_health() {
  if command -v curl >/dev/null 2>&1 && curl -fsS --noproxy '*' --max-time 2 "http://${HEALTH_PROBE_HOST}:${DOCKER_PORT_NUM}/health" >/dev/null 2>&1; then
    return 0
  fi
  docker compose exec -T host bun -e "const r = await fetch('http://127.0.0.1:8080/health'); if (!r.ok) process.exit(1)" >/dev/null 2>&1
}

HOST_HEALTHY="0"
PAIRING_CODE=""
for _ in $(seq 1 40); do
  if [ "$HOST_UNCHANGED" = "0" ] && [ -z "$PAIRING_CODE" ]; then
    PAIRING_CODE="$(docker compose logs --since "$START_TS" host 2>&1 | grep -oE 'pairing code [A-Z0-9]{6,16}' | tail -n 1 | awk '{print $3}' || true)"
  fi
  if check_docker_host_health; then
    HOST_HEALTHY="1"
    if [ "$HOST_UNCHANGED" = "1" ] || [ -n "$PAIRING_CODE" ]; then
      break
    fi
    # Give stdout a brief moment to flush the startup pairing line if /health answered first.
    sleep 1
    PAIRING_CODE="$(docker compose logs --since "$START_TS" host 2>&1 | grep -oE 'pairing code [A-Z0-9]{6,16}' | tail -n 1 | awk '{print $3}' || true)"
    break
  fi
  sleep 1
done

if [ "$HOST_HEALTHY" != "1" ]; then
  echo "[omp-bot-host] Timed out waiting for host /health to become ready. Check 'docker compose logs host'." >&2
  exit 1
fi

if [ -z "$PAIRING_CODE" ]; then
  # Host container stayed running unchanged (or logs rotated): mint a fresh valid pairing code from BotStore.
  PAIRING_CODE="$(docker compose exec -T host bun -e '
    import { BotStore } from "./src/main/bot-host/store";
    const store = new BotStore(process.env.OMP_BOT_DB || "/data/bot-host.db");
    try {
      const created = store.createPairingCode(10 * 60_000);
      process.stdout.write(created.code);
    } finally {
      store.close();
    }
  ' 2>/dev/null | grep -oE '^[A-Z0-9]{6,16}$' || true)"
fi
if [ -z "$PAIRING_CODE" ] && [ "$HOST_UNCHANGED" = "0" ]; then
  PAIRING_CODE="$(docker compose logs --tail 200 host 2>&1 | grep -oE 'pairing code [A-Z0-9]{6,16}' | tail -n 1 | awk '{print $3}' || true)"
fi
if [ -z "$PAIRING_CODE" ] && [ "$HOST_UNCHANGED" = "0" ] && [ -f "$INSTALL_DIR/.pairing-code" ]; then
  PAIRING_CODE="$(cat "$INSTALL_DIR/.pairing-code" 2>/dev/null | grep -oE '^[A-Z0-9]{6,16}$' || true)"
fi

if [ -z "$PAIRING_CODE" ]; then
  echo "[omp-bot-host] Could not determine host pairing code. Check 'docker compose logs host'." >&2
  exit 1
fi
printf '%s\n' "$PAIRING_CODE" > "$INSTALL_DIR/.pairing-code"
chmod 600 "$INSTALL_DIR/.pairing-code"

HOST_URL="$PUBLIC_URL"
if [ -z "$HOST_URL" ]; then
  if [ "$EXPOSURE_MODE" = "cloudflare-tunnel" ]; then
    if [ "$CF_UNCHANGED" = "1" ]; then
      HOST_URL="$(docker compose --profile tunnel logs --tail 200 cloudflared 2>&1 | grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' | tail -n 1 || true)"
      if [ -z "$HOST_URL" ] && [ -f "$INSTALL_DIR/.tunnel-url" ]; then
        HOST_URL="$(cat "$INSTALL_DIR/.tunnel-url" 2>/dev/null | grep -oE '^https://[a-z0-9-]+\.trycloudflare\.com$' || true)"
      fi
    else
      for _ in $(seq 1 35); do
        HOST_URL="$(docker compose --profile tunnel logs --since "$START_TS" cloudflared 2>&1 | grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' | tail -n 1 || true)"
        if [ -n "$HOST_URL" ]; then
          break
        fi
        sleep 1
      done
    fi
    if [ -z "$HOST_URL" ]; then
      echo "[omp-bot-host] Timed out waiting for Cloudflare Quick Tunnel URL. Check 'docker compose --profile tunnel logs cloudflared'." >&2
      exit 1
    fi
    printf '%s\n' "$HOST_URL" > "$INSTALL_DIR/.tunnel-url"
    chmod 600 "$INSTALL_DIR/.tunnel-url"
  else
    PORT_NUM="${BIND_ADDR##*:}"
    HOST_IP="$(detect_host_ip)"
    HOST_URL="http://${HOST_IP:-127.0.0.1}:${PORT_NUM:-18780}"
  fi
fi

cat > "$INSTALL_DIR/upgrade.sh" <<EOF
#!/usr/bin/env bash
set -euo pipefail
export PATH="\$PATH:/usr/local/bin:/opt/homebrew/bin:\$HOME/.orbstack/bin:/Applications/Docker.app/Contents/Resources/bin"
cd "$INSTALL_DIR"
# Preserve Quick Tunnel (*.trycloudflare.com) URL by upgrading supervisor+host without recreating cloudflared.
if [ "${TUNNEL_SERVICE:-}" = "cloudflared" ]; then
  docker compose pull supervisor host
  docker compose up -d supervisor host
elif [ -n "${TUNNEL_PROFILE:-}" ]; then
  docker compose --profile "$TUNNEL_PROFILE" pull supervisor host "$TUNNEL_SERVICE"
  docker compose --profile "$TUNNEL_PROFILE" up -d supervisor host "$TUNNEL_SERVICE"
else
  docker compose pull supervisor host
  docker compose up -d supervisor host
fi
if ! docker pull "$DESKTOP_IMAGE"; then
  echo "[omp-bot-host] Warning: failed to pull desktop image ($DESKTOP_IMAGE); continuing host upgrade." >&2
fi
if ! docker pull "$HEADLESS_IMAGE"; then
  echo "[omp-bot-host] Warning: failed to pull headless image ($HEADLESS_IMAGE); continuing host upgrade." >&2
fi
EOF
chmod +x "$INSTALL_DIR/upgrade.sh"

echo "OMP_BOT_BACKEND=docker"
echo "OMP_BOT_HOST_URL=$HOST_URL"
echo "OMP_BOT_PAIRING_CODE=$PAIRING_CODE"
echo "[phase:done] Bot Host is ready."
