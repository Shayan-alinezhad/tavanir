# Security Policy

## Supported versions

The latest `main` deployment is the only supported version.

## Security principles

- Secrets live only in Cloudflare secret bindings, never in source or Git.
- Every HTTP request is treated as untrusted.
- The Telegram webhook is authenticated by a secret path segment and the
  `X-Telegram-Bot-Api-Secret-Token` header.
- Admin access uses HTTP Basic auth with constant-time credential comparison
  and is fully disabled when `ADMIN_PASSWORD` is unset.
- All database access uses parameterized queries.
- Outbound fetches are restricted to the source domain (SSRF allowlist).

## Secret handling

Required secrets: `BOT_TOKEN`, `WEBHOOK_SECRET`, `TELEGRAM_SECRET_TOKEN`,
`ADMIN_PASSWORD`. Set them with `wrangler secret put <NAME>` or via the
Cloudflare dashboard. Rotate any secret that may have been exposed.

## Reporting a vulnerability

Report suspected vulnerabilities privately to the repository owner. Include
reproduction steps and impact. Do not open a public issue for unpatched
vulnerabilities. Please allow a reasonable time for a fix before any public
disclosure.

## Deployment security

See `PRODUCTION_SECURITY_CHECKLIST.md` before every production deploy.
