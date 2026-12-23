#!/usr/bin/env bash
# Stapt over van de oude app in ~/opladen naar deze laadsturing op dezelfde poort (8081).
# Neemt de database (Zonneplan-koppeling, telefoons, meldingen) mee. Terug: ./terug.sh
set -euo pipefail
cd "$(dirname "$0")"
OUD="${OUD:-$HOME/opladen}"

[ -f .env ] || { echo "Maak eerst .env (cp .env.example .env)"; exit 1; }
grep -q '^HA_TOKEN=.\+' .env || { echo "HA_TOKEN is leeg in .env"; exit 1; }

docker compose build
echo "Oude app stoppen..."
(cd "$OUD" && docker compose stop)
mkdir -p data
if [ -z "$(ls -A data 2>/dev/null)" ] && [ -d "$OUD/data" ]; then
  echo "Database van de oude app kopiëren..."
  cp -a "$OUD/data/." data/
fi
docker compose up -d
sleep 5
curl -fsS http://127.0.0.1:8081/api/health && echo && echo "Klaar: https://opladen.basiscode.nl"
