#!/usr/bin/env bash
# Haalt de nieuwste code op en bouwt de app opnieuw; de versie (commit + tijd) staat daarna naast de titel.
set -euo pipefail
cd "$(dirname "$0")"
git pull --ff-only
export APP_VERSION="$(git rev-parse --short HEAD)"
export BUILD_TIME="$(TZ=Europe/Amsterdam date '+%d-%m %H:%M')"
docker compose up -d --build
sleep 5
curl -fsS http://127.0.0.1:8081/api/health && echo && echo "Bijgewerkt naar $APP_VERSION ($BUILD_TIME)"
