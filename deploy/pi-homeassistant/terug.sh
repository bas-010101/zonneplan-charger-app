#!/usr/bin/env bash
# Zet de oude app in ~/opladen terug (de laadsturing stopt en raakt de Zaptec niet meer aan).
set -euo pipefail
cd "$(dirname "$0")"
docker compose stop
(cd "${OUD:-$HOME/opladen}" && docker compose start)
