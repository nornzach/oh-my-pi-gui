#!/bin/sh
set -eu

export DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/omp-dbus.sock
export ACCESSIBILITY_ENABLED=1
export XDG_RUNTIME_DIR=/tmp/omp-runtime

mkdir -p /tmp/omp-runtime && chmod 700 /tmp/omp-runtime
mkdir -p /data/workspace /data/browser-profile /data/downloads /data/artifacts /data/.omp/agent

omp config set browser.cdpUrl http://127.0.0.1:9222 || true
omp config set act.enabled auto || true

exec /usr/bin/supervisord -n -c /etc/supervisor/conf.d/omp-bot-desktop.conf
