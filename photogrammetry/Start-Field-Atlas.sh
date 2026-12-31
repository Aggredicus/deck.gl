#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

if ! docker info >/dev/null 2>&1; then
  echo "Start Docker Desktop / Docker daemon first, then re-run this launcher."
  exit 1
fi

if ! docker image inspect field-atlas:2 >/dev/null 2>&1; then
  echo "Building Field Atlas for first use. Internet access is required."
  docker compose up --build -d --wait
else
  docker compose up --no-build --pull never -d --wait
fi

url="http://127.0.0.1:8732"
echo "Field Atlas is ready at $url"
if command -v open >/dev/null 2>&1; then
  open "$url"
elif command -v xdg-open >/dev/null 2>&1; then
  xdg-open "$url" >/dev/null 2>&1 || true
fi
