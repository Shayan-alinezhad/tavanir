<div align="center">

## Language / زبان 🌐

🇮🇷 [فارسی (صفحهٔ فارسی)](./README.md)  |  🇬🇧 **Read in English (current page)**

[![Persian](https://img.shields.io/badge/🇮🇷_PERSIAN-CLICK_HERE-555?style=for-the-badge)](./README.md)
[![English](https://img.shields.io/badge/🇬🇧_ENGLISH-CURRENT_PAGE-2ea44f?style=for-the-badge)](./README.en.md)

---

# ⚡ Power Outage Telegram Bot (Cloudflare Workers)

### Bargheto — Baboliha Power Outage Telegram Bot

A Telegram bot that scrapes the Baboliha power-outage schedule and lets users search outages by city/code and receive automatic nightly alerts. Runs entirely on a single Cloudflare Worker with a D1 database.

![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)
![D1](https://img.shields.io/badge/Cloudflare-D1-F38020?logo=cloudflare&logoColor=white)
![Node](https://img.shields.io/badge/Node-%3E%3D20-339933?logo=node.js&logoColor=white)
![Telegram](https://img.shields.io/badge/Telegram-Bot_API-26A5E4?logo=telegram&logoColor=white)
![Tests](https://img.shields.io/badge/Tests-7%2F7_passing-2ea44f)
![Security](https://img.shields.io/badge/Security_Score-82%2F100-brightgreen)
![License](https://img.shields.io/badge/License-MIT-blue)
![PRs](https://img.shields.io/badge/PRs-Welcome-brightgreen)

[Features](#-features) • [Architecture](#-architecture) • [Install](#-local-development) • [Database](#-database-setup) • [Deploy](#-deployment) • [Config](#-environment-variables--secrets) • [Security](#-security-notes) • [FAQ](#-troubleshooting)

</div>

> Bot-facing Telegram messages are Persian by design (the audience is Persian-speaking users). Documentation and tooling are English.

---

## ✨ Features

- City and outage-code search against the source site
- Saved cities and saved codes per user
- Automatic nightly alerts via Cron Triggers (with de-duplication)
- Admin panel (`/admin`) with HTTP Basic auth for stats, CSV export, and broadcast
- Resilient scraping with a reader-proxy fallback when the source blocks direct fetches
- In-memory outage cache and per-user rate limiting

## 🏗 Architecture

```
Telegram  --webhook-->  Cloudflare Worker (src/worker.js)  -->  D1 (bargheto)
                              |  scrape (allowlisted host only)
                              v
                        baboliha.ir  (+ r.jina.ai reader fallback)
Cron Triggers  -->  scheduled() nightly alerts
```

- Entry points: `fetch` (HTTP) and `scheduled` (cron).
- Trust boundary: every HTTP request is untrusted. The webhook is authenticated with a secret path and a secret header.
- Data store: Cloudflare D1 (binding `bargheto`).
- Secrets: read only from `env` at runtime via `configure(env)`.

## 📦 Requirements

- Node.js >= 20 (local tooling and tests)
- A Cloudflare account with Workers + D1
- A Telegram bot token from BotFather
- Wrangler (`npm i`) or the Cloudflare dashboard

## 🔐 Environment variables / secrets

Set these as **encrypted secrets** (never in `wrangler.toml`, never in Git):

| Name | Type | Purpose |
|------|------|---------|
| `BOT_TOKEN` | secret | Telegram bot token from BotFather |
| `WEBHOOK_SECRET` | secret | Random string used as the secret webhook path segment |
| `TELEGRAM_SECRET_TOKEN` | secret | Random string Telegram echoes in `X-Telegram-Bot-Api-Secret-Token` |
| `ADMIN_PASSWORD` | secret | Password for `/admin` (empty disables the panel) |
| `ADMIN_USERNAME` | var (optional) | Admin username, defaults to `admin` |

Allowed characters for `WEBHOOK_SECRET` and `TELEGRAM_SECRET_TOKEN`: `A-Z a-z 0-9 _ -`.

## 💻 Local development

```bash
npm install
cp .dev.vars.example .dev.vars   # fill in your own values (never commit)
npm run check                    # syntax check
npm test                         # unit tests
npm run dev                      # wrangler dev
```

## 🗄 Database setup

```bash
wrangler d1 create bargheto
# paste the returned database_id into wrangler.toml
wrangler d1 execute bargheto --file=migrations/0001_init.sql
```

The Worker also self-heals its schema at runtime via `ensureDatabase()`.

## 🚀 Deployment

### Option A — Wrangler CLI

```bash
wrangler secret put BOT_TOKEN
wrangler secret put WEBHOOK_SECRET
wrangler secret put TELEGRAM_SECRET_TOKEN
wrangler secret put ADMIN_PASSWORD
wrangler deploy
```

### Option B — Cloudflare dashboard (no CLI)

1. Workers & Pages -> your Worker -> Edit code -> paste `src/worker.js` -> Deploy.
2. Settings -> Variables and Secrets -> add the four secrets (type: Secret).
3. Settings -> Bindings -> add a D1 binding named `bargheto`.
4. Settings -> Triggers -> add Cron Triggers `0 22 * * *` and `30 3 * * *`.

### Register the webhook (once)

Open in a browser (with your values):

```
https://YOUR-WORKER.workers.dev/setup?secret=YOUR_WEBHOOK_SECRET
```

Expect `{"ok": true, ...}`. Then send `/start` in Telegram.

## 🌐 Endpoints

| Path | Auth | Purpose |
|------|------|---------|
| `POST /webhook/<WEBHOOK_SECRET>` | secret path + secret header | Telegram updates |
| `GET /setup?secret=<WEBHOOK_SECRET>` | secret query | Register webhook + commands |
| `GET /admin` | HTTP Basic | Admin panel |
| `GET /cron/run?secret=<WEBHOOK_SECRET>` | secret query | Manual alert run |
| `GET /cron/reset?secret=<WEBHOOK_SECRET>` | secret query | Clear sent-alert memory |
| `GET /health` | none | Liveness only (no data) |

## 🛡 Security notes

- No secrets in source; all read from `env`.
- Webhook authenticated by secret path + `X-Telegram-Bot-Api-Secret-Token`.
- Admin auth uses constant-time comparison; panel disabled when password unset.
- Outbound fetches are host-allowlisted to the source domain (anti-SSRF).
- Per-user in-memory rate limiting and a 5-minute outage cache.
- All D1 queries use parameterized `.bind()`.

See `SECURITY.md`, `SECURITY_AUDIT.md`, and `PRODUCTION_SECURITY_CHECKLIST.md`.

## ❓ Troubleshooting

- Bot silent after deploy: confirm all four secrets are set, then re-open `/setup?secret=...`.
- `/setup` returns 403: the `secret` query value does not match `WEBHOOK_SECRET`.
- `/debug` shows 0 records: the source site changed or blocked scraping; the reader-proxy fallback usually recovers it.
- Admin panel 503: `ADMIN_PASSWORD` is not set.

## 📄 License

MIT
