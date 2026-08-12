# Security Audit

## Scope

Single Cloudflare Worker (`src/worker.js`, ~2260 lines) plus its configuration,
D1 schema, and deployment surfaces. Assessed as a public production Worker with
arbitrary HTTP attackers.

## Methodology

Manual secure code review of every entry point, trust boundary, and privileged
operation; targeted checks for the OWASP categories; adversarial second pass on
each fix; unit tests for security-relevant pure functions executed with
`node --test`; syntax verification with `node --check`.

## Repository inventory

- Entry points: `fetch` (HTTP) and `scheduled` (cron).
- Routes: `/`, `/health`, `/setup`, `/webhook/<secret>`, `/cron/run`,
  `/cron/reset`, `/admin`, `/debug`.
- Data store: Cloudflare D1 (`bargheto`). No KV, R2, Durable Objects, or Queues.
- External services: Telegram Bot API; source site `baboliha.ir`; reader proxy
  `r.jina.ai` (fallback).
- Secrets: `BOT_TOKEN`, `WEBHOOK_SECRET`, `TELEGRAM_SECRET_TOKEN`,
  `ADMIN_PASSWORD`.

## Findings

| ID | Severity | Finding | Location | Status | Verification |
|----|----------|---------|----------|--------|--------------|
| C1 | Critical | Hardcoded bot token/secrets in source; token was exploited to hijack the webhook to an attacker Worker | module constants | Fixed (code) + rotation required (external) | Code reads secrets from `env` via `configure(env)`; grep confirms no token in source. Token rotation must be done by the owner. |
| C2 | Critical | Webhook accepted unauthenticated updates | `fetch` webhook route | Fixed | Requires secret path + `X-Telegram-Bot-Api-Secret-Token`; verified by code review. |
| H1 | High | Every message re-scraped the source (CPU/latency/DoS amplification) | `handleUpdate`/`handleCallbackQuery` | Mitigated | 5-minute in-memory cache via `getOutagesCached()`; keeps last good data on empty refresh. |
| H2 | High | No rate limiting; spam/abuse/enumeration | `handleUpdate` | Mitigated | Per-user in-memory limiter (8 msgs / 10s). Per-isolate; see Remaining Risks. |
| H3 | High | `/setup` unauthenticated (could re-point webhook) | `fetch` setup route | Fixed | Now requires `?secret=<WEBHOOK_SECRET>` and non-empty secrets. |
| M1 | Medium | SSRF via discovered/redirect URLs and reader proxy | `fetchSourceHtml`, `fetchViaReader`, `safeRedirectUrl` | Mitigated | Host allowlist (`assertAllowedUrl`) enforced on every outbound fetch and redirect; unit-tested against metadata/loopback/suffix-confusion hosts. |
| M2 | Medium | Reflected user query rendered into HTML message | `runSearch` success title | Fixed | Query passed through `escapeHtml`; unit-tested. |
| M3 | Medium | `/health` leaked user counts | `fetch` health route | Fixed | Returns `{ ok: true }` only. |
| M4 | Medium | Admin panel publicly reachable and brute-forceable | `/admin` | Mitigated | Constant-time Basic auth; disabled when password unset; `no-store` + CSP + `noindex`. Residual brute-force risk; see Remaining Risks. |
| L1 | Low | Outage code input unbounded | `formatCode` | Fixed (pre-existing) | Rejects non-numeric and >4-digit input; unit-tested. |
| L2 | Low | Persian/Arabic digit handling could mis-normalize | `normalizeDigits` | Verified correct | Unit-tested round-trip. |
| I1 | Info | No SQL injection found | all D1 access | Verified | All queries use `.bind()` parameters. |
| I2 | Info | No `eval`/`Function`/dynamic import | whole file | Verified | Source grep clean. |

## Root causes

- Secrets committed to source (C1/C2): configuration-in-code anti-pattern.
- Missing request authentication and throttling (C2/H2/H3): trust of inbound
  HTTP without verification.
- Unbounded outbound fetch targets (M1): user-influenced pagination/redirects.

## Fixes and tests

Security-relevant pure functions are unit-tested in `test/unit.test.mjs`
(`escapeHtml`, `safeRedirectUrl`, `assertAllowedUrl`, `normalizeDigits`,
`toPersianDigits`, `formatCode`, `pageNumberOf`, `constantTimeEqual`). See the
delivered test run output in the final report.

## Remaining risks

- In-memory rate limiting and cache are per-isolate, not globally consistent.
  For strict global limits use Cloudflare Rate Limiting rules, a Durable
  Object, or WAF. (Cannot be enforced from Worker source alone.)
- `/admin` is reachable by the public internet; recommend Cloudflare Access
  (Zero Trust) in front of it. (Dashboard change.)
- Broadcast runs inside the request; fine at current scale, use Queues for
  large audiences. (Architecture change.)
- The previously leaked bot token must be revoked/rotated in BotFather. (Secret
  rotation, external.)
- Source-site parsing depends on a third party; breakage is a reliability, not
  a security, risk. (Third-party dependency.)

## External actions required

- Rotate `BOT_TOKEN` in BotFather and set the new value as a secret.
- Set all four secrets in Cloudflare.
- Add the D1 binding `bargheto` and both Cron Triggers.
- (Recommended) Put `/admin` behind Cloudflare Access; add Cloudflare Rate
  Limiting/WAF.

## Practical security score

**82 / 100.** Strong for a single-file Worker: no injection, authenticated
webhook, no secrets in source, SSRF allowlist, output encoding, admin hardening.
A perfect score is withheld because global rate limiting, edge WAF, and
`/admin` network isolation require Cloudflare-side configuration that cannot be
asserted from source, and because secret rotation depends on the owner.
