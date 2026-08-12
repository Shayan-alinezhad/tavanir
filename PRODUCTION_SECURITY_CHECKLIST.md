# Production Security Checklist

Complete before every production deploy.

## Secrets
- [ ] `BOT_TOKEN` set as a secret (new token; old one revoked in BotFather)
- [ ] `WEBHOOK_SECRET` set (long random, `A-Z a-z 0-9 _ -`)
- [ ] `TELEGRAM_SECRET_TOKEN` set (long random)
- [ ] `ADMIN_PASSWORD` set (strong; empty disables `/admin`)
- [ ] No secret present in `wrangler.toml`, source, or Git history

## Cloudflare configuration
- [ ] D1 binding named exactly `bargheto` attached
- [ ] Cron Triggers `0 22 * * *` and `30 3 * * *` configured
- [ ] Environment separation: production vs. any dev Worker
- [ ] (Recommended) `/admin` behind Cloudflare Access (Zero Trust)
- [ ] (Recommended) Cloudflare Rate Limiting / WAF rules enabled

## Application security
- [ ] Webhook reachable only via secret path + secret header
- [ ] `/setup` requires `?secret=` and returns 403 otherwise
- [ ] `/health` exposes no data
- [ ] Admin auth verified; wrong credentials rejected
- [ ] Outbound fetch allowlist covers source domain only

## Data
- [ ] Migrations applied (`migrations/0001_init.sql`) or schema self-healed
- [ ] All queries parameterized (no string concatenation)

## Reliability
- [ ] Outage cache TTL acceptable for freshness needs
- [ ] Rate-limit thresholds acceptable for expected traffic
- [ ] Broadcast audience size within synchronous limits (else use Queues)

## Repo hygiene
- [ ] `.gitignore` excludes `.dev.vars`, `.env`, `node_modules`, `.wrangler`
- [ ] `git status` clean; no stray private files
- [ ] CI (`.github/workflows/ci.yml`) green: syntax check + unit tests

## Post-deploy verification
- [ ] `/setup?secret=...` returns `{ ok: true }`
- [ ] `/start` in Telegram responds
- [ ] `/debug` reports record count > 0
- [ ] `/admin` login works with configured credentials

## Monitoring
- [ ] `wrangler tail` reviewed for errors after deploy
- [ ] No secrets in logs
