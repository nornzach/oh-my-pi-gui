#!/bin/sh
set -eu

mkdir -p /data/workspace /data/downloads /data/artifacts /data/.omp/agent
touch /tmp/omp-headless-ready

# Sleep cleanly under tini so SIGTERM exits immediately with near-zero idle memory/CPU.
exec tail -f /dev/null
