# 21.gifts — api

[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](./LICENSE)

Backend service for [21.gifts](https://21.gifts) — a peer-to-peer Bitcoin
Lightning donation platform with NOSTR as the invisible communication substrate.

This repository is the **canonical home** for project-level documentation
(see [`CONCEPT.md`](./CONCEPT.md)). The implemented HTTP surface is documented
in [`SPEC.md`](./SPEC.md). The frontend lives at
[`21gifts/app`](https://github.com/21gifts/app).

> **Hard rule: news is pushed to the user within one second.**
> Whatever changes what a member sees, such as a payment, its status or a message, has to appear in the open app
> within a second, because the event itself is pushed there. Asking again at intervals does not meet this rule.
> The api does not meet this yet; what is missing is a defect. The binding text is in
> [`CONTRIBUTING.md`](./CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based).

21.gifts stands on three convictions: giving is a duty of every
Christian; the best gift travels from one person to another with no
middleman; Bitcoin is the most effective money available today. The
argument is in [`CONCEPT.md`](./CONCEPT.md) (Convictions) and on
[`21.gifts/about`](https://21.gifts/about).

## 🐳 Docker image

No pre-built image is published. Build and run it locally:

```bash
docker build -t 21gifts/api:dev .
docker run --rm -p 3000:3000 21gifts/api:dev
# → http://localhost:3000/healthz
```

How production gets its image: [`CONTRIBUTING.md`](./CONTRIBUTING.md) (CI / CD).

## What this service does

The api is the "thick server" in a thin-client / thick-server architecture.
It handles everything that doesn't have to run client-side:

- **NOSTR fan-out** — accepts signed events from clients, verifies signatures, publishes to the shared `nostr.space` relay
- **NOSTR aggregation** — indexes relay events and exposes paginated reads. It has to keep a subscription to the relay open; today it queries the relay by timer, a defect against the [hard rule](./CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based)
- **LN-Address resolution + caching** — LUD-16 endpoints health-checked and normalized
- **Discovery** — recent campaigns, ordering, future categories / search
- **Anti-abuse** — rate-limiting, spam scoring, malformed-event rejection

It explicitly **does not** hold keys or sign events for the non-custodial
target (v1 signs custodial identities server-side). Guest Donate LNURL-pay
is paid in the browser; for a member's wallet address this api forwards the
LNURL metadata and invoice callback, so it sees the amount and the invoice,
but it never pays or holds funds. Fond payouts are the exception
(`POST /fond/payouts/:id/invoice` fetches a recipient BOLT11, this api still
does not pay).

## Stack

| Layer       | Choice                          |
| ----------- | ------------------------------- |
| Runtime     | [Bun](https://bun.sh) ≥ 1.4.4   |
| Language    | TypeScript (strict)             |
| Framework   | [Hono](https://hono.dev)        |
| Test runner | Vitest + `@vitest/coverage-v8`  |
| Lint        | ESLint (flat config) + Prettier |
| Validation  | Zod                             |

All non-trivial functions ship with TSDoc. Coverage is hard-gated at 100%
(lines, branches, functions, statements) on the activated surface — CI red
otherwise.

## Quick start

```bash
git clone https://github.com/21gifts/api.git
cd api
bun install
MEDIA_DIR="$(mktemp -d)" bun run dev    # → http://localhost:3000/healthz
```

## Local checks (the same gates CI runs)

```bash
bun run typecheck       # tsc --noEmit
bun run lint            # eslint + prettier --check
bun run handbook:check  # every function and HTTP endpoint must be documented
bun run e2e:check       # every HTTP endpoint request and Function: <Name> title
bun run test:coverage   # vitest with 100% threshold
bun run build           # bun build to dist/
node --test scripts/db-change-notice.test.mjs scripts/lists/lists.test.mjs
node scripts/heavy-runs/check.mjs --base origin/develop      # the touched heavy test runs
node scripts/response-times/check.mjs --base origin/develop  # the touched endpoints
```

The Postgres and Playwright tests run by topic: see
[Heavy test runs and response times](CONTRIBUTING.md#heavy-test-runs-and-response-times).

## Runtime configuration

| Variable                       | Required          | Purpose                                                                                                                                                                                         |
| ------------------------------ | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MEDIA_DIR`                    | yes               | Directory for forum video files. Missing or blank → process does not boot. Image/Compose pin `/data/media`. Not a secret.                                                                       |
| `WEBAUTHN_RP_ID`               | For passkey login | WebAuthn RP ID (`21.gifts` / `dev.21.gifts` / `staging.21.gifts` / `localhost`). Missing → passkey routes return 500; process still boots. Not a secret.                                        |
| `WEBAUTHN_RP_NAME`             | no                | Human-readable RP name (default `21.gifts`).                                                                                                                                                    |
| `CORS_ALLOWED_ORIGINS`         | no                | Comma-separated browser origins. Passkey finish allows those whose hostname is the RP ID or `app.<rpId>` only.                                                                                  |
| `LOGINS_OPEN_DEFAULT`          | no                | Login switch until an operator sets it: `open` (default) or `closed`. Any other value stops the boot. Not a secret.                                                                             |
| `RECOVERY_SHARE_REQUIRED_FROM` | no                | First UTC day (`YYYY-MM-DD`) a grant or moderator payout needs the 21.gifts recovery share. Unset or blank → not required yet. A value that is not a calendar day stops the boot. Not a secret. |
| `TRUSTED_PROXY_CIDRS`          | no                | CIDR ranges of proxies whose `cf-connecting-ip` names the client for the per-address limits. Unset or blank → loopback and private ranges; `none` → no proxy. See CONTRIBUTING.md.              |
| `APP_BUILD_REQUIRED`           | no                | App build id that session-creating requests must send in `X-App-Build`. Unset or blank → no check. Not a secret.                                                                                |

## Documentation

| Doc                                                                    | Purpose                                                                                                                                                                                                                                                             |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`docs/shop-identity.md`](./docs/shop-identity.md)                     | Every shop gets its own NOSTR identity and page `/{npub}`, shared with OpenCryptoPay (S1, S2, S3 and S5 implemented; S4, the page, is in the app)                                                                                                                   |
| [`CONCEPT.md`](./CONCEPT.md)                                           | Project vision, architecture, principles, decisions                                                                                                                                                                                                                 |
| [`SPEC.md`](./SPEC.md)                                                 | Implemented HTTP surface (request/response contracts)                                                                                                                                                                                                               |
| [`FLOWS.md`](./FLOWS.md)                                               | Core UI journeys (sign-in → profile → donate → recurring → message)                                                                                                                                                                                                 |
| [`docs/social-recovery.md`](./docs/social-recovery.md)                 | Optional securing of the account, required for grant payouts from `RECOVERY_SHARE_REQUIRED_FROM`: 12 words split 2-of-3 between two people, whose shares the api keeps only as boxes it cannot open, and a 21.gifts backup (implemented; the routes are in SPEC.md) |
| [`docs/shop-stablecoin-payment.md`](./docs/shop-stablecoin-payment.md) | Shop QR stays OpenCryptoPay; USDT or USDC on fixed EVM chains goes to Orchestra, which pays one BOLT11 to the shop (implemented; stablecoin rows only when the four shop payment variables resolve)                                                                 |
| [`scripts/shop-staging-e2e/`](./scripts/shop-staging-e2e/README.md)    | Live staging harness for one shop stablecoin payment and the return of those sats to the paying account. Dated runs live in `records/`. Not part of CI. It does not close the release checks.                                                                       |
| [`docs/wallet-release-payouts.md`](./docs/wallet-release-payouts.md)   | Daily payouts across the in-app wallet release: who is paid today, why each keeps being paid on the wallet only, and what release day needs                                                                                                                         |
| [`docs/handbook/`](./docs/handbook/)                                   | Mandatory: every function and HTTP endpoint                                                                                                                                                                                                                         |
| [`CONTRIBUTING.md`](./CONTRIBUTING.md)                                 | Dev setup, conventions, workflow                                                                                                                                                                                                                                    |
| [`SECURITY.md`](./SECURITY.md)                                         | Reporting vulnerabilities                                                                                                                                                                                                                                           |

## License

MIT — see [`LICENSE`](./LICENSE).
