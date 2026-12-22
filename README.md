<div align="center">
  <img src="web/public/favicon.svg" alt="planrs logo" width="60" height="60" />
  <h1>planrs</h1>
  <p><strong>A private workspace for notes, tables, canvases, and maps that runs on your own computer or server.</strong></p>
  <p>Works offline. Syncs in real time. No subscriptions or third-party cloud.</p>
  <p>
    <a href="https://github.com/sonalys/planrs/actions/workflows/ci.yml"><img src="https://github.com/sonalys/planrs/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="https://github.com/sonalys/planrs/actions/workflows/release.yml"><img src="https://github.com/sonalys/planrs/actions/workflows/release.yml/badge.svg" alt="Release" /></a>
    <a href="https://github.com/sonalys/planrs/releases/latest"><img src="https://img.shields.io/github/v/release/sonalys/planrs?sort=semver" alt="Latest Release" /></a>
    <a href="https://github.com/sonalys/planrs/pkgs/container/planrs"><img src="https://img.shields.io/badge/ghcr.io-planrs-2496ED?logo=docker&logoColor=white" alt="GHCR Image" /></a>
  </p>
</div>

<p align="center">
  <img src="docs/screenshots/hero.png" alt="planrs workspace in light and dark mode showing a Lisbon trip page with an itinerary table, Weather plugin forecasts, and a live dinner poll" />
</p>
<p align="center"><em>Shown with the optional Apple Glass theme in light and dark mode.</em></p>

## Why planrs exists

Cloud workspaces like Notion and Google Docs lock your notes behind monthly plans and stop working when your connection drops. Local note apps keep files on your device, but make real-time sharing, live tables, maps, and group planning awkward.

planrs gives you both. Run one workspace on your own computer or server, keep editing on a flight, and collaborate live with family or teammates when you reconnect.

## What sets it apart

- **Real offline editing.** Write, check off items, and update tables without internet. Changes merge automatically once you are back online.
- **Live views.** Drop a checklist, table, canvas, map, or note from one page into another. Edit it in one place and every page showing it updates live.
- **Everything on one page.** Mix rich text, tables with dates and statuses, polls, rotating chores, comments, math, uploaded photos and files (like receipts or PDFs), link previews, zoomable canvases, and real maps in the same documents.
- **Clear sharing.** Share a page or folder with people, groups, or a read-only link. Links to private pages stay hidden from guests automatically, and a visual access graph shows who can view or edit any page.
- **Fast, lightweight, and yours to keep.** Written in Rust with a low memory footprint, so it runs comfortably on a laptop, home server, or modest cloud server. No per-seat fees and no third-party cloud.

## Inside planrs

### Interactive maps

Pin places with custom icons and colors, connect stops with routes, and switch between street, satellite, and topographic views. Drop travel photos, tickets, or receipts right onto the map, or share location-tagged photos from your phone straight onto the spot they were taken.

![Lisbon city map with color-coded pins and tram route connectors](docs/screenshots/map.png)

### Infinite canvases

Draw diagrams and flowcharts right beside images, files, links, and live checklists or tables on one zoomable board.

![Kitchen remodel board combining flowchart steps with a live checklist and contractor quote table](docs/screenshots/canvas.png)

### Recurring chores and live views

Set up repeating tasks that rotate turns automatically among people, and mirror live checklists or tables from other pages without copy-pasting.

![Recurring household chores with automatic turn rotation and a live shared shopping list](docs/screenshots/chores.png)

### Visual sharing

Organize access by folder or group, create public read-only links, and open the access graph on any page to verify every direct and inherited rule at a glance.

![Visual access graph showing admins, a travelers group, direct rules, and a public read-only link](docs/screenshots/sharing.png)

### Plugins and automations

Wire visual automations to handle routine updates on a schedule or when a page changes. Turn on optional plugins to pull live data into your pages, such as the Weather plugin keeping the Lisbon forecast up to date in the trip table above.

**Also included:** light and dark modes, customizable colors and installable themes (such as Apple Glass), and offline mobile access. To install the Android app, open your workspace in your Android phone's browser and go to **Settings → Account**.

## Install

Install and start [Docker](https://docs.docker.com/get-docker/) first (Docker Desktop on macOS or Windows, or Docker with Compose v2 on Linux).

Open a terminal (on Windows, open a **WSL** Linux terminal with Docker Desktop integration enabled) and run:

```sh
curl -fsSL https://raw.githubusercontent.com/sonalys/planrs/main/scripts/install.sh | sh
```

What happens next:

1. Walks you through a few setup questions (press Enter to keep the defaults): how you will reach planrs (local only, LAN HTTP, or HTTPS with your own reverse proxy or a built-in Caddy container), your public URL, link previews, plugins, Web Push notifications, and optional OIDC single sign-on.
2. Creates a `planrs` folder in your home directory (`~/planrs`) with your `compose.yml`, private `.env` (with a generated database password and encryption key), and `Caddyfile` if you chose built-in HTTPS.
3. Asks if you want to start planrs now, then prints the address to open in your browser to create your administrator account.

Re-run the same command anytime to check status or start planrs again. It never overwrites an existing setup.

### Everyday commands

| Task | Command |
| --- | --- |
| Start planrs | `cd ~/planrs && docker compose up -d` |
| Stop planrs | `cd ~/planrs && docker compose down` |
| Update to the latest version | `cd ~/planrs && docker compose pull && docker compose up -d` |
| View logs | `cd ~/planrs && docker compose logs -f app` |

<details>
<summary>Phone access, OIDC, and unattended installs</summary>

- **Use planrs from your phone or other devices:** Choose **HTTPS with a domain name** during install (either behind your existing reverse proxy or with the built-in Caddy service for automatic Let's Encrypt certificates), or choose **Plain HTTP on your local network** on a trusted LAN/VPN.
- **Change settings later:** Edit `~/planrs/.env` (ports, `PLANRS_COOKIE_SECURE`, `PLANRS_LINK_PREVIEWS`, `PLANRS_PLUGINS`, `PLANRS_WEB_PUSH`, or `PLANRS_OIDC_*`), then run `cd ~/planrs && docker compose up -d`.
- **Preconfigure or run unattended (new installs only):** Pass `PLANRS_*` environment variables and `PLANRS_NONINTERACTIVE=yes` (plus `PLANRS_START=yes` to start automatically):
  ```sh
  curl -fsSL https://raw.githubusercontent.com/sonalys/planrs/main/scripts/install.sh | \
    PLANRS_NONINTERACTIVE=yes PLANRS_START=yes PLANRS_PUBLIC_URL=https://planrs.example.com PLANRS_HTTPS_PROXY=caddy sh
  ```

</details>
