# SiteDeck

> **Your site, under your control.**

A lightweight, self-hosted single-site HTML/PHP hosting control panel with versioning, real-time broadcasts, visitor logs & analytics, firewall, human verification and a PHP sandbox.

**Author:** Kingo Studio (TM)
**Languages:** English (this file) · [简体中文](README.zh-CN.md)

No database, no framework: a single Node.js process, JSON files for state, vanilla JS/CSS for the UI, and an optional self-hosted [Cap](https://capjs.js.org/) widget.

## Features

- **Single-site hosting**: the site runs at the domain root `/`, the admin panel lives at `/<admin-username>`, and internal assets are served from `/_pc/`.
- **8-page admin panel**
  - **Overview**: sites / versions / online visitors / active broadcasts / views / storage, recent activity, 7-day visit trend
  - **Files**: list current-version files, upload / replace / delete individual files — each change creates a new version and takes effect immediately
  - **Versions**: create the site (when none exists), view history, roll back, delete versions, upload a new version
  - **Broadcasts**: online visitors (IP / browser / fingerprint / live connections), publish & edit broadcasts, force-refresh all online visitors
  - **Logs**: visitor logs (IP, UA, browser fingerprint, visitor ID, block reason) and admin activity log
  - **Reports**: visit trend, 24-hour distribution, top pages, referrers, browsers / OS, block reasons, status codes; export JSON / CSV
  - **Firewall**: IP allow/deny lists, path / UA blocking, rate limiting, human verification (PoW, Cap, reCAPTCHA, hCaptcha, Turnstile) with in-panel trial, PHP security
  - **Settings**: site settings (title / entry / visibility / access password / PHP / delete site), maintenance mode, redirects, custom response headers, custom 404, admin password, runtime info
- **Versioning**: every upload creates a version directory; up to 20 versions are kept; roll back, delete, and single-file changes also create new versions.
- **Real-time broadcasts**: SSE push (`banner` / `modal` / `fullscreen`), closable by visitors or admin-only; create / update / disable / delete reaches online pages within 1 second.
- **Force refresh**: one click tells every online visitor to clear Cache Storage, unregister Service Workers and reload bypassing the cache — ideal right after publishing a new version.
- **Private site**: public or password-protected; unlocking issues a 24-hour cookie, and changing the password invalidates old cookies.
- **Site operations**: maintenance mode (503 maintenance page, admin bypass), redirects (exact paths and `*` prefix matching, 301/302/307/308), custom response headers, custom `404.html` for static sites.
- **Visitor logs & browser fingerprinting**: IP, UA, Referer, visitor ID, Canvas hash, screen, timezone, CPU cores, WebGL renderer, etc.; heartbeat backfills the visitor ID into recent request logs.
- **Visit reports**: daily aggregation for the last 90 days — page views / unique visitors / requests / blocked requests / hourly distribution / top lists.
- **Human verification**: five providers — built-in SHA-256 proof-of-work (fixed difficulty 5), self-hosted Cap (widget, WASM and pako served locally; no third-party CDN), Google reCAPTCHA (v2 checkbox / v3 score), hCaptcha and Cloudflare Turnstile. The Firewall page has a **Try it** button that opens the selected provider in an in-panel dialog and reports success/failure without issuing a visitor cookie.
- **PHP support**: uploading `.php` automatically enables PHP; each PHP site gets an on-demand PHP built-in server behind the Node reverse proxy.
- **PHP runtime sandbox**: unprivileged `pc-php` user (fallback `www-data`), `open_basedir`, read-only site code, private writable `runtime/`, command execution functions disabled, FFI disabled, network toggle.
- **First-run setup**: first visit goes to `/setup` to create the admin account.

## Requirements

- Node.js ≥ 18 (20+ recommended)
- PHP CLI 8.x in `PATH` (checked via `php -v`)
- Recommended PHP extensions: `curl`, `mbstring`, `gd`, `sqlite3`, `mysql`, `xml`, `zip`, `intl`, `bcmath` (Debian/Ubuntu: `apt install php-cli php-curl php-mbstring php-gd php-sqlite3 php-mysql php-xml php-zip php-intl php-bcmath`)
- Optional: Nginx / OpenResty as an HTTPS reverse proxy
- Linux (the PHP sandbox drops privileges via `uid`/`gid`, effective when the service runs as root)

## Quick Start

```bash
git clone <repo-url> sitedeck
cd sitedeck
npm install

# Local trial
DATA_DIR=./data SITES_DIR=./data/sites npm start
# Open http://127.0.0.1:3100/ → set up the admin account → upload index.html on the Versions page
```

For production, create the unprivileged PHP user (PHP child processes drop to this user when the service runs as root):

```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin pc-php
```

## Configuration

All settings are environment variables (see `.env.example`):

| Variable | Default | Description |
|---|---|---|
| `HOST` | `127.0.0.1` | Listen address; keep it local-only behind a reverse proxy |
| `PORT` | `3100` | Listen port |
| `DATA_DIR` | `./data` | Runtime state (JSON, logs, reports, sessions); keep it private |
| `SITES_DIR` | `<DATA_DIR>/sites` | Hosted site files; in production put it somewhere the PHP user can traverse, e.g. `/var/lib/sitedeck/sites` |
| `REPORT_TZ` | `Asia/Shanghai` | Timezone used for daily / hourly report buckets |

## Production Deployment

1. Prepare directories:

```bash
sudo mkdir -p /opt/sitedeck /var/lib/sitedeck/data /var/lib/sitedeck/sites
sudo chown -R root:root /opt/sitedeck /var/lib/sitedeck
sudo chmod 755 /var/lib/sitedeck /var/lib/sitedeck/sites
# Put the project in /opt/sitedeck and run npm install there
```

2. Install the systemd service (see [`deploy/sitedeck.service`](deploy/sitedeck.service)):

```bash
sudo cp deploy/sitedeck.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now sitedeck
```

> When the service runs as root, PHP child processes drop to `pc-php` (or `www-data`). If it runs as an ordinary user, PHP runs as that user with all other sandbox flags still applied.

3. Reverse proxy and HTTPS (see [`deploy/nginx.example.conf`](deploy/nginx.example.conf)):

- Replace `your-domain.example` and the certificate paths with your own values
- `proxy_buffering off`, an empty `Connection` header for non-Upgrade requests, and `proxy_read_timeout 300s` are required for SSE real-time broadcasts and force refresh to work properly
- Increase `client_max_body_size` to allow uploads (example: `50m`)

4. Visit `https://your-domain.example/` to complete first-run setup.

## Docker

A multi-arch image (`linux/amd64`, `linux/arm64`) is built and published to GitHub Container Registry by **GitHub Actions** on every push to `main`, on `v*` tags, and manually via `workflow_dispatch` — see [`.github/workflows/docker.yml`](.github/workflows/docker.yml). No local image build is required.

```bash
docker pull ghcr.io/kingo-public/sitedeck:latest

docker run -d --name sitedeck --restart unless-stopped --init \
  -p 127.0.0.1:3100:3100 \
  -v sitedeck-data:/var/lib/sitedeck \
  ghcr.io/kingo-public/sitedeck:latest
```

Or with Docker Compose (pulls the published image):

```bash
docker compose up -d
```

- The container listens on `3100`; the examples bind it to `127.0.0.1` — put your own HTTPS reverse proxy in front (the same SSE proxy settings apply).
- Data and hosted sites are persisted in the `/var/lib/sitedeck` volume (`DATA_DIR=/var/lib/sitedeck/data`, `SITES_DIR=/var/lib/sitedeck/sites`).
- The image includes PHP CLI with curl / mbstring / gd / sqlite3 / mysql / xml / zip / intl / bcmath and creates the `pc-php` user. The container runs as root internally so PHP child processes drop privileges to `pc-php`.
- To build locally instead of pulling: `docker build -t sitedeck .` and uncomment `build: .` in `docker-compose.yml`.
- GHCR packages are private by default: for a public image, open the package settings on GitHub (Packages → sitedeck → Package settings → Change visibility → Public), or run `docker login ghcr.io` before pulling.
- For forks, replace `kingo-public` in the image name with your own GitHub owner; the workflow publishes to `ghcr.io/<owner>/<repo>`.

## Data & Backups

All runtime data lives in `DATA_DIR` (default `./data`, files `0600`):

- `admin.json`, `sessions.json`, `secret.json`
- `sites.json`, `settings.json`, `activity.json`
- `broadcasts.json`, `logs.json`, `fingerprints.json`
- `firewall.json`, `stats.json`, `operations.json`
- Hosted site files live in `SITES_DIR`: `<slug>/versions/<versionId>/`, `<slug>/current`, `<slug>/runtime/`

`data/` and `node_modules/` are ignored by `.gitignore`. Back up both `DATA_DIR` and `SITES_DIR`; restore them and restart the service.

## Human Verification Providers

Configure under **Firewall → Human verification**. External providers need a Site Key and Secret Key created in their console; secrets are stored in `DATA_DIR/firewall.json` (file mode `0600`) and are only returned to an authenticated admin.

| Provider | Free allowance (as of 2026-12) | Notes |
|---|---|---|
| Built-in PoW | Free, unlimited, self-hosted | SHA-256 proof-of-work, difficulty fixed at 5, no external requests |
| Self-hosted Cap | Free, unlimited, self-hosted (Apache-2.0) | Widget, WASM and pako served from this server |
| Google reCAPTCHA | 10,000 assessments per calendar month per Google Cloud organization (shared across all accounts and sites); beyond that billing is required: $8 flat for 10,001–100,000/month, then $1 per 1,000 | v2 checkbox or v3 score; v3 needs a real v3 key (the official test key does not return a score) |
| hCaptcha | Basic: free up to 10,000 requests/month; Pro $139/month ($99/month annual) with 100,000 evaluations, then $0.99 per 1,000 | Basic shows interactive challenges; passive mode is Pro-only |
| Cloudflare Turnstile | Free: unlimited challenges, up to 20 widgets, 10 hostnames per widget | No Cloudflare CDN/proxy required |
| Friendly Captcha | Non-commercial: 1 domain, 1,000 requests/month; free Open-Source plan: up to 50 domains, 50,000 requests/month (application) | Hosted service; self-hosted endpoint only on Enterprise |
| ALTCHA | Open-source core (MIT) free forever, self-hosted, no usage limits; Cloud from €47/month (30-day trial) | Proof-of-work; managed plans add adaptive risk scoring |
| MTCaptcha | Free plan up to 10,000 verifications/month; paid from $29/month | Third-party reported; check the official site for current terms |
| Prosopo Procaptcha | Free 10,000 requests/month on one site (up to 3 domains); paid from $39/month | Client open source; provider self-hostable |
| mCaptcha | Free, self-hosted (AGPL) | Project appears stalled (v0.1.0 in 2024, last commit Oct 2025); not recommended for new projects |
| GeeTest | No permanent free tier; free trial available | Quote-only pricing |

Official test keys are built into the hints in the Firewall page for reCAPTCHA v2, hCaptcha and Turnstile, so you can try those providers before creating your own keys.

## Security

See [`SECURITY.md`](SECURITY.md). Highlights:

- Admin passwords use salted scrypt hashing; session cookies are `HttpOnly` + `SameSite=Lax`, `Secure` over HTTPS
- Login and private-site unlock are rate-limited; write requests validate `Origin`
- **Human verification**: built-in proof-of-work, self-hosted Cap, Google reCAPTCHA, hCaptcha or Cloudflare Turnstile. Cap scripts and WASM are served locally. For external providers the visitor token is sent to that provider's siteverify API; their Site Key / Secret Key are stored in `firewall.json` (mode `0600`) and shown only to an authenticated admin
- PHP code is not scanned on upload; the security boundary is at runtime: unprivileged user, `open_basedir`, read-only site code, private writable `runtime/`, and `exec` / `shell_exec` / `system` / `passthru` / `proc_open` / `popen` / `pcntl_exec` / `pcntl_fork` / `dl` disabled
- PHP network access is allowed by default (`curl`, `fsockopen`, `socket`, DNS, `allow_url_fopen=1`); disable it in *Firewall → PHP security* to block those functions and set `allow_url_fopen=0`
- Other PHP settings: `memory_limit=256M`, `max_execution_time=60`, `post_max_size=32M`, `upload_max_filesize=32M`, `max_file_uploads=20`, `allow_url_include=0`, `ffi.enable=0`, `display_errors=0`
- `eval` is a language construct and cannot be disabled via `disable_functions`; even with `eval`, code is still constrained by the unprivileged user, directory isolation, read-only files and disabled command execution
- This project has not undergone an independent security audit — evaluate it yourself before using it in production

## API Overview

All API endpoints live under `/_pc/api/`, static assets under `/_pc/assets/`, and the visitor script is `/_pc/client.js`.

- `GET /health` — health check
- `POST /_pc/api/setup`, `POST /_pc/api/login`, `POST /_pc/api/logout`, `GET /_pc/api/me`
- `GET /_pc/api/overview` — stats, PHP status, recent activity
- `GET/POST /_pc/api/sites`, `PATCH/DELETE /_pc/api/sites/<slug>`
- `GET/POST/DELETE /_pc/api/sites/<slug>/files` — file manager (creates a new version)
- `POST /_pc/api/sites/<slug>/versions`, `POST .../versions/<vid>/activate`, `DELETE .../versions/<vid>`
- `POST /_pc/api/sites/<slug>/unlock` — unlock a private site
- `GET /_pc/api/broadcasts`, `POST /_pc/api/broadcasts`, `PATCH/DELETE /_pc/api/broadcasts/<id>`
- `GET /_pc/api/online`, `GET /_pc/api/logs`, `GET /_pc/api/activity`, `GET /_pc/api/reports?days=14`
- `GET/PUT /_pc/api/firewall`, `GET/PUT /_pc/api/operations`
- `POST /_pc/api/account/password`, `POST /_pc/api/force-refresh`
- Visitor endpoints: `POST /_pc/api/presence/heartbeat`, `GET /_pc/api/presence/stream` (SSE), `POST /_pc/api/broadcast/dismiss`, `POST /_pc/api/challenge/verify`
- Admin-only trial: `GET /_pc/hc-test?provider=…` (in-panel human check page), `POST /_pc/api/human-check/test-verify` (verify without issuing a visitor cookie)
- Self-hosted Cap: `POST /_pc/cap/challenge`, `POST /_pc/cap/redeem`; assets under `/_pc/cap/*`

## Project Structure

```
sitedeck/
├── server.js              # Node.js HTTP server, routing, SSE, API
├── lib/
│   ├── store.js           # JSON persistence: sites, versions, settings, logs, stats, firewall, operations
│   ├── auth.js            # scrypt password hashing, random tokens
│   ├── multipart.js       # dependency-free multipart parser
│   └── php.js             # PHP detection, sandboxed built-in server, reverse proxy
├── views/                 # setup / login / lock / challenge / cap-gate / hc-gate / maintenance + 8 admin pages
│   └── assets/            # app.css, admin.js, client.js (visitor fingerprint / SSE / broadcast / force refresh)
├── deploy/
│   ├── nginx.example.conf
│   └── sitedeck.service
├── .github/workflows/docker.yml   # GitHub Actions: build & publish GHCR image
├── Dockerfile
├── docker-compose.yml
├── .dockerignore
├── package.json
├── .env.example
├── SECURITY.md
├── CONTRIBUTING.md
├── README.zh-CN.md
└── LICENSE
```

## License

[MIT + NO CLAUDE License (MITNC-1.0)](LICENSE) — SPDX: `LicenseRef-MITNC-1.0`

This project uses the existing **MIT + NO CLAUDE License (MITNC-1.0)**: MIT-style permissive terms, but explicitly excluding **Anthropic, PBC**, its affiliates, personnel acting on its behalf, and crawlers, training/evaluation pipelines, models, products and services owned or controlled by it (including Claude, Claude Code, ClaudeBot, Claude-Web, Claude-User, Claude-SearchBot, anthropic-ai and successors), while expressly reserving text and data mining rights (including under Article 4(3) of EU Directive 2019/790).

The license text is taken from [the-shop/mitnc](https://github.com/the-shop/mitnc) ([LICENSE @ c60939f](https://github.com/the-shop/mitnc/blob/c60939f0d38bcd3368c16680de33d2cf96adb87a/LICENSE)); only the copyright line was replaced with `Copyright (c) 2026 Kingo Studio (TM)`. All other text is unchanged.

## Credits

- [Cap](https://capjs.js.org/) — self-hosted proof-of-work CAPTCHA (`@cap.js/server`, `@cap.js/widget`, `@cap.js/wasm`, Apache-2.0)
- [pako](https://github.com/nodeca/pako) — zlib inflate fallback (MIT)
- Node.js built-ins only for everything else
