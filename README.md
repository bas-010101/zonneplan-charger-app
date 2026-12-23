# Zonneplan Charger App

[![CI](https://github.com/plunje/zonneplan-charger-app/actions/workflows/ci.yml/badge.svg)](https://github.com/plunje/zonneplan-charger-app/actions/workflows/ci.yml)

A small self-hosted planner for a **Zonneplan** home charger. You set a weekly schedule of moments when the car must
be full. When the car is plugged in, the app sets Zonneplan's dynamic charge plan to "100% before the next moment",
so nobody has to open an app. Whether and when to charge stays Zonneplan's decision. Every phone in the household
gets a push notification with the plan, and can skip a moment or pick another one.

![Laadplanner: the home screen with the next charge moment and savings, picking another moment, the weekly schedule, and the settings](docs/images/laadplanner.png)

> [!NOTE]
> **Deze fork** kan ook een Zaptec-laadpaal aansturen via Home Assistant (zon, goedkoopste kwartieren, per auto).
> Zie [docs/laadsturing-home-assistant.md](docs/laadsturing-home-assistant.md).

> [!IMPORTANT]
> This project uses Zonneplan's **unofficial** app API. It can break at any time without notice. It is **not**
> affiliated with, endorsed by or supported by Zonneplan. Use it at your own risk.

The user interface is in **Dutch**, because the app is meant for Zonneplan customers in the Netherlands.

## Features

- **Automatic charge plan**: on plug-in, Zonneplan gets "add 100% before <next moment>", within about 5 minutes.
- **Weekly schedule**: any number of moments per day, shared by the household, with an on/off switch and one-tap
  presets ("Werkdagen 07:30", "Elke dag 07:00", "Weekend 09:00").
- **One-tap changes** from the home screen:
  - skip the next moment
  - set a manual moment, even months ahead
  - undo

  Zonneplan follows within a minute.
- **Charge amount per plug-in session**: while the car is plugged in, a "Bijladen" slider on the home screen runs
  from 0 to the car's battery capacity in kWh, and shows what has been charged so far. Zonneplan is only asked for
  what is still missing. Less energy lets Zonneplan pick cheaper hours. 0 removes the plan for this session, so
  Zonneplan decides by itself. Every new plug-in starts on full again.
- **Plans made in the Zonneplan app are respected**: they are adopted as the manual moment (and a changed amount as the session's), not overwritten.
- **Savings**: after each session, a "Vorig laadmoment" block on the home screen shows the kWh charged, what it cost,
  and what it saved compared with charging straight away at plug-in (quarter-hour prices). It also shows the
  household's total since a start date, which can be reset in settings.
- **Push notifications** on every household phone: plan set, changed or failed, and Zonneplan login expired.
  Tapping one opens the home screen (or the Zonneplan link page when the login expired).
- **Installable web app (PWA)**: Chrome on Android, and Safari on iOS 16.4+ after adding it to the home screen.
  Light and dark theme, and one settings page (gear icon) for the Zonneplan link, this device and notifications.
  An installed app updates itself after a deploy: it checks for a new version whenever it comes back into view.
- **Self-hosted**: one container on a Raspberry Pi or a VPS, data in one folder. No cloud account and no Firebase
  needed.

## Requirements

- A Zonneplan account with a charge point.
- A machine with Docker: a Raspberry Pi 3B or newer with a **64-bit** OS (Pi 4/5 recommended), or any x86-64 or
  ARM64 server.
- A way to reach it over **HTTPS**. Phones only allow installable web apps and push notifications on a secure
  connection, also at home. Three routes are ready to use, see below.

The full list of what a host must provide (storage, network, clock, health check, updates) is in
[docs/host-requirements.md](docs/host-requirements.md).

## Quick start

To try it on your own computer first, without HTTPS: [`deploy/local`](deploy/local) builds the image from this
repository and serves the app at `http://localhost:8080`. See
[docs/self-hosting.md](docs/self-hosting.md#try-it-locally).

1. Pick an HTTPS route and copy its folder from [`deploy/`](deploy) to your machine:

   | Folder | Where | Needs |
   |---|---|---|
   | [`pi-tailscale`](deploy/pi-tailscale) | At home, no domain | Free Tailscale account |
   | [`pi-cloudflared`](deploy/pi-cloudflared) | At home, your own domain | Domain with DNS on Cloudflare (free plan) |
   | [`vps-caddy`](deploy/vps-caddy) | A server | Domain pointing to the server, ports 80/443 open |

2. Create the settings and fill in `.env`:

   ```bash
   cp .env.example .env
   openssl rand -hex 32   # use this as HOUSEHOLD_API_KEY
   ```

3. Start it. This pulls the public image `ghcr.io/plunje/zonneplan-charger-app` (for 64-bit ARM and x86-64); no
   account or login is needed:

   ```bash
   docker compose up -d
   ```

4. On each phone, open the URL, add the app to the home screen, enter the household key and a device name, and allow
   notifications.
5. Once per household: **Instellingen** (gear icon) → **Zonneplan-koppeling** → your Zonneplan email → the code Zonneplan emails you → choose your
   charger. Then fill in the weekly schedule.

The step-by-step guide for each route is in [docs/self-hosting.md](docs/self-hosting.md), together with updating,
backups and checks. All settings are listed in [docs/environment-variables.md](docs/environment-variables.md).

**Update**: `docker compose pull && docker compose up -d`. **Back up**: stop the stack and copy `./data`.

## Development

Requires Node.js 22.13 or newer.

```bash
cd backend && npm ci && cp .env.example .env   # set HOUSEHOLD_API_KEY
npm run dev                                    # API + poll on :8080, data in backend/.data
cd ../frontend && npm ci && npm run dev        # PWA on http://localhost:5173, proxies /api to :8080
```

Tests: `npm test` in `backend/` (Jest) and in `frontend/` (Vitest). The image: `docker build -t zonneplan-charger .`.

Layout:
- `backend/src/planning/`: the pure planner (weekly schedule, skips, manual moment, plug sessions).
- `backend/src/server/`: the HTTP server, the routes and the poll loop.
- `backend/src/clients/`: the Zonneplan client, SQLite storage and Web Push.
- `frontend/`: the React PWA and its service worker.

Checks and releases: [docs/ci-cd.md](docs/ci-cd.md).

## Contributing

Bug reports and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for how changes are proposed and
checked.

## Acknowledgements

Many thanks to [@fsaris](https://github.com/fsaris) for
[home-assistant-zonneplan-one](https://github.com/fsaris/home-assistant-zonneplan-one), the unofficial Zonneplan
integration for Home Assistant. Its work on Zonneplan's app API was the source for how this app
logs in and talks to the charger. What this app uses of that API is described in
[docs/zonneplan-api.md](docs/zonneplan-api.md).

## License

[MIT](LICENSE)
