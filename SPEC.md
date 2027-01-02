# 21.gifts — API Specification

> Canonical description of the HTTP surface implemented by this service.
> Product decisions live in [`CONCEPT.md`](./CONCEPT.md); this file owns
> request/response contracts for routes that exist in code today.

[docs/fiat-amounts.md](docs/fiat-amounts.md) is binding for every amount. A committed
amount keeps the fiat figures fixed when it was created. A typed amount is that
exact decimal string. A missing string stays null. A daily close, a later spot,
or a round trip through sats does not fill or replace it. This file does not
describe a backfill or a read that fills a committed figure that way.

The [hard rule](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based)
applies to every event: the open app has to show it within a second because it
was pushed there. This file describes what the code does today. Where it describes a
timer, a poll, or a long-poll that carries an event to the system or the user,
that path is a defect to be repaired, not the intended design.

**2026-11-13 decision:** Not-yet-invoiced fiat loan-share units are priced in
sats from the current stored `FxSpotQuote`, read once per request. Gift rows and
daily-rate proportions are not a repayment pricing source. An open invoice and
a settled part keep their stored sats. An unavailable spot leaves read-path sat
fields null; an invoice path that needs those units answers 503.

**Status**: living document. Last revised 2026-11-27 (21.gifts was unreachable from 2026-11-18 through 2026-11-27, so by owner decision every credit repayment plan starts on 2026-11-28 UTC at the earliest: a plan that would start on the day after its credit filled before 2026-11-28 starts on 2026-11-28 instead (day 0 is 2026-11-28); all of its due days, `startsOn`, `dueOn`, `daysDue`, and the `overdue` flag of `GET /loans/open` move with it, paid day numbers stay paid, and a credit filled on 2026-11-28 or later starts the day after it filled. This one limit replaces the 2026-11-16 minimum and its exception for three credits). Before that, 2026-11-16 (a daily grant is paid only when the member's qualifying server-verified shop payments on the payout UTC day and the day before sum to at least 50 % of that grant, rounded up in whole sats from the stored BTC-USD spot; moderator stipends keep the 1-sat minimum, the welcome gift keeps its exception, and a missing or unusable stored spot or a roster skip fails closed). Before that, 2026-11-14 (the external spend worker path is removed: `PAYOUT_SIGNER=fond` queues payouts in `fond_payout` as before, unset or blank means no payout sink, and `spend` is rejected at boot; `GET /invoices/passkey`, `GET /invoices/eligible`, `GET /invoices/posted`, `POST /invoices`, `POST /invoices/proof`, `POST /spend/daily-instruction`, `GET` and `POST /funding/daily-roster/document`, and `POST /funding/daily-roster/worker/*` are removed; `SPEND_URL` is no longer read and `SPEND_API_TOKEN` is only the log reference key).

---

## Implemented HTTP surface (normative)

Auth state uses `InMemoryAuthStore` when `DATABASE_URL` is unset (tests and
local boots). When `DATABASE_URL` is set, the process migrates the auth
schema and uses `PostgresAuthStore` — accounts, passkey challenges,
passkey credentials, and sessions survive a
restart. `account.linking_key` is nullable for passkey-created rows. A missing or unreachable
database URL that is set is fail-loud at boot. On the SQL path,
`NOSTR_NSEC_KEK` (64 lowercase hex) is also required; missing or malformed
KEK throws at boot. So is `RECOVERY_SHARE_KEK` (64 lowercase hex), the key
of the 21.gifts recovery share, which must differ from `NOSTR_NSEC_KEK`; a
missing or malformed value, or one equal to `NOSTR_NSEC_KEK`, throws at
boot.

**KEK ids and KEK rotation.** `NOSTR_NSEC_KEK_ID` and `RECOVERY_SHARE_KEK_ID`
(optional, a decimal integer from 1 to 2147483647, the Postgres `integer` range
of every `*_kek_id` column; default `1`) are the KEK ids the two keys carry;
every new envelope and `*_kek_id` column records the id of the key that sealed
it, and a key only ever opens envelopes under its own id. The exceptions are
the two previous keys: they carry no id and, only during KEK rotation, open
envelopes under any id other than the current one.
`RECOVERY_SHARE_KEK_PREVIOUS` (optional, 64 lowercase hex) is the previous
recovery key; it must differ from both current keys.
`NOSTR_NSEC_KEK_PREVIOUS` (optional, 64 lowercase hex, secret, never logged) is
the previous Nostr key; it must differ from `NOSTR_NSEC_KEK`,
`RECOVERY_SHARE_KEK` and `RECOVERY_SHARE_KEK_PREVIOUS`, and it is required as
soon as a member key, shop key, the Spark viewer key or a retired key is stored
under another `NOSTR_NSEC_KEK_ID`: without it the boot stops with the count. A
KEK id outside 1 to 2147483647, or a malformed or equal previous key, throws at
boot. **A new key
value always needs a new id:** before it changes anything, the SQL boot opens one
envelope stored under the current `NOSTR_NSEC_KEK_ID` (a member key, else a shop
key, else the Spark viewer key, else a retired key, else a retired viewer) with
`NOSTR_NSEC_KEK`, and one recovery share
under the current `RECOVERY_SHARE_KEK_ID` with `RECOVERY_SHARE_KEK`; when it does
not open, the boot stops with an error that names the variable and the id (never
a key). With no row under an id there is nothing to check. After every
migration and before any worker, the SQL boot rotates everything stored under
another id: every such Nostr envelope is first opened with
`NOSTR_NSEC_KEK_PREVIOUS` in a read-only pass (one that does not open stops the
boot with the count, nothing written); then each member and shop Nostr key and
the Spark viewer key is replaced by a fresh one under the current Nostr key, and
the old one is kept as a retired key sealed under the current key
(`nostr_retired_key`, additional data bound to owner type, owner id and pubkey;
`spark_viewer_retired_key`, bound to the identity public key). A retired account
key signs only the NIP-09 kind 5 deletion of a note it signed: a staff delete
(`DELETE /messages/:id`) signs each deletion with the key whose pubkey is the
stored event's,
and when none matches it publishes nothing for that note and logs
`messages.delete.nostr_key_missing` with the count only. A retired shop key is
kept only so the shop's old key stays available should a deletion path for shop
events be added; today nothing signs with it. A retired viewer only
reads wallets that have not granted the new viewer: previous wallets, which
cannot grant it, and current wallets until the member's app grants it. Spark
returns a balance of 0 and empty pages, not an error, through a viewer a wallet
never granted, so a viewer counts only when it returns data (a balance above 0,
a transfer, or a token transaction). While retired viewers exist, the worker
reads every previous wallet and every current wallet through this choice. When
no viewer returns data for a current wallet that became current after the
newest retired viewer's `retired_at` (verified or recovered after it:
`account.spark_pubkey_current_since`, set on verification and on a recovery
commit and kept when the member drops the previous wallet), the worker reads it through the current viewer
and stores its balance snapshot, 0 for the empty wallet, as without retired
viewers. Such a wallet that a retired viewer returns data for is read through
that viewer. For each previous wallet it tries
first the viewer that was current when the wallet was replaced (by
`previous_wallet.replaced_at` and each retired viewer's `retired_at`), then the
other retired viewers, newest first, then the current viewer; for each current
wallet it tries the current viewer first, then the retired viewers, newest
first. It remembers the first one with data; a current wallet read through a
retired viewer checks the current viewer first on every read and switches to it
once it returns data. When retired viewers exist and none returns data (except
for a current wallet that became current after the newest `retired_at`, above),
the worker stores no balance and no full-sync mark for that wallet and logs
`wallet_transfer.failed` (reason `PreviousWalletUnreadable` for a previous
wallet, `CurrentWalletUnreadable` for a current one). A read through the
chosen viewer that returns nothing (balance 0, no transfer, no token
transaction) stores no balance for a previous wallet or for a current wallet
read through a retired viewer: on a full scan it forgets the viewer and fails
the same way, on an incremental pass it only skips the snapshot. A current
wallet whose chosen viewer is the current one is checked again on each read:
while the current viewer returns data, or no retired viewer does, the read
stores its balance, also 0, and a full scan completes; when only a retired
viewer returns data, the wallet moves to that viewer and no 0 is stored.
Without retired viewers, current wallets use the current viewer only. Retired
keys of an earlier rotation are sealed again under the current key. Retired
pubkeys never attribute inbound events and are returned by no member or public
route; like other non-secret columns they appear in `db_change` and in the
operator read `GET /debug/db`. A zap request signed with a retired member or
shop key is attributed to nobody: it is never taken for an outside zapper
(`AuthStore.isRetiredNostrPubkey`), so the zap credits its sats without an
outside gift reply or a DM admission. Inbound direct messages are fetched only
for current keys, so a message to an old npub is not received
(docs/kek-rotation.md, Accepted limits).
Deleting an account or a shop identity, or merging an account away, deletes its
retired keys. Each recovery share is opened with `RECOVERY_SHARE_KEK_PREVIOUS` and sealed
again under the current recovery key with the same account id as additional
data. Without the previous key the shares stay as they are and
`kek.rotation.recovery_share.pending` logs their count; every share under another
id is opened with the previous key before the first one is written, and a previous
key that does not open one of them stops the boot and changes no share. The boot logs one
`kek.rotation.done` line with counts only, and the worker announces every new
Nostr key (kind 0 and kind 10002) as for a new key. Until a key is rotated,
signing treats it as missing and logs `nostr.key.kek_stale`. A second boot
changes nothing. Lookups by Nostr pubkey accept only the current key. The
operator procedure for a rotation, its log checks and its errors are in
[docs/kek-rotation.md](docs/kek-rotation.md).

`RECOVERY_SHARE_REQUIRED_FROM` (ISO date `YYYY-MM-DD`, UTC, read from the
environment) is the first day a payout needs that share: unset or blank means
not required yet, and a value that is not a calendar day throws at boot. Public gift statistics
(`GET /gifts/stats` and `GET /gifts?day=`) read the `gift` table when `DATABASE_URL` is set;
without it the process still boots and returns empty stats. Amounts are
also expressed as BTC and as the USD/CHF/EUR/PHP stored at payment time
(that stored value is what is returned). A USD stipend keeps the USD amount
that was sent. A SQL row stores those four amounts as text or SQL NULL.
SQL NULL is JSON `null` on read: it is not recomputed from the day's close
and it is not **503**. The migrate does not write a historical close onto a
null row. A null row stays null. An in-memory gift row that omits the field
entirely (`undefined`, not SQL NULL) is the same missing string. It stays null.
The read does not fill that omission from the UTC-calendar-day BTC-USD close
in `btc_usd_daily`, and it does not build CHF, EUR, or PHP from `usd_fiat_daily`.
A missing currency stays null. A missing USD does not discard a stored CHF, EUR,
or PHP on that row. One null does not null the day, the other currencies, or a
later cumulative. A day where every row lacks that currency is null. A gap day
stays `"0.00"` and does not change a running cumulative.

A member receives only on their in-app wallet, at the wallet-backed
`<username>@<host of PUBLIC_BASE_URL>` (`receivingAddress`). There is no route
to link, change, verify, or remove an external Lightning address. Without a
verified wallet a member cannot receive and cannot post (`missing` contains
`lightning-address` until the wallet is verified). The `lightning_address`
column and its data are kept but are not written by the api (new rows
take `lightning_address_verified` from its `DEFAULT false`); old gift rows are
still matched by it in the legacy boot repair of unclassified `gift.kind` rows
and in the already-paid check of the `POST /debug/spend-ping` window replay
(`listLegacyPayoutHandles`), and daily roster rows in the roster account link
(`linkDailyRosterAccounts`). Public
`GET /lightning-address` resolves LUD-16 metadata with an in-memory cache; it
does not fetch or pay invoices.

Payouts: with `PAYOUT_SIGNER=fond` decided payout instructions are queued in
`fond_payout` and paid by the Fond member from its own in-app wallet (see
[Fond payouts](#fond-payouts-fond)). This service does not pay invoices (no
LNDHub client).

CORS allows the configured origins (`CORS_ALLOWED_ORIGINS`, or the default
surfaces `https://21.gifts`, `https://dev.21.gifts`, `https://staging.21.gifts`, `https://app.21.gifts`,
`https://dev-app.21.gifts`, `https://staging-app.21.gifts`, and `http://localhost:3000`) and methods `GET`,
`POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS`, with headers `Authorization`, `Content-Type`, `Time-Zone`, and `X-App-Build`.
Sessions are sent as `Authorization: Bearer` headers — no cookies,
credentials not enabled.

Public base URLs used in examples:

| Environment | API                            | App                        |
| ----------- | ------------------------------ | -------------------------- |
| PRD         | `https://api.21.gifts`         | `https://21.gifts`         |
| DEV         | `https://dev-api.21.gifts`     | `https://dev.21.gifts`     |
| STAGING     | `https://staging-api.21.gifts` | `https://staging.21.gifts` |

| Method | Path                                                 | Auth                                                              | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------ | ---------------------------------------------------- | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/healthz`                                           | none                                                              | Liveness                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| GET    | `/info`                                              | none                                                              | Service identity                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| GET    | `/.well-known/lnurlp/:username`                      | none                                                              | LUD-16 payRequest served from the LNURL server for a verified wallet (needs `LNURL_SERVER_URL` and `PUBLIC_BASE_URL`); anything else is 404; an open till charge pins both sendable bounds; an open shop payment answers the OpenCryptoPay pay request; `timeout` waits up to 10 s, then 404 with the OpenCryptoPay body                                                                                                                                                                                                                                  |
| PUT    | `/me/wallet`                                         | Bearer                                                            | Bind wallet identity pubkey while unverified (mounted only when `LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolve)                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| PUT    | `/me/recovery-share`                                 | Bearer                                                            | Store the encrypted 21.gifts share of social recovery for the verified wallet; 200 owner JSON with `socialRecoverySetUp: true`; 503 without `RECOVERY_SHARE_KEK` (mounted only when `LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolve)                                                                                                                                                                                                                                                                                                                     |
| GET    | `/me/previous-wallets`                               | Bearer                                                            | Wallets the account had before a social recovery commit, each with its explorer soft balance or `null` (information only) (mounted only when `LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolve)                                                                                                                                                                                                                                                                                                                                                            |
| DELETE | `/me/previous-wallets/:sparkPubkey`                  | Bearer                                                            | Drop one previous wallet together with its 21.gifts share; 204 (mounted only when `LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolve)                                                                                                                                                                                                                                                                                                                                                                                                                       |
| PUT    | `/fond/deposit-address`                              | Bearer (Fond account)                                             | Register the on-chain deposit address of the Fond wallet that `GET /fond/summary` publishes as `onchainAddress`; Bitcoin mainnet only (checksum verified), 400 otherwise; when `PAYOUT_SIGNER=fond`, otherwise 404                                                                                                                                                                                                                                                                                                                                        |
| GET    | `/me/held-shares`                                    | Bearer                                                            | The caller's own held-share boxes (opaque ciphertext encrypted in the holder's browser, and the owner account id or null), oldest first; always mounted                                                                                                                                                                                                                                                                                                                                                                                                   |
| PUT    | `/me/held-shares/:id`                                | Bearer                                                            | Create (201) or replace (200) one of the caller's held-share boxes, with an optional owner account id; 400 bad id, ciphertext, or owner; 404 unknown owner; 409 `Box id in use` or `Too many held shares`; always mounted                                                                                                                                                                                                                                                                                                                                 |
| PUT    | `/me/held-shares/:id/owner`                          | Bearer                                                            | Label one of the caller's stored boxes with its owner account id; writes only the label; 200 also for the same owner again; 404 unknown box or owner; 409 another owner already set; always mounted                                                                                                                                                                                                                                                                                                                                                       |
| DELETE | `/me/held-shares/:id`                                | Bearer                                                            | Delete one of the caller's held-share boxes; 204, idempotent; always mounted                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| POST   | `/lnurlpay/:pubkey`                                  | none                                                              | Forward wallet name registration (mounted only when `LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolve)                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| POST   | `/lnurlpay/:pubkey/transfer`                         | none                                                              | Forward the Lightning address transfer of a social recovery and commit the recovery on upstream 2xx (mounted only when `LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolve)                                                                                                                                                                                                                                                                                                                                                                                  |
| POST   | `/lnurlpay/:pubkey/recover`                          | none                                                              | Forward signed recover, also for the new key of a pending social recovery, and settle a forwarded recovery (mounted only when `LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolve)                                                                                                                                                                                                                                                                                                                                                                           |
| GET    | `/lnurlpay/:pubkey/metadata`                         | none                                                              | Forward signed payment metadata (mounted only when `LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolve)                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| GET    | `/lnurlp/:username/invoice`                          | none                                                              | Forward LNURL-pay invoice for a wallet-backed username (mounted only when `LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolve)                                                                                                                                                                                                                                                                                                                                                                                                                               |
| GET    | `/verify/:paymentHash`                               | none                                                              | LUD-21 verify forward (mounted only when `LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolve)                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| GET    | `/pay/charges/:id`                                   | none                                                              | Public till receipt. `serializePosCharge`. No `accountId` and no `sparkInvoice`. 404 when missing. A paid charge is returned                                                                                                                                                                                                                                                                                                                                                                                                                              |
| GET    | `/pay/:username/charges/:id`                         | none                                                              | Same receipt when that charge belongs to `:username`. 404 when missing or owned by someone else                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| GET    | `/lnurlp/cb/:username`                               | none                                                              | Shop payment callback: the BOLT11 of the open amount, or the detail of one offered method and asset (mounted only when `LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolve)                                                                                                                                                                                                                                                                                                                                                                                  |
| GET    | `/lnurlp/tx/:username`                               | none                                                              | Shop payment proof: `tx` or `hex` of a stablecoin transfer, checked on chain and submitted to Orchestra (mounted only when `LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolve)                                                                                                                                                                                                                                                                                                                                                                              |
| GET    | `/lnurlp/wait/:payment`                              | none                                                              | Shop payment status for the payment page, held up to 25 s with `since` (mounted only when `LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolve)                                                                                                                                                                                                                                                                                                                                                                                                               |
| GET    | `/lnurlp/events/:username`                           | none                                                              | Event stream of one shop payment for the payment page: its state on opening and every change (mounted only when `LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolve)                                                                                                                                                                                                                                                                                                                                                                                         |
| GET    | `/pay/:username`                                     | none                                                              | Public pay-link card: display name, satoshi bounds, and the open charge (`id`, `amountSats`, `expiresAt`, and the six fiat fields) or `charge: null`                                                                                                                                                                                                                                                                                                                                                                                                      |
| POST   | `/pay/:username/invoice`                             | none                                                              | One BOLT11 invoice for an exact satoshi amount on the member's receiving address, plus `sparkInvoice` (or `null`) when free in-app payments are on: the open till's, or one for the posted amount                                                                                                                                                                                                                                                                                                                                                         |
| POST   | `/pay/:username/payment`                             | none                                                              | Open a shop payment for an amount the payer entered (USDT and USDC through Orchestra, or its BOLT11); 404 unless `LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolve                                                                                                                                                                                                                                                                                                                                                                                         |
| POST   | `/lnurl/pay-request`                                 | Bearer                                                            | Fetch and check the LNURL pay request of an address on another host                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| POST   | `/lnurl/invoice`                                     | Bearer                                                            | Fetch and check a BOLT11 from an address on another host for an exact amount                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| GET    | `/favicon.ico`                                       | none                                                              | Brand mark (favicon)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| GET    | `/favicon.svg`                                       | none                                                              | Brand mark (SVG favicon)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| GET    | `/apple-touch-icon.png`                              | none                                                              | Brand mark (Apple touch icon)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| POST   | `/auth/passkey/register/begin`                       | none                                                              | Issue WebAuthn creation options; 403 `app_outdated` when `APP_BUILD_REQUIRED` is set and `X-App-Build` differs; 503 `logins_closed` while the login switch is closed (always for a new account; a claim passes for the platform account or an allowlisted account)                                                                                                                                                                                                                                                                                        |
| POST   | `/auth/passkey/register/finish`                      | none                                                              | Verify attestation, issue session; 403 `app_outdated` when `APP_BUILD_REQUIRED` is set and `X-App-Build` differs; 503 `logins_closed` while the login switch is closed (platform and allowlisted accounts pass)                                                                                                                                                                                                                                                                                                                                           |
| POST   | `/auth/passkey/authenticate/begin`                   | none                                                              | Issue WebAuthn request options; 403 `app_outdated` when `APP_BUILD_REQUIRED` is set and `X-App-Build` differs                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| POST   | `/auth/passkey/authenticate/finish`                  | none                                                              | Verify assertion, issue session; 403 `app_outdated` when `APP_BUILD_REQUIRED` is set and `X-App-Build` differs; 503 `logins_closed` while the login switch is closed (platform and allowlisted accounts pass); 409 `recovery_pending` for the new passkey of a pending social recovery                                                                                                                                                                                                                                                                    |
| POST   | `/auth/passkey/replace/begin`                        | Bearer                                                            | 409 refusal after a valid Bearer (a recovery phrase cannot be replaced; no challenge)                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| POST   | `/auth/passkey/replace/finish`                       | Bearer                                                            | 409 refusal that deletes nothing and keeps the session                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| POST   | `/auth/passkey/seed/begin`                           | Bearer                                                            | Creation options for one extra seed passkey; 409 when walletRequired is already true stores a failed renew row and does not change the account; a 200 stores no row; no excludeCredentials.                                                                                                                                                                                                                                                                                                                                                               |
| POST   | `/auth/passkey/seed/finish`                          | Bearer                                                            | Verify attestation, insert an additional passkey, set walletRequired true, keep the login passkey and the session. Failure stores a failed renew row. Success stores succeeded, acknowledges open failures, and returns passkeyRenewClosed false.                                                                                                                                                                                                                                                                                                         |
| POST   | `/auth/passkey/recovery/begin`                       | none                                                              | Social recovery: forward the old wallet's signed lookup, then issue WebAuthn creation options for a new passkey on that account; 403 `app_outdated` when `APP_BUILD_REQUIRED` is set and `X-App-Build` differs; 503 `logins_closed` while the login switch is closed (platform and allowlisted accounts pass); 503 without the LNURL server                                                                                                                                                                                                               |
| POST   | `/auth/passkey/recovery/finish`                      | none                                                              | Verify the new passkey's attestation and the old wallet's signature, store a pending recovery, issue no session; same 403 `app_outdated` and 503 `logins_closed` as begin                                                                                                                                                                                                                                                                                                                                                                                 |
| GET    | `/me`                                                | `Authorization: Bearer`                                           | Account (`setup` + factual `missing` + `hasPosted` + `aboutMe` + `aboutMeHasPhoto` + `aboutMessageId` + `notificationLevel` + `notifyHearts` + `heartSats` + `amountUnit` + `locale` + `fiat` + `sparkPubkey` + `sparkWalletVerified`)                                                                                                                                                                                                                                                                                                                    |
| POST   | `/me/amount-unit`                                    | Bearer                                                            | Set owner amount-entry unit (`btc` or `fiat`, default `btc`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| POST   | `/me/heart-sats`                                     | Bearer                                                            | Set the whole-sat amount one heart payment sends (`1`–`10000000`, default `1`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| POST   | `/me/locale`                                         | Bearer                                                            | Set owner UI language (`en`, `de`, `es`, or `fil`). Null until set. `onlyIfUnset` does not overwrite a stored value.                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| POST   | `/me/fiat`                                           | Bearer                                                            | Set owner fiat (`CHF`, `EUR`, `USD`, or `PHP`). Null until set. `onlyIfUnset` does not overwrite a stored value.                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| GET    | `/me/activity`                                       | Bearer                                                            | Donation given + received series (non-loan forum zaps plus daily and welcome gifts; loans, repayments, and moderator stipends omitted) plus outstanding owedSats and creditSats                                                                                                                                                                                                                                                                                                                                                                           |
| GET    | `/me/loans`                                          | Bearer                                                            | The member's own loans still collecting or being repaid, with what is due now                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| GET    | `/loans/open`                                        | none                                                              | Public list of open funded loans that have an account id: borrower, outstanding amount, and overdue                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| POST   | `/me/wallet-backup-seen`                             | Bearer                                                            | Records that this account can show a recovery phrase. Not a confirmation and not a setup step. Empty body. Does not change `walletRequired`.                                                                                                                                                                                                                                                                                                                                                                                                              |
| POST   | `/me/passkey-renew/report`                           | Bearer                                                            | Client `failed` or `cancelled` renew attempt. Stores a row; does not change the account. `succeeded` is 400. Returns owner JSON including `passkeyRenewFailed`, `passkeyRenewClosed`, and `passkeyRenewPrfUnsupported`. `passkeyRenewClosed` is true only while `walletRequired` is false.                                                                                                                                                                                                                                                                |
| POST   | `/me/passkey-renew/ack`                              | Bearer                                                            | Acknowledges failed unacknowledged renew rows only. Empty body. Returns owner JSON including `passkeyRenewFailed`, `passkeyRenewClosed`, and `passkeyRenewPrfUnsupported`. `passkeyRenewPrfUnsupported` is true only when the newest unacknowledged failed row is `prfUnsupported`. `passkeyRenewClosed` is true only while `walletRequired` is false.                                                                                                                                                                                                    |
| GET    | `/view/:viewKey`                                     | none                                                              | Public profile card by view key                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| GET    | `/view/:viewKey/about/photo`                         | none                                                              | Profile-note photo bytes for the view-key card                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| GET    | `/view/:viewKey/activity`                            | none                                                              | Public activity payload for the account behind the view key                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| GET    | `/view/:viewKey/posts`                               | none                                                              | Same post list as the member card, for the account behind the view key                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| GET    | `/view/:viewKey/shops`                               | none                                                              | Same shop list as the member card, for the account behind the view key                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| GET    | `/view/:viewKey/credits`                             | none                                                              | Same credit list as the member card, for the account behind the view key                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| GET    | `/view/:viewKey/replies`                             | none                                                              | Same reply list as the member card, for the account behind the view key                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| POST   | `/me/setup/skip`                                     | Bearer                                                            | Skip name or receiving-wallet (`lightning-address`) wizard step                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| POST   | `/me/name`                                           | Bearer                                                            | Set/replace display name (profile note when name + a verified wallet are set); auto-assign username when free                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| POST   | `/me/username`                                       | Bearer                                                            | Set unique LUD-16 / NIP-05 local-part (cannot skip; fixed once wallet verified; no trailing/double dot)                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| POST   | `/me/location`                                       | Bearer                                                            | Set, change, or clear free-text profile location                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| PUT    | `/me/about`                                          | Bearer                                                            | Set/clear About me text and optional photo on the profile note                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| GET    | `/me/about/photo`                                    | Bearer                                                            | Owner profile-note photo bytes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| GET    | `/pictures/me`                                       | Bearer                                                            | Owner profile-photo bytes. Not the wide image and not the About me photo                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| PUT    | `/pictures/me`                                       | Bearer                                                            | Set or clear the round profile photo. Not the wide image and not the About me photo                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| GET    | `/pictures/:file`                                    | none                                                              | Public profile photo when the extension matches. Kind:0 `picture`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| GET    | `/banners/me`                                        | Bearer                                                            | Owner wide-image bytes. Not the About me photo                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| PUT    | `/banners/me`                                        | Bearer                                                            | Set or clear the wide image. A portrait is rejected. Not the About me photo                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| GET    | `/banners/:file`                                     | none                                                              | Public wide image when the extension matches. Kind:0 `banner`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| POST   | `/me/forum-laws-dismissed`                           | Bearer                                                            | Dismiss welcome-forum living-room laws                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| POST   | `/me/wallet-intro-seen`                              | Bearer                                                            | Mark the in-app wallet intro as seen                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| POST   | `/me/notification-level`                             | Bearer                                                            | Set owner fan-out filter (`all` / `active` / `mentions` / `none`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| POST   | `/me/rules-agreement`                                | Bearer                                                            | Record living-room rules agreement                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| GET    | `/members/:accountId`                                | Bearer                                                            | Live member identity + profile note + `aboutMeHasPhoto` + counts + `trust`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| GET    | `/members/:accountId/activity`                       | Bearer or operator key token                                      | Same activity payload as `/me/activity` for that member                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| GET    | `/members/:accountId/posts`                          | Bearer                                                            | Live member top-level notes (latest 200)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| GET    | `/members/:accountId/shops`                          | Bearer                                                            | Live member shop notes (latest 200)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| GET    | `/members/:accountId/credits`                        | Bearer                                                            | Live member credit notes (latest 200)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| GET    | `/members/:accountId/replies`                        | Bearer                                                            | Live member replies (latest 200)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| GET    | `/mentions`                                          | Bearer                                                            | Suggestions for `@` (`q` empty = first 20 alphabetical). A token matches the start of the username, a `.` `_` `-` segment, or the start of the display name or one of its words; a token containing `.` `_` `-` is whole-string only. Does not store `@` marks                                                                                                                                                                                                                                                                                            |
| GET    | `/accounts/by-username/:username`                    | Bearer                                                            | Exact account `{ id, username, name }`. `username` is the stored string. `name` is the stored display name, including null                                                                                                                                                                                                                                                                                                                                                                                                                                |
| GET    | `/trust-chain`                                       | Bearer                                                            | Founder seeds (empty edges); `?around=<id>` one hop of stored public edges                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| POST   | `/trust/verify`                                      | Bearer (moderator+)                                               | Staff: confirm a person in real life (`verified`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| POST   | `/trust/propose-moderator`                           | Bearer (moderator+)                                               | Staff: propose a verified member as moderator                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| GET    | `/trust/proposals`                                   | Bearer (moderator+) or operator key token                         | Staff: list pending moderator proposals                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| POST   | `/trust/confirm-moderator`                           | Bearer (moderator+)                                               | Staff: second, independent confirmation → `moderator`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| POST   | `/trust/reject-moderator`                            | Bearer (moderator+)                                               | Staff: reject an open proposal (subject stays verified)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| POST   | `/trust/appoint-moderator`                           | Bearer (founder)                                                  | Founder: appoint a moderator directly                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| GET    | `/fond/summary`                                      | none                                                              | Public Fond totals when `PAYOUT_SIGNER=fond`; otherwise 404                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| GET    | `/fond/payments`                                     | none                                                              | Public completed Fond payments with keyed ids, stored figures, no fee, and an opaque keyed cursor when `PAYOUT_SIGNER=fond`; otherwise 404                                                                                                                                                                                                                                                                                                                                                                                                                |
| GET    | `/fond/payments/events`                              | none                                                              | Public server-sent events: `payments` when the list changed, `compared` when the comparison with the source that every connection starts has ended                                                                                                                                                                                                                                                                                                                                                                                                        |
| POST   | `/funding/apply`                                     | Bearer                                                            | Open to verified and above: 400 About me / photo / location, 409 already pending, trial, or admitted, 200 pending, 503. Basis 403.                                                                                                                                                                                                                                                                                                                                                                                                                        |
| GET    | `/funding/applications`                              | Bearer (moderator+) or operator key token                         | Staff pending grant queue                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| GET    | `/funding/applications/:accountId`                   | Bearer (moderator+) or operator key token                         | Staff grant review                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| POST   | `/funding/trial`                                     | Bearer (moderator+)                                               | One-UTC-day trial                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| POST   | `/funding/admit`                                     | Bearer (moderator+)                                               | Admit grant while the round has a free place; full round → 409 `All grant places are taken`                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| GET    | `/funding/places`                                    | none                                                              | Public: grant round places (`round`, `startsAt`, `places`, `admitted`, `placesLeft`, `nextGoalShops`)                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| POST   | `/funding/reject`                                    | Bearer (moderator+)                                               | Reject grant                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| POST   | `/funding/withdraw`                                  | Bearer                                                            | Member leaves the grant program: pending, trial, or admitted → `withdrawn`; frees an admitted place. 409 otherwise. Basis 403                                                                                                                                                                                                                                                                                                                                                                                                                             |
| GET    | `/funding/withdrawals`                               | Operator key token                                                | Operator: every withdrawal from the grant program, newest first, from `db_change`; any session → 401; key login not loaded → 503                                                                                                                                                                                                                                                                                                                                                                                                                          |
| GET    | `/funding/daily-roster`                              | At least initiator Bearer or operator key token                   | Operator token skips the gate; else 401 no session, then 403, then the store. Success 200 is only `{ comment, paymentsEnabled, defaultAmountUsd, recipients: [{ address, amountUsd, accountId, username, name }], moderatorPaymentsEnabled, moderators: [{ address, amountUsd, accountId, username, name }] }`. `defaultAmountUsd` is always 1. Moderator rows stay out of `recipients`. 502 Daily roster is unavailable.                                                                                                                                 |
| GET    | `/funding/daily-roster/links`                        | Operator key token                                                | Operator check of the roster account link: `{ rows, linked, unlinked: [{ bucket, address, amountUsd }], buckets: { daily, moderator } }`, each bucket `{ rows, linked, totalUsd, linkedUsd }`. 401 without an operator token; 503 without a loaded key login. 502 Daily roster is unavailable.                                                                                                                                                                                                                                                            |
| POST   | `/funding/daily-roster/comment`                      | Bearer, at least initiator (moderator and software developer 403) | 401 no session, then 403, then the store. Success 200 is only `{ comment, paymentsEnabled, defaultAmountUsd, recipients: [{ address, amountUsd, accountId, username, name }], moderatorPaymentsEnabled, moderators: [{ address, amountUsd, accountId, username, name }] }`. `defaultAmountUsd` is always 1. 502 Daily roster is unavailable.                                                                                                                                                                                                              |
| POST   | `/funding/daily-roster/payments`                     | Bearer, at least initiator (moderator and software developer 403) | 401 no session, then 403, then the store. Success 200 is only `{ comment, paymentsEnabled, defaultAmountUsd, recipients: [{ address, amountUsd, accountId, username, name }], moderatorPaymentsEnabled, moderators: [{ address, amountUsd, accountId, username, name }] }`. `defaultAmountUsd` is always 1. 502 Daily roster is unavailable.                                                                                                                                                                                                              |
| POST   | `/funding/daily-roster/recipients`                   | Bearer, at least initiator (moderator and software developer 403) | 401 no session, then 403, then `{ accountId, amountUsd }` or `{ username, amountUsd }`. Route loads the account; the wallet does not matter. Unknown account → 400 Unknown person. Store load failure → 502 Daily roster is unavailable. The API store lists the account id. Success 200 is only `{ comment, paymentsEnabled, defaultAmountUsd, recipients: [{ address, amountUsd, accountId, username, name }], moderatorPaymentsEnabled, moderators: [{ address, amountUsd, accountId, username, name }] }`. Local bad body → Invalid person or amount. |
| POST   | `/funding/daily-roster/recipients/update`            | Bearer, at least initiator (moderator and software developer 403) | 401 no session, then 403, then `{ username, amountUsd }` (or `{ address, amountUsd }` with the row's edit key). Success 200 is only `{ comment, paymentsEnabled, defaultAmountUsd, recipients: [{ address, amountUsd, accountId, username, name }], moderatorPaymentsEnabled, moderators: [{ address, amountUsd, accountId, username, name }] }`. `defaultAmountUsd` is always 1. 502 Daily roster is unavailable. String key + bad amount → Invalid address or amount; otherwise, or no such account, Unknown address.                                   |
| POST   | `/funding/daily-roster/recipients/delete`            | Bearer, at least initiator (moderator and software developer 403) | 401 no session, then 403, then `{ username }` (or `{ address }` with the row's edit key). Success 200 is only `{ comment, paymentsEnabled, defaultAmountUsd, recipients: [{ address, amountUsd, accountId, username, name }], moderatorPaymentsEnabled, moderators: [{ address, amountUsd, accountId, username, name }] }`. `defaultAmountUsd` is always 1. 502 Daily roster is unavailable. Local bad body or no such account → Unknown address.                                                                                                         |
| POST   | `/funding/daily-roster/moderators`                   | Bearer, at least initiator (moderator and software developer 403) | 401 no session, then 403, then `{ accountId, amountUsd }` or `{ username, amountUsd }`. Route loads the account; the wallet does not matter. Unknown account → 400 Unknown person. A group member who earns no moderator-group pay (`software_developer`, `director`) → 400 Invalid person or amount. Store load failure → 502 Daily roster is unavailable. The API store lists the account id. Success 200 includes `moderatorPaymentsEnabled` and `moderators`. Moderator rows stay out of `recipients`. Local bad body → Invalid person or amount.     |
| POST   | `/funding/daily-roster/moderators/update`            | Bearer, at least initiator (moderator and software developer 403) | 401 no session, then 403, then `{ username, amountUsd }` (or `{ address, amountUsd }` with the row's edit key) updates a stipend. Success 200 includes `moderatorPaymentsEnabled` and `moderators`. String key + bad amount → Invalid address or amount; otherwise, or no such account, Unknown address.                                                                                                                                                                                                                                                  |
| POST   | `/funding/daily-roster/moderators/delete`            | Bearer, at least initiator (moderator and software developer 403) | 401 no session, then 403, then `{ username }` (or `{ address }` with the row's edit key) deletes a stipend. Success 200 includes `moderatorPaymentsEnabled` and `moderators`. Local bad body or no such account → Unknown address.                                                                                                                                                                                                                                                                                                                        |
| POST   | `/funding/daily-roster/moderators/payments`          | Bearer, at least initiator (moderator and software developer 403) | 401 no session, then 403, then `{ enabled: boolean }` sets `moderatorPaymentsEnabled` only. Success 200 includes `moderatorPaymentsEnabled` and `moderators`. Non-boolean enabled → Invalid payments switch.                                                                                                                                                                                                                                                                                                                                              |
| GET    | `/funding/payout-days`                               | Bearer (moderator+) or operator key token                         | Staff seven-UTC-day grant payout matrix (`days`: `blocked` / `missed` / `paid`; `welcome`: seven booleans, same order)                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| GET    | `/shops/activity`                                    | none                                                              | 30-UTC-day shop till-charge counts (`days`: `{ day, shopCount }`, oldest first, zeros included)                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| GET    | `/shops/activity/shops`                              | Bearer (moderator+)                                               | Staff-only per-shop activity list: the shops `/shops/activity` counts, zero-charge shops included (`shops`: `{ noteId, name, npub, accountId, username, activeDays, lastChargeDay }`)                                                                                                                                                                                                                                                                                                                                                                     |
| GET    | `/funding/goal`                                      | Bearer (any role) or operator key token                           | 7-UTC-day shop till-charge counts plus how many shops had a charge on 5 of those days (`days`, `qualifyingShops`)                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| GET    | `/messages`                                          | none for active / Bearer                                          | Public active window with no header; otherwise Bearer. List top-level notes (+ visible `replyCount`); 409 if rules missing; name-copy notes without photo, extra stills, or video are omitted; About me text stays                                                                                                                                                                                                                                                                                                                                        |
| GET    | `/messages/compose-target`                           | Bearer                                                            | Platform profile note `{ messageId, sats, firstPostFree }` for a 1-sat compose fee to 21.gifts                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| GET    | `/messages/places`                                   | Bearer                                                            | Live top-level forum pins; 409 if rules missing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| GET    | `/messages/shops/public`                             | Public                                                            | Homepage map and table: listed, complete shop pins (the OpenCryptoPay set) with allowlisted fields, at most 1000, `Cache-Control: public, max-age=60`; 503 Messages are unavailable                                                                                                                                                                                                                                                                                                                                                                       |
| GET    | `/shops`                                             | Public                                                            | Public. shops of { npub, name, place }, optional nextCursor, limit default 20 max 100, 400 Invalid limit / Invalid cursor, 503 Shops are unavailable.                                                                                                                                                                                                                                                                                                                                                                                                     |
| GET    | `/shops/:npub`                                       | Public                                                            | Public shop by npub; known hex redirects; a shop that is no longer public is 410                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| POST   | `/messages`                                          | Bearer                                                            | Post text/photo; 409 if rules/name/username/verified wallet missing; 403 text-only below verified, except the free first post and a reply on the own note                                                                                                                                                                                                                                                                                                                                                                                                 |
| GET    | `/messages/hidden`                                   | Bearer (moderator+) or operator key token                         | Staff log of soft-hidden notes (session or an operator key token)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| GET    | `/messages/:id`                                      | none / Bearer (moderator+)                                        | Live public JSON; staff hidden GET includes `deletedAt`/`deletedBy`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| GET    | `/messages/:id/external-shops`                       | none                                                              | Public external shop list                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| GET    | `/messages/:id/external-credits`                     | none                                                              | Public external credit list                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| GET    | `/links/:code`                                       | none                                                              | Public 8-hex prefix of exactly one message or account id                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| GET    | `/messages/:id/replies`                              | none / Bearer (moderator+)                                        | Live replies; staff `listReplies(..., true)` includes hidden children even under a live parent                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| GET    | `/messages/:id/photo`                                | none / Bearer (moderator+)                                        | Live photo bytes; staff hidden bytes `Cache-Control: private, no-store`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| GET    | `/messages/:id/video.*`                              | none / Bearer (moderator+)                                        | Live video bytes; staff hidden bytes `Cache-Control: private, no-store`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| DELETE | `/messages/:id`                                      | Bearer (moderator+)                                               | Soft-hide note + direct replies; retract in-app notifications; external target also blocks that pubkey                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| PATCH  | `/messages/:id/place`                                | Bearer (moderator+)                                               | Set or replace the map pin on a live top-level shop note                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| PATCH  | `/messages/:id/shop-account`                         | Bearer (moderator+)                                               | Set or replace the 21.gifts account on a live top-level shop note                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| PATCH  | `/messages/:id/text`                                 | Bearer (moderator+)                                               | Replace the text of a live top-level shop note; the shop tag stays                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| PATCH  | `/messages/:id/photos`                               | Bearer (moderator+)                                               | Replace the stills of a live top-level shop note; a video stays; no edit history                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| GET    | `/messages/:id/edits`                                | Bearer (moderator+) or operator key token                         | Staff edit history of a shop note, newest first                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| POST   | `/messages/:id/invoice`                              | Bearer                                                            | NIP-57 zap / BOLT11 plus `sparkInvoice` (or `null`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| GET    | `/habits`                                            | none                                                              | Public member habits. A bearer includes private notes only on the caller's own rows.                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| POST   | `/habits`                                            | Bearer                                                            | Add, edit, archive, or log a habit; comment; delete a comment; or mint `{ pr, amountSats }` for a comment.                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| GET    | `/messages/:id/repayment`                            | none                                                              | Public credit ledger: who gave, and each repayment share                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| POST   | `/messages/:id/repayment`                            | Bearer                                                            | Author pays the next giver share from their own wallet. A repeat for that unpaid share returns the outstanding invoice. Includes `sparkInvoice` (or `null`).                                                                                                                                                                                                                                                                                                                                                                                              |
| POST   | `/messages/:id/repayment/due`                        | Bearer                                                            | Author gets every payable repayment bill of the loan at once (at most 60), plus the due shares that wait for a giver who cannot receive                                                                                                                                                                                                                                                                                                                                                                                                                   |
| POST   | `/contact`                                           | Bearer                                                            | Send private in-app contact `{ text }`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| GET    | `/pos`                                               | Bearer                                                            | Open till charge or null, plus up to 20 history rows and up to 20 `received` payments without a till charge (last 24 h); `charge.shopPayment` when the LNURL server resolves                                                                                                                                                                                                                                                                                                                                                                              |
| POST   | `/pos`                                               | Bearer                                                            | Pin one whole-sat amount for five minutes; ends the account's open shop payment                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| DELETE | `/pos`                                               | Bearer                                                            | Cancel every unexpired pending till charge and its open shop payment                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| GET    | `/conversations`                                     | Bearer                                                            | List visible private threads (per-row `unreadMessageCount`; envelope `unreadCount` is thread count)                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| GET    | `/conversations/moderator-group`                     | Bearer (director+)                                                | Open/ensure closed moderator-group tool (group members: at least director, not the platform account)                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| POST   | `/conversations`                                     | Bearer                                                            | Open thread from a forum note (`forumMessageId`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| GET    | `/conversations/:id`                                 | Bearer                                                            | Oldest-first messages (`?sinceMessageId=` long-polls until that id exists; a defect, see its section)                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| GET    | `/conversations/:id/messages/:messageId/photo`       | Bearer                                                            | Private photo 0 bytes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| GET    | `/conversations/:id/messages/:messageId/photo/:file` | Bearer                                                            | Private extra stills 1–9 (`{1-9}.{jpg, jpeg, png, webp}`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| POST   | `/conversations/:id`                                 | Bearer                                                            | Send `{ text?, photo?, photos? }` (stills on every kind; photo rows skip Nostr)                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| POST   | `/conversations/:id/invoice`                         | Bearer                                                            | NIP-57 zap / BOLT11 for a private gift (`{ sats, text? }` → `{ pr, amountSats, messageId, sparkInvoice }`)                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| POST   | `/conversations/:id/read`                            | Bearer                                                            | Stamp last-read for the viewer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| POST   | `/conversations/:id/messages/:messageId/translate`   | Bearer                                                            | Translate stored conversation text (`{ target }` → `{ translatedText, cached }`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| GET    | `/notifications`                                     | Bearer                                                            | List + unreadCount; drop leftover hidden forum_post/forum_reply (zap checks parent only)                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| POST   | `/notifications/read-all`                            | Bearer                                                            | Mark all notifications read                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| POST   | `/notifications/read-by-message`                     | Bearer                                                            | Mark forum and zap notifications for one opened note read and return dismiss tags                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| POST   | `/notifications/read-visible`                        | Bearer                                                            | Mark forum notifications whose event is the fully shown note read and return dismiss tags                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| POST   | `/notifications/:id/read`                            | Bearer                                                            | Mark one notification read                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| GET    | `/lightning-address`                                 | none                                                              | Resolve LUD-16 metadata (cached)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| POST   | `/diagnostics`                                       | none                                                              | `{ event }` plus optional `name`, `message`, `prfPresent`, `challengeId`, `accountId`, `stage`, `status`, `path` → `204`; 600 global per minute                                                                                                                                                                                                                                                                                                                                                                                                           |
| GET    | `/debug/auth/challenge`                              | none                                                              | 60-second single-use challenge for the operator login with SSH keys                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| POST   | `/debug/auth`                                        | none (signed challenge)                                           | Operator login with SSH keys: `{ challenge, signature }` → 15-minute key token of level `read`, `write`, or `admin`                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| GET    | `/debug/accounts`                                    | `Authorization: Bearer`                                           | Operator account listing (operator key token)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| GET    | `/debug/accounts/:id`                                | `Authorization: Bearer`                                           | Operator one-account detail (operator key token)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| GET    | `/debug/accounts/:id/held-shares`                    | `Authorization: Bearer`                                           | Operator read of the held-share boxes an account keeps and the boxes labelled with it, never a ciphertext (operator key token)                                                                                                                                                                                                                                                                                                                                                                                                                            |
| POST   | `/debug/accounts`                                    | `Authorization: Bearer`                                           | Operator provision name + optional username (operator key token)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| PATCH  | `/debug/accounts/:id`                                | `Authorization: Bearer`                                           | Operator set `role` / `username` / `platform` / `sessionRefused`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| POST   | `/debug/accounts/:id/session`                        | `Authorization: Bearer`                                           | Operator mint of a member bearer (operator key token)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| POST   | `/debug/accounts/merge`                              | `Authorization: Bearer`                                           | Operator merge of one account into another (operator key token)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| POST   | `/debug/shop-proofs/:id/retry`                       | `Authorization: Bearer`                                           | Operator retry of a `stuck` shop payment proof (operator key token; mounted only when `LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolve)                                                                                                                                                                                                                                                                                                                                                                                                                   |
| GET    | `/debug/api-log`                                     | `Authorization: Bearer`                                           | Operator HTTP audit log (operator key token); follow `before`/`beforeId`; no query string, body, or Authorization stored                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| GET    | `/debug/diagnostics`                                 | `Authorization: Bearer`                                           | Operator diagnostic log (operator key token); newest 200; no secrets                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| GET    | `/debug/db`                                          | `Authorization: Bearer`                                           | Operator page through every public table (an operator key token); a live member session at least `software_developer` can read only `wallet_balance_snapshot`, `wallet_payment`, `wallet_transfer`, `wallet_token_transaction`, and `fond_deposit_address`; follow `nextCursor`                                                                                                                                                                                                                                                                           |
| GET    | `/debug/contacts`                                    | `Authorization: Bearer`                                           | Operator contact listing (operator key token)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| GET    | `/debug/invoices`                                    | `Authorization: Bearer`                                           | Operator invoice attempts, forum and conversation (operator key token)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| POST   | `/debug/invoices/settle`                             | `Authorization: Bearer`                                           | Resumable operator settlement of a paid forum invoice (operator key token)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| POST   | `/debug/spend-ping`                                  | `Authorization: Bearer`                                           | Replay one qualifying top-level forum post onto that post's UTC day and return accepted or skipped; not limited to the clock day. With `{ from, to, dryRun? }` instead, replay every payout trigger of that window (posts, members' own moderator-group messages, not gift/stipend lines with `giftForMessageId` set, `/trial`, `/admit`, welcome), daily payouts and moderator stipends on each event's own UTC day, and return each event's outcome and totals (operator key token)                                                                     |
| GET    | `/debug/welcome-sweep`                               | `Authorization: Bearer`                                           | Welcome sweep switch and the accounts the sweep would ping now, without pinging (operator key token)                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| PUT    | `/debug/welcome-sweep`                               | `Authorization: Bearer`                                           | Body `{ enabled }`. Turn the 15-minute welcome sweep on or off; off on every boot (operator key token)                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| GET    | `/debug/zap-ingests`                                 | `Authorization: Bearer`                                           | Operator kind:9735 ingest log (operator key token)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| GET    | `/debug/messages`                                    | `Authorization: Bearer`                                           | Operator forum listing including hidden rows and replies (operator key token)                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| GET    | `/debug/messages/:id`                                | `Authorization: Bearer`                                           | Operator single-note fetch including hidden rows (operator key token)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| GET    | `/debug/messages/:id/photo`                          | `Authorization: Bearer`                                           | Operator photo bytes including hidden notes (operator key token)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| PUT    | `/debug/messages/:id/video`                          | `Authorization: Bearer`                                           | Operator restore of missing forum-video bytes (operator key token)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| POST   | `/debug/messages/:id/restore`                        | `Authorization: Bearer`                                           | Operator unhide of a soft-hidden forum note (operator key token)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| GET    | `/debug/external-pubkeys`                            | `Authorization: Bearer`                                           | Operator lists entitled and blocked external pubkeys (operator key token)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| GET    | `/debug/trust-edges`                                 | `Authorization: Bearer`                                           | Operator trust-edge listing (operator key token)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| POST   | `/debug/trust-edges`                                 | `Authorization: Bearer`                                           | Operator trust-edge backfill (operator key token); does not change `role`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| DELETE | `/debug/trust-edges`                                 | `Authorization: Bearer`                                           | Operator trust-edge delete (operator key token); does not change `role`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| GET    | `/push/vapid-public`                                 | Bearer                                                            | VAPID public key for Web Push subscribe                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| POST   | `/me/push-subscriptions`                             | Bearer                                                            | Upsert a browser PushSubscription                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| DELETE | `/me/push-subscriptions`                             | Bearer                                                            | Remove a browser PushSubscription                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| POST   | `/me/wallet/report`                                  | Bearer                                                            | `{ balanceSats, syncedAt, payments }` → `{ acknowledgedIds }`; balance snapshot plus idempotent payment upsert with a server-side category; 60/account/min; 1 MiB                                                                                                                                                                                                                                                                                                                                                                                         |
| POST   | `/me/wallet/counterparties`                          | Bearer                                                            | `{ payments: [{ id, direction }] }` → `{ counterparties }`; named from the caller's completed server-observed `wallet_transfer` row of type `transfer` only, after the caller's own completed report; 1–32 ids, trimmed to 1–256 characters; 60/account/min; 16384 bytes                                                                                                                                                                                                                                                                                  |
| POST   | `/me/events`                                         | Bearer                                                            | `{ events: [{ name, at, path, props }] }` (at most 50) → `{ accepted, dropped }`; allow-listed interaction log; 30/account/min; 64 KiB                                                                                                                                                                                                                                                                                                                                                                                                                    |
| POST   | `/debug/push-ping`                                   | Bearer operator key token                                         | Enqueue a test push for one account                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| POST   | `/debug/shop-keys`                                   | Bearer operator key token                                         | Store the existing OpenCryptoPay private key of one named shop note. Body `{ messageId, secret }`. Returns `{ messageId, npub }`. Does not log or return the secret. The same key again is success. A different stored key is 409.                                                                                                                                                                                                                                                                                                                        |
| POST   | `/debug/shop-notes`                                  | Bearer operator key token                                         | Store one live top-level shop note that has a till account and no pin. Body `{ text, shopUsername, authorId }`. The pin is not accepted. Returns `{ id, shopNpub }`. `POST /messages` still refuses a shop without a pin.                                                                                                                                                                                                                                                                                                                                 |
| POST   | `/debug/push-broadcast`                              | Bearer operator key token                                         | `{ title, body, link?, usernames?, dryRun? }` → 202 `{ id, targeted, queued, optedOut, noSubscription }` (dry run 200 `{ dryRun: true, recipients }`); queued on the push outbox                                                                                                                                                                                                                                                                                                                                                                          |
| GET    | `/debug/push-broadcast/:id`                          | Bearer operator key token                                         | Delivery counts of one broadcast `{ id, queued, pending, delivered, dropped, failed }`                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| POST   | `/debug/passkey-renew/reopen`                        | Bearer operator key token                                         | Delete one account's failed passkey-renew rows so the blocking dialog opens again. Refuses when a seed is already stored.                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| GET    | `/debug/logins`                                      | Bearer operator key token                                         | Login switch `{ open, source, defaultOpen, allowlist }`; `source` is `stored` or `default` (`LOGINS_OPEN_DEFAULT`)                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| PUT    | `/debug/logins`                                      | Bearer operator key token                                         | Body `{ open }`. Stored value wins over `LOGINS_OPEN_DEFAULT`. Existing sessions are not touched                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| POST   | `/debug/logins/allowlist`                            | Bearer operator key token                                         | Body `{ accountId }`. Account may start a session while logins are closed. 404 for an unknown account                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| DELETE | `/debug/logins/allowlist/:accountId`                 | Bearer operator key token                                         | Remove one account from the login allowlist                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| DELETE | `/debug/sessions`                                    | Bearer operator key token                                         | Delete every `auth_session` row → `{ deleted }`; those bearers answer 401                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| GET    | `/debug/dump`                                        | `Authorization: Bearer`                                           | Operator catalog of allowlisted tables (operator key token)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| GET    | `/debug/dump/:table`                                 | `Authorization: Bearer`                                           | Operator catalog of one allowlisted table (operator key token)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| GET    | `/gifts`                                             | none                                                              | Outbound gifts for one UTC day (`?day=`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| GET    | `/gifts/stats`                                       | none                                                              | Aggregated outbound gift statistics                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| GET    | `/wallets/stats`                                     | none                                                              | Public member-wallet totals by UTC day, with carry-forward balances and funded-wallet counts                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| GET    | `/wallets/usage`                                     | none                                                              | Public aggregate wallet usage since the release (no auth)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| GET    | `/fx/spot`                                           | none                                                              | Current BTC price in USD, CHF, EUR, PHP (stored quote, refreshed every 5 minutes; a defect, see its section)                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| GET    | `/messages/stats`                                    | none                                                              | Living forum notes and replies counted together, by UTC day                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

Auth column: "Bearer (X+)" means minimum role X — X or any higher role.

### Login controls

Two server-side request checks and one operator action for a release. The
two checks only apply to the passkey steps that lead to a session:
`POST /auth/passkey/register/begin` (new account and claim),
`POST /auth/passkey/register/finish`, `POST /auth/passkey/authenticate/begin`
(build check only), `POST /auth/passkey/authenticate/finish`, and the social
recovery ceremony `POST /auth/passkey/recovery/begin` and
`POST /auth/passkey/recovery/finish`, whose new passkey later signs in to the
recovered account. The operator mint `POST /debug/accounts/:id/session` is
exempt from both checks. Refusals are JSON `{ error, code }` with a stable
`code`:

| Check       | Status | `code`          | `error`                                             |
| ----------- | ------ | --------------- | --------------------------------------------------- |
| App build   | 403    | `app_outdated`  | `A new app version is ready. Reload the page.`      |
| Logins open | 503    | `logins_closed` | `Logins are paused for an update. Try again later.` |

- **App build.** When `APP_BUILD_REQUIRED` is set (trimmed, non-empty), the
  request must carry the header `X-App-Build` with exactly that value
  (trimmed, case-sensitive). The check runs before every other check. Unset
  or blank → no check.
- **Login switch.** `open` is the stored `app_setting` row `logins_open` once
  `PUT /debug/logins` ran, otherwise `LOGINS_OPEN_DEFAULT` (`open` | `closed`,
  default `open`; any other value stops the boot). While closed, only the
  platform account (`isPlatform`) and accounts on `login_allowlist` may start a
  session; a new registration is always refused. Finish steps check after the
  passkey is verified and before any account, credential, or session write.
  Recovery begin checks once the account of the old wallet key is found,
  before the LNURL server is contacted; recovery finish checks once the
  challenge's account is loaded, before the passkey is verified. Neither
  writes anything when refused. Existing sessions are not checked.
- **End all sessions.** `DELETE /debug/sessions` deletes every `auth_session`
  row and returns `{ deleted }`. Every bearer that held one answers 401 on its
  next request.

Storage: `app_setting` and `login_allowlist` (`docs/schema/login_gate.sql`),
migrated at boot when `DATABASE_URL` is set and covered by `db_change`; in
memory otherwise (a memory boot always starts from `LOGINS_OPEN_DEFAULT`).

## Role hierarchy

Roles have explicit ranks: `basis` 0, `verified` 1, `director` 2,
`moderator` 3, `fond` 4, `software_developer` 5, `initiator` 6, `founder` 7.
A higher rank
can always do and see everything a lower rank can; equal ranks can do the
same things. Every route that names a role names the **minimum** role:
"Bearer (moderator+)" means that rank or higher, "Bearer (verified+)" means
that rank or higher. Permission text names the minimum rank only. Do not write
"moderator or initiator" or „Moderator oder Initiator“. Permission checks use
`roleAtLeast` (`src/lib/auth/roles.ts`); an equality test on the caller's role
is a defect. The one named exception is `earnsModeratorGroupPay` (no
moderator-group payout for `software_developer`); `forumRateLimitExempt` is a
normal minimum (`roleAtLeast(role, 'software_developer')`). The daily payout roster is `roleAtLeast(role, 'initiator')`, so the
software developer, fond, moderator, and director are excluded.

The `director` (film director, user decision 2026-12-01) is a member of the
closed Moderators group (`isModeratorGroupMember` is
`roleAtLeast(role, 'director')`, platform account excluded) but not a
moderator: every "Bearer (moderator+)" route and every staff tool stays
`roleAtLeast(role, 'moderator')`, so a director has exactly the rights of
`verified` plus the group (reading and writing `moderator_group`, its unread
badge pin, and its Web Push). A director earns no moderator-group payout
(`earnsModeratorGroupPay` also requires `roleAtLeast(role, 'moderator')`, a
normal minimum, so the director needs no second named exception): no
spend ping for a group message, no stipend invoice for a `groupMessageId`, no
stipend in the `/debug/spend-ping` window replay, and
`POST /funding/daily-roster/moderators` refuses a director (400 Invalid person
or amount).

A state check on the
_subject_ of an action
names its minimum too when the rule is cumulative: a
subject already at or above moderator standing is
`roleAtLeast(subject.role, 'moderator')`, so confirm, appoint, and the public
propose edge never demote or hide an initiator, software developer, fond, or
founder. A director is not at moderator standing: the public propose edge of
a director stays private, and a confirm replay on a director answers 409
instead of the already-moderator 200. Appoint refuses a subject at or above
director standing that is not yet a moderator (`roleAtLeast(subject.role,
'director')` → 409), so appoint never overwrites a director. The exact
"subject is still `verified`" pending-proposal rule stays
exact, so propose, confirm, and reject answer 409 for a director. Initiator,
software developer, and director are not created by propose, confirm,
or appoint. Only the boot UPDATE and operator `PATCH /debug/accounts/:id` set
them (the director only `PATCH /debug/accounts/:id`). The boot migration runs under a fixed advisory lock. When the old
`account.staff_tag` column exists, it sets `role = 'software_developer'` for
rows labelled `software_developer` whose role is `basis`, `verified`,
`moderator`, or `fond` (every rank below software developer that existed
then), then drops the
column. An `initiator` or `founder` with that label keeps its role.

### `GET /healthz`

Liveness probe. No I/O; always succeeds when the process is up.

**Response** `200`:

```json
{
  "status": "ok",
  "service": "21gifts-api",
  "version": "0.1.0",
  "wallet": {
    "lnurlServer": true,
    "zapSigning": true,
    "freePayments": true,
    "passkey": true
  }
}
```

`version` is `SERVICE_VERSION` (env) or `"0.1.0"` when unset.

`wallet` reports which in-app wallet features this process has configured.
Each field is a boolean resolved once at boot; the response never contains an
env value, key, or URL, and `wallet` never changes `status` or the HTTP code.

| Field          | `true` when                                                                                                                                                             |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lnurlServer`  | `LNURL_SERVER_URL` and `PUBLIC_BASE_URL` are http(s) URLs (`resolveLnurlServerConfig`)                                                                                  |
| `zapSigning`   | `LNURL_ZAP_NSEC_HEX` is 64 hex characters and `SPARK_OPERATOR_URL` is unset, blank, or http(s)                                                                          |
| `freePayments` | `lnurlServer` and `zapSigning`: free in-app payments between members are on                                                                                             |
| `passkey`      | `WEBAUTHN_RP_ID` is a known RP ID and an allowed CORS origin matches it (`resolveWebAuthnConfig`, the check the passkey routes make); otherwise those routes answer 500 |

### `GET /info`

Service identity for clients. Does not expose runtime configuration.

**Response** `200`:

```json
{
  "service": "21gifts-api",
  "version": "0.1.0",
  "description": "Backend for 21.gifts — peer-to-peer Bitcoin Lightning donations with NOSTR-native communication.",
  "repository": "https://github.com/21gifts/api"
}
```

### `GET /.well-known/lnurlp/:username`

Public LUD-16 payRequest for `<username>@<host of PUBLIC_BASE_URL>` (in
production `username@21.gifts`). No auth. Looks up the
stored username via `getAccountByUsername` after `normalizeUsername` on
the path param. A member receives only on their in-app wallet: when
`LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolve and the account has a
verified wallet key (`sparkPubkeyVerifiedAt` is a number), the pay request
comes from the self-hosted LNURL server (`GET /.well-known/lnurlp/<username>`,
5 s timeout, fixed `Host`, 120 requests per minute per client address); it is
returned only when `walletPayRequest` accepts it with callback
`<PUBLIC_BASE_URL>/lnurlp/<username>/invoice`. There is no pass-through to
any other provider. The LNURL server is asked first on every request, also
when the answer below is the OpenCryptoPay pay request of a shop payment;
its `metadata` is the metadata of that pay request. Exactly one query key
`version` with the value `2` selects [OpenCryptoPay v2](#opencryptopay-v2),
which never asks the LNURL server; the rest of this section is the answer
without it, also for any other or a repeated `version`.

CORS origin and methods match `/.well-known/nostr.json`
(`Access-Control-Allow-Origin: *`, methods `GET` / `OPTIONS`).
The pay request itself is `Cache-Control: no-store`. `public, max-age=60`
stays on `GET /.well-known/nostr.json` only.

Every error body on this route has the five fields of the shop payment
error body ([Shop payment in USDT and USDC](#shop-payment-in-usdt-and-usdc)):
`statusCode`, `message`, `error`, `status` (`ERROR`), and `reason`, the
last four except `status` carrying the same text. The one exception is the
404 for no pending payment (under `timeout` below): it adds the shop's
OpenCryptoPay fields, and its `error` is `Not Found` while `message` and
`reason` are `No pending payment found`, as in the standard's example.

Username invalid (`normalizeUsername` returns null), unknown
(`getAccountByUsername` undefined), an account without a verified wallet,
or the LNURL server not configured → **Response** `404`:

```json
{
  "statusCode": 404,
  "message": "Not found",
  "error": "Not found",
  "status": "ERROR",
  "reason": "Not found"
}
```

For a verified wallet key, an upstream 404 → **Response** `404` with the
same body.

The store throws → **Response** `502` with the text
`Lightning Address could not be resolved`.

For a verified wallet key, over the limit → **Response** `429` with the
text `Too many requests`.

For a verified wallet key, the LNURL server being unreachable, another
non-2xx status, unparsable JSON, or a document `walletPayRequest` rejects
→ **Response** `503` with the text `Lightning Address could not be resolved`.

Success → **Response** `200`. When the LNURL server is not configured, the
route is the 404 above. When it resolves, the shop payment rules below
decide between today's pay request and the OpenCryptoPay pay request.

**Today's pay request.** The provider payRequest JSON. Callback and
metadata are not rewritten. A waiting charge rewrites only `minSendable`
and `maxSendable`, both to the charge amount in millisats. A waiting charge
is an unexpired pending till charge with no shop payment, or whose shop
payment is `ended`. A charge whose shop payment is `open` is answered as
the open amount below. A pending charge whose shop payment is `accepted` or `paid` does not pin, so
the response is the unpinned pay request, and any LNURL wallet can still
pay the sticker.

**Open amount.** The account's open amount is its shop payment whose
status is `open` while `now` is before its `window_ends_at`. An account has
at most one. While it exists, the response is the OpenCryptoPay pay request
for it, with or without `timeout`, written with `Content-Type:
application/json`, CORS `*`, methods `GET, OPTIONS`, and
`Cache-Control: no-store`. The table is the complete body:

| Field               | Value                                                                                                                    |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `id`                | the username                                                                                                             |
| `tag`               | `payRequest`                                                                                                             |
| `callback`          | `<PUBLIC_BASE_URL>/lnurlp/cb/<username>`                                                                                 |
| `minSendable`       | the payment's sats times 1000                                                                                            |
| `maxSendable`       | the same value                                                                                                           |
| `metadata`          | the metadata of today's pay request, unchanged                                                                           |
| `displayName`       | the trimmed account name, or the username when it is blank (as `GET /pay/:username`)                                     |
| `standard`          | `OpenCryptoPay`                                                                                                          |
| `possibleStandards` | `["OpenCryptoPay"]`                                                                                                      |
| `displayQr`         | `false`                                                                                                                  |
| `recipient`         | `{ "name": <the same shop name> }`                                                                                       |
| `quote`             | `{ "id": <current quote id>, "expiration": <quote expiry>, "payment": <shop payment id> }`                               |
| `requestedAmount`   | `{ "asset": "BTC", "amount": <sats / 100000000> }`, a JSON number in plain notation (never `1e-8`)                       |
| `transferAmounts`   | the stored array of the current quote: Lightning first, then each offered method in method-table order, USDT before USDC |

A `transferAmounts` entry is
`{ "method", "minFee", "assets": [{ "asset", "amount" }], "available": true }`.
Lightning has `minFee` 0 and one asset `BTC` whose `amount` is the sats
divided by `SATS_PER_BTC` (`satsToBtcString`, put through the canonical
form). A stablecoin method has `minFee` in wei as a JSON
number and one asset per offer, whose `amount` is the offer's `amountIn`
divided by 10 to the power of its decimals. Every `amount` string has no
exponent, no trailing zero after the point, and no point for a whole
number (`0.00001`, `1.5`, `12`): the canonical decimal form of
`canonicalDecimal` (`src/lib/decimal.ts`), which `canonicalGoalAmount`
uses with eight decimals and the stablecoin amounts with 6 or 18.
Timestamps are `toISOString` output.

A fetch starts a replacement in the background when the current quote has
a stablecoin entry, less than 45 s remain before its expiry, at least 45 s
remain before `window_ends_at`, the payment has had fewer than 4
replacements, and stablecoin rows are on for the username. It joins an
entry already in `#replacements` when those rows are on. The fetch returns
that quote while it is unexpired. When the quote has expired, it re-reads
under the account row lock. While the payment is still `open` and its
window has not ended, it returns the newest quote when that quote is still
valid, and otherwise inserts a Lightning-only row and returns that row. It
does not wait for the replacement or for Orchestra. Only a later fetch sees
a replacement quote that is not stored yet. The replacement's external
calls (route list, gas prices, and quotes) have a 4 s budget
(`SHOP_REPLACEMENT_BUDGET_MS`). They run outside the account's in-process
creation lock. Gas prices and quotes end
`SHOP_REPLACEMENT_COMMIT_MARGIN_MS` (500 ms) before that budget. The route
list ends at the earlier of that deadline and 1 s after the start. The
creation lock and the database transaction can wait longer. The
replacement carries the payment and quote snapshot that the fetch judged
replaceable. Before calling Orchestra it revalidates that
the payment is still eligible and the starting quote is still newest.
A newer Lightning-only fallback with unchanged `replacements` still lets
the run continue. Under the account row lock the commit allows a newer
Lightning-only row only after a quote request was sent. When the newest
quote has offers (another container's replacement came first), the losing
run inserts nothing; only a later fetch sees the winning quote. When a
quote request was sent, one conditional update (`status` `open`,
`replacements` unchanged from the snapshot, at least 45 s left in the
window) increments `shop_payment.replacements` and inserts the new quote
only when that update changed the row. The conditional update checks
`replacements` in both cases and increments the counter only when a
request was sent. With two containers in a deploy, the conditional update
makes one run win as a whole, and only a later fetch sees its quote. A
Lightning-only row made by a fetch after the replacement read its starting
quote still lets a run that sent a quote request insert its offers quote,
under the same conditions. A replacement that sent no quote request (no
route list, no candidate pair, no fresh spot, or no quote budget) runs the
same conditional update without the increment and inserts its
Lightning-only row only while the starting quote is still newest. A
fallback row written after the read blocks that second Lightning-only row.
Otherwise the run inserts nothing and produces no result. A Lightning-only
row made without an Orchestra call is not a replacement. The replacement
and the Lightning-only fallback read the clock after the account row lock.
A second fetch in the same process uses the running replacement and does
not wait for it. A fetch whose current quote is still valid answers that
quote. When the quote has expired, it re-reads under the account row lock.
While the payment is still `open` and its window has not ended, it returns
the newest quote when that quote is still valid, and otherwise inserts the
Lightning-only row and returns that row. It does not wait for the
replacement. Only a later fetch sees a replacement quote that is not stored
yet. The replacement finishes in the background. Its offers quote is
current for a fetch that reads after the commit.
When no new offer passes, the new quote is Lightning-only (its expiry is
`window_ends_at`). A Lightning-only quote is never replaced. The
Lightning-only row an expired quote gets in the same fetch, when the
re-read inserts one, is not a replacement. `quote.payment` never changes
for a payment. When the payment stops being `open` between these steps,
the api reads the account's state
again. When another payment is the open amount
now (a new payer amount replaced it, or a charge's creation inserted one),
the request answers that open amount as above, once per request. Otherwise,
and when that payment also stops being `open` before it is answered, it
answers as without an open amount from the state: a charge that is still
waiting keeps today's pinned pay request, and anything else gets today's
unpinned one (or, with `timeout` or `method`, the 404 for no pending
payment).

**Waiting for a pending charge.** A pending charge with no shop payment
starts or joins the creation procedure, also when no stablecoin is
configured, but the fetch does not wait for it. The arrival is taken as the
route's first statement. It answers at once with today's Lightning request
pinned to the charge amount; the creation goes on in the background and a
later scan finds the payment. A charge has at most one creation in flight,
from the moment it is queued until it ends: requests for the same charge
(and the creation `POST /pos` starts) share it instead of queueing another
run. A creation that ends earlier (it re-reads and stops at once because
the charge already has a payment or is no longer pending, or it fails) ends
the in-flight run, and the next request starts a new one. A request with
`timeout` still follows the waiting rule below, but it too never waits for
the creation or Orchestra.

**`timeout`.** When the query has `timeout` (any value, also empty), the
value is a whole number of seconds: only digits count, values above 10
count as 10, and anything else counts as 0. Until the time is up the api
re-reads every `WAIT_SATS_POLL_MS` (250 ms) until it finds an open amount
or a pending charge whose shop payment is missing or `open`. At most 50
requests per process wait at the same time; a further request checks once
and answers at once. This re-read loop is a defect against the
[hard rule](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based).
With an open amount or such a charge the answer is as
without `timeout`. With neither (a pending charge whose shop payment is
`accepted`, `paid`, or `ended` counts as nothing waiting) →
**Response** `404`:

```json
{
  "id": "<username>",
  "displayName": "<shop name>",
  "standard": "OpenCryptoPay",
  "possibleStandards": ["OpenCryptoPay"],
  "displayQr": false,
  "recipient": { "name": "<shop name>" },
  "statusCode": 404,
  "message": "No pending payment found",
  "error": "Not Found",
  "status": "ERROR",
  "reason": "No pending payment found"
}
```

**Simplified flow.** A request with `method` first applies the rules
above, including `timeout` and a background replacement. The answer uses
the quote this fetch returns. With an open amount it then answers exactly
as `GET /lnurlp/cb/:username` with that `method`, the request's `asset`,
and that quote id; a repeated `quote`,
`method`, or `asset` key is the callback's 400. When the payment stops
being `open` after its current quote was read and before that answer
reads the account's state (for example, a new payer amount replaced it),
the request reads the state again as under **Open amount** above:
another open amount is answered the same way, once per request, and
otherwise it is the 404 above, never the callback's 404 `Quote expired`.
Without an open amount it is the 404 above.

Usernames `invoice` and `cb`, and any username that ends in `.`, never get
stablecoin rows: no shop payment is created for them, and they keep
today's pay request, pinned while a till charge is pending, also with
`timeout`, `method`, or `asset` (no wait and no 404).

### `PUT /me/wallet`

Bearer session. Mounted only when `LNURL_SERVER_URL` and
`PUBLIC_BASE_URL` resolve; otherwise Hono's default 404.
`LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolve when both are http or
https URLs (`resolveLnurlServerConfig`); otherwise the feature is off.
Body:

```json
{ "sparkPubkey": "02aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }
```

`sparkPubkey` must normalise to 66 lowercase hex matching
`/^0[23][0-9a-f]{64}$/`. Claims the key via `claimSparkPubkey` while the
account is unverified. A second PUT overwrites freely until verification.
Requires a non-blank username and `walletRequired: true`.

Missing/invalid bearer → **Response** `401` `{ "error": "Unauthorized" }`.

Bad body or key → **Response** `400`
`{ "error": "Expected a JSON body with a \"sparkPubkey\" of 66 hex characters" }`.

Blank/null username → **Response** `409`
`{ "error": "missing_requirements", "missing": ["username"] }`.

`walletRequired` not true → **Response** `409`
`{ "error": "Wallet is not set up" }`.

Already verified (or concurrent verification) → **Response** `409`
`{ "error": "Wallet is already connected" }`.

Success → **Response** `200` with the owner JSON (includes `sparkPubkey`
and `sparkWalletVerified`). Logs `account.wallet.claimed` `{ accountId }`
(never the key).

### `PUT /me/recovery-share`

Bearer session. Stores the 21.gifts share of social recovery
([docs/social-recovery.md](docs/social-recovery.md), The 21.gifts share).
Mounted only when `LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolve;
otherwise Hono's default 404. Body (strict):

```json
{
  "sparkPubkey": "02aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "share": "<20 lowercase words of 4 to 8 letters, single spaces>"
}
```

`share` is the raw SLIP-39 mnemonic of member index 2, not the app's QR
payload. The api encrypts it with `RECOVERY_SHARE_KEK` (AES-256-GCM, the
account id as additional data) and stores the envelope for that wallet key in
one locked step under the account row; a second PUT for the same wallet
replaces it. No route returns it. No request path decrypts it; only the KEK
rotation at boot opens it to check the key and seal it again.

Missing/invalid bearer → **Response** `401` `{ "error": "Unauthorized" }`.

No `RECOVERY_SHARE_KEK` (a memory boot), checked before the body →
**Response** `503` `{ "error": "Social recovery is unavailable" }`.

Bad JSON, another shape, a `sparkPubkey` that does not normalise to 66
lowercase hex, or a share that is not 20 lowercase words → **Response** `400`
`{ "error": "Expected a JSON body with sparkPubkey and a recovery share" }`.

Wallet not verified → **Response** `409`
`{ "error": "Wallet is not connected" }`.

`sparkPubkey` is not the account's verified wallet key, also when the wallet
changes before the locked write → **Response** `409`
`{ "error": "Wallet changed" }`.

Encryption or store throw → **Response** `503`
`{ "error": "Social recovery is unavailable" }` and
`account.recovery_share.failed` `{ accountId }` with the error name and code.

Success → **Response** `200` with the owner JSON, now with
`socialRecoverySetUp: true`. Logs `account.recovery_share.stored`
`{ accountId, replaced }`; never the share, the key, or the body. The first
share of the current wallet (not a replacement), from the UTC day
`RECOVERY_SHARE_REQUIRED_FROM` on, reads the grant and, when the
member is eligible today with that share, sends the daily ping of today's
newest live top-level photo or video, as `POST /funding/trial` does, without
a second share read. Before that day, or while it is unset, the share made
nobody payable, so nothing is read or pinged. A failed grant, roster,
stored-spot, or shop-sum read or ping logs `funding.daily_ping.failed`
`{ accountId }` and the answer stays 200.

**Storage.** `recovery_share` (`docs/schema/recovery_share.sql`): primary key
`(account_id, spark_pubkey)`, `recovery_share_ciphertext`, `stored_at`.
`recovery_share_ciphertext` is a secret column: `db_change` keeps only its
SHA-256 and `GET /debug/db` only its length. Migrated with the auth schema
when `DATABASE_URL` is set and covered by `db_change`; in memory otherwise.

### `GET /me/previous-wallets`

Bearer session. The wallets the account had before a social recovery commit,
newest first. Mounted only when `LNURL_SERVER_URL` and `PUBLIC_BASE_URL`
resolve; otherwise Hono's default 404.

**Response** `200`:

```json
{
  "wallets": [
    {
      "sparkPubkey": "0281363910b0dc0015a4a25e758da30f0e28388ea5252c0e3713936f2d4ef7d3d5",
      "sparkAddress": "spark1…",
      "replacedAt": 1761700000000,
      "balanceSats": 1234
    }
  ]
}
```

`wallets` is empty when there is none. `replacedAt` is the commit time (epoch
ms). `balanceSats` is the soft balance (`btcSoftBalanceSats`, incoming
transfers that are not claimed yet included), which the api reads for every
wallet in parallel, anonymously and without an API key, from the public
explorer `GET https://api.sparkscan.io/v1/address/<sparkAddress>?network=MAINNET`
(5 s timeout, no redirects). Any failure or another shape gives `null`
(unknown) and logs `spark_explorer.unavailable` (with the explorer's HTTP
status when there is one, never the address). The value is information
only: no route and no app action depends on it.

Missing/invalid bearer → **Response** `401` `{ "error": "Unauthorized" }`.

Store throw → **Response** `503` `{ "error": "Wallet data is unavailable" }`
and `account.previous_wallets.failed` `{ accountId }`; the explorer is not
called.

**Storage.** `previous_wallet` (`docs/schema/previous_wallet.sql`): primary
key `(account_id, spark_pubkey)`, `spark_address`, `replaced_at`, written by
the recovery commit. Migrated with the auth schema when `DATABASE_URL` is set
and covered by `db_change`; in memory otherwise. The same commit sets
`account.spark_pubkey_current_since` (`timestamptz`, NULL until a wallet is
verified) to the commit time; verification sets it too. Dropping a previous
wallet does not change it, so the wallet worker still knows when the current
wallet became current. The auth migration backfills it once, idempotently,
for verified rows where it is NULL with the later of `spark_pubkey_verified_at`
and the account's newest `previous_wallet.replaced_at`.

### `DELETE /me/previous-wallets/:sparkPubkey`

Bearer session. Drops one previous wallet of the account and, in the same
statement, the account's 21.gifts recovery share of that key. The app offers
it only once that wallet, opened with its words, reads a balance of 0.
Mounted only when `LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolve;
otherwise Hono's default 404.

Missing/invalid bearer → **Response** `401` `{ "error": "Unauthorized" }`.

`:sparkPubkey` does not normalise, or is not a previous wallet of the
account (also on a repeat) → **Response** `404` `{ "error": "Not found" }`.

Store throw → **Response** `503` `{ "error": "Wallet data is unavailable" }`
and `account.previous_wallets.failed` `{ accountId }`.

Success → **Response** `204` with no body. Logs
`account.previous_wallet.dropped` `{ accountId }`, never the key.

**Storage.** Deletes the `previous_wallet` row
(`docs/schema/previous_wallet.sql`) and the account's `recovery_share` row of
that key (`docs/schema/recovery_share.sql`) in one statement. Migrated with
the auth schema when `DATABASE_URL` is set and covered by `db_change`; in
memory otherwise.

### `PUT /fond/deposit-address`

Bearer session of the Fond account. The Fond wallet is the in-app wallet of
the Fond account, so only its signed-in app can read the wallet's Bitcoin
deposit address; this route lets that app register it. `GET /fond/summary`
publishes it as `onchainAddress`, so a payer can deposit to the Fond on-chain
next to its Lightning address `<FOND_USERNAME>@<host>`. Routed only when
`PAYOUT_SIGNER=fond`.

**Request**

```json
{ "address": "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4" }
```

`PAYOUT_SIGNER` is not `fond` → **Response** `404` `{ "error": "Not found" }`.

Missing/invalid bearer → **Response** `401` `{ "error": "Unauthorized" }`.

`canSignFondPayouts` rejects the account (another account, below `fond`, the
platform account) → **Response** `403` `{ "error": "Fond only" }`. The gate is
the one of `GET /fond/payouts`.

`address` missing, not a string, or not a Bitcoin mainnet address with a
verified checksum → **Response** `400`
`{ "error": "Expected a JSON body with an \"address\" that is a Bitcoin mainnet address" }`.
Accepted are Base58Check P2PKH (`1…`) and P2SH (`3…`), bech32 segwit v0
(`bc1q…`, 20- or 32-byte program), and bech32m taproot (`bc1p…`, 32-byte
program). Testnet, signet, and regtest addresses are refused. An upper-case
segwit address is stored lower-cased.

Store throw → **Response** `503`
`{ "error": "Wallet data is unavailable" }` and
`fond.deposit_address.failed`.

Success → **Response** `200` `{ "address": "<stored address>" }`. The address
replaces a previous one. The same address again is a `200` without a write.
A changed address logs `fond.deposit_address.changed`, never the address.

`GET /fond/summary` gains `"onchainAddress": "<address>" | null`: the stored
address of the Fond account, `null` when none is registered and on the zero
summary (no Fond account, or an account that may not sign Fond payouts).
Every other summary field is unchanged.

**Storage.** One `fond_deposit_address` row per account
(`docs/schema/fond_payout.sql`), migrated with `fond_payout` when
`DATABASE_URL` is set and covered by `db_change`; in memory otherwise. This
route is its only writer, for the session account that passed the gate.
An account merge deletes the merged account's row: it names an address of
that account's wallet, which the survivor does not take over.

### `GET /me/held-shares`

Bearer session. The caller's own held-share boxes: social recovery shares
this member keeps for other members, each encrypted in the holder's browser
under a key from the holder's own 12 words (docs/social-recovery.md,
Held-share boxes). The api never opens a box. It returns the owner account id
the holder's app reported for each box, which it cannot check against the
ciphertext. Always mounted, also without the LNURL server.

Missing/invalid bearer, or a `session_refused` account → **Response** `401`
`{ "error": "Unauthorized" }`.

Store throw → **Response** `503` `{ "error": "Held shares are unavailable" }`
and `account.held_shares.failed` `{ accountId }` with the error name and code.

Success → **Response** `200`
`{ "boxes": [ { "id", "ciphertext", "ownerAccountId", "updatedAt" } ] }`,
oldest first (creation time, then id). `id` is 32 lowercase hex, `ciphertext`
the stored bytes as base64url without padding, `ownerAccountId` the owner
label (lowercase UUID) or `null` when the box has none, `updatedAt` ISO 8601
(the last write of the ciphertext; labelling does not change it). No boxes →
`{ "boxes": [] }`.

### `PUT /me/held-shares/:id`

Bearer session. Creates or replaces one of the caller's boxes. `:id` is the
box id the app chose (16 random bytes as 32 lowercase hex). Body
`{ "ciphertext": "<base64url without padding>", "ownerAccountId"?: "<account id>" }`;
unknown keys are refused. `ownerAccountId` is optional: without it the request
works as before (a new box has no label, a replace keeps the stored label);
with it the box's owner label is set to that account, also over a different
stored label. Always mounted.

Missing/invalid bearer → **Response** `401` `{ "error": "Unauthorized" }`.

`:id` does not match `^[0-9a-f]{32}$` → **Response** `400`
`{ "error": "Expected a box id of 32 lowercase hex characters" }`.

Bad JSON, another shape, text that is not canonical base64url without
padding, decoded bytes outside 29–1024, or a first byte other than `0x01` →
**Response** `400` `{ "error": "Expected a JSON body with a held share ciphertext" }`.

`ownerAccountId` is present but not a UUID string (also `null`, a number, or
an array) → **Response** `400`
`{ "error": "Expected an owner account id" }`; it is the caller's own id →
**Response** `400` `{ "error": "The owner must be another account" }`.

The id belongs to another account → **Response** `409`
`{ "error": "Box id in use" }`; nothing changes.

`ownerAccountId` names no existing account → **Response** `404`
`{ "error": "No account with that id" }`; nothing changes.

A new id while the account already has 50 boxes → **Response** `409`
`{ "error": "Too many held shares" }`. Replacing one of the 50 is allowed.

Store throw → **Response** `503` `{ "error": "Held shares are unavailable" }`
and `account.held_shares.failed` `{ accountId }`.

Success → **Response** `201` (new box) or `200` (replaced)
`{ "id", "updatedAt" }`. A replace keeps the creation time, so the list order
stays. Logs `account.held_share.stored` `{ accountId, replaced }`; never the
box id or the ciphertext.

**Storage.** `held_share_box` (`docs/schema/held_share_box.sql`): primary key
`id`, `account_id` (foreign key to `account` with `ON DELETE CASCADE`,
indexed), `ciphertext`, `created_at`, `updated_at`, and nullable
`owner_account_id` (foreign key to `account` with `ON DELETE SET NULL`).
`ciphertext` is a secret column: `db_change` keeps only its SHA-256 and
`GET /debug/db` only its length; `owner_account_id` stays plaintext there
like any other column. Written in one locked step per account, which also
locks the owner's account row so it cannot be deleted before the write
commits. A recovery commit keeps the account id and so the boxes; an account
merge deletes the merged-away account's boxes and sets the owner label to
NULL on every box labelled with the merged-away account; deleting the owner
account keeps the box and sets its label to NULL. Migrated with the auth
schema when `DATABASE_URL` is set and covered by `db_change`; in memory
otherwise.

### `PUT /me/held-shares/:id/owner`

Bearer session. Labels one of the caller's stored boxes with the owner account
id the holder's app read from inside it, so an app can label its existing
boxes in the background, one request per box. Body
`{ "ownerAccountId": "<account id>" }`; unknown keys are refused. It writes
only the label: never the ciphertext, the creation time or `updatedAt`.
Always mounted.

Missing/invalid bearer → **Response** `401` `{ "error": "Unauthorized" }`.

`:id` does not match `^[0-9a-f]{32}$` → **Response** `400`
`{ "error": "Expected a box id of 32 lowercase hex characters" }`.

Bad JSON, another shape, or an `ownerAccountId` that is not a UUID →
**Response** `400` `{ "error": "Expected an owner account id" }`. The caller's
own id → **Response** `400` `{ "error": "The owner must be another account" }`.

No box with that id under the caller's account (also another account's box,
which stays unchanged, and a box a concurrent `DELETE` removed before the label
was written) → **Response** `404` `{ "error": "Not found" }`.

`ownerAccountId` names no existing account → **Response** `404`
`{ "error": "No account with that id" }`.

The box already names a different owner → **Response** `409`
`{ "error": "Box has another owner" }`; nothing changes. Storing the box
again with `PUT /me/held-shares/:id` and an `ownerAccountId` sets it anew.

Store throw → **Response** `503` `{ "error": "Held shares are unavailable" }`
and `account.held_shares.failed` `{ accountId }`.

Success (label stored, or the same owner already stored) → **Response** `200`
`{ "id", "ownerAccountId" }` (lowercase UUID). Logs
`account.held_share.labeled` `{ accountId, changed }`; never the box id or the
owner account id.

### `DELETE /me/held-shares/:id`

Bearer session. Deletes one of the caller's boxes. Always mounted.

Missing/invalid bearer → **Response** `401` `{ "error": "Unauthorized" }`.

`:id` does not match `^[0-9a-f]{32}$` → **Response** `400`
`{ "error": "Expected a box id of 32 lowercase hex characters" }`.

Store throw → **Response** `503` `{ "error": "Held shares are unavailable" }`
and `account.held_shares.failed` `{ accountId }`.

Success → **Response** `204` with no body, also for an unknown id and for
another account's id, which stays unchanged. Logs
`account.held_share.deleted` `{ accountId }`; never the box id.

### `POST /lnurlpay/:pubkey`

Forward wallet name registration to the self-hosted LNURL server.
Mounted only when `LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolve. No api
session; the wallet sends signature data in the body or
`x-breez-signature` / `x-breez-timestamp` headers. Rate limit
30/min/client. Body cap 1 MB (1 048 576 bytes); a
larger body gets 413 `{ "error": "Request body is too large" }` and the
upstream is not contacted.

**Client address of every per-address limit** (the LNURL forwards, the
shop payment routes, the wallet pay request, social recovery, and the operator
login): the address in `cf-connecting-ip` counts only when the transport
peer of the request is a trusted proxy (`TRUSTED_PROXY_CIDRS`; unset or blank →
loopback and the private ranges, `none` → no peer). From any other peer the
header is ignored and the peer's own address counts, as it does when a trusted
proxy sends no valid address. An IPv6 address counts as its /64 network.
Requests whose peer is unknown share one count.

**Gate** (fail → 404 `{ "error": "Not found" }`, upstream not contacted):
`normalizeSparkPubkey(:pubkey)` not null; body is a JSON object with
string `username`; `body.username` must consist only of printable ASCII
characters; the body has no other key that equals `username` after NFKC
normalisation and lower-casing (for example `Username`);
`normalizeUsername(username)` not null; the
account for that name exists with `sparkPubkey === pubkey`; no other
account is verified on that key.

Upstream `POST /lnurlpay/<pubkey>` with the parsed JSON re-serialised as
the body (15 s), so the LNURL server receives exactly one `username`
member — the one the gate checked. Path segments forwarded to the LNURL
server are only `A-Z a-z 0-9 . _ ~ -` and never `.` or `..`; a refused
segment is 404 without contacting upstream. On upstream 2xx,
`markSparkPubkeyVerified` runs before the response
(`account.wallet.verified` when it stores the timestamp). When that write
does not store a timestamp, the account is re-read: if it still holds
this key with `sparkPubkeyVerifiedAt` a number (a repeat of an already
verified registration), the upstream response is passed through;
otherwise **Response** `409`
`{ "error": "Wallet registration could not be confirmed" }` and
`account.wallet.unconfirmed` `{ accountId }`. Upstream 2xx passed through
with its status, body and only the `content-type` / `cache-control`
headers (a 204 stays a 204). Upstream 4xx passes body and status through
without verifying. Unreachable, store throw, or any other upstream status
outside 2xx and 4xx (for example 5xx) → **Response** `503`
`{ "error": "Lightning address service is unavailable" }`. Over limit → 429. Body too large → 413.

On `/lnurlpay/*`, the allow-list CORS (same origins) additionally allows
the request headers `X-Breez-Signature` and `X-Breez-Timestamp`.

### `POST /lnurlpay/:pubkey/transfer`

Forward the Lightning address transfer of a social recovery
([docs/social-recovery.md](docs/social-recovery.md)) to the self-hosted
LNURL server, and commit the recovery when the server moves the name.
Mounted only when `LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolve. No api
session: the Breez SDK (`claimLightningAddressTransfer`) sends both wallets'
signatures in the body. `:pubkey` is the **new** wallet key. Rate limit
30/min/client. Body cap 1 MB (1 048 576 bytes); a larger body gets 413
`{ "error": "Request body is too large" }` and the upstream is not contacted.

Body (Breez SDK 0.26.0):

```json
{
  "username": "alice",
  "description": "Pay to alice@21.gifts",
  "from_pubkey": "0281363910b0dc0015a4a25e758da30f0e28388ea5252c0e3713936f2d4ef7d3d5",
  "from_signature": "<lowercase hex DER>",
  "to_signature": "<lowercase hex DER>",
  "timestamp": 1761700000
}
```

**Gate** (fail → 404 `{ "error": "Not found" }`, upstream not contacted):
`normalizeSparkPubkey(:pubkey)` not null; the body is one JSON object with
no other key that equals one of those six names after NFKC normalisation and
lower-casing; `username` consists only of printable ASCII characters and
normalises (`normalizeUsername`); `description` is a string of at most 255
code points; `from_pubkey` normalises; both signatures are strings;
`timestamp` is a safe non-negative integer within 600 s of the api clock
(Unix seconds); and both signatures verify as the LNURL server checks them:
lowercase hex DER, low S, over one SHA-256 of the UTF-8 message, for the
host of `PUBLIC_BASE_URL` (lower-cased) as `<domain>`. `from_pubkey` signs
`breez-lnurl:v2\ntransfer-from\n<domain>\n<username>\n<from_pubkey>\n<:pubkey>\n<timestamp>`
and `:pubkey` signs
`breez-lnurl:v2\ntransfer-to\n<domain>\n<username>\n<from_pubkey>\n<:pubkey>\n<lowercase SHA-256 hex of description>\n<timestamp>`.
So malformed or unsigned bodies never use up a pending recovery.

**Admission** (fail → 404, upstream not contacted). One locked step under
the account row marks the account's pending recovery forwarded
(`forwardedAt`, the time after the body and the checks). It needs a pending
recovery whose new key is `:pubkey`, that is not forwarded yet and not
expired (`CHALLENGE_TTL_MS` after the finish), and whose old key is
`from_pubkey`, still the account's verified `sparkPubkey`, on an account
that is not session-refused and whose normalised username is `username`.
Logs `account.recovery.forwarded` `{ accountId }`.

Upstream `POST /lnurlpay/<:pubkey>/transfer` with the parsed JSON
re-serialised as the body (15 s). On upstream 2xx the recovery commits in one
transaction under the account row, only while the account still holds the old
key verified and the forwarded pending recovery: the old key and its
`spark_address` go to `previous_wallet`; every passkey
credential, session, and push subscription of the account is deleted and the
new passkey inserted; `spark_pubkey` becomes the new key with its
`spark_address` and `wallet_required` true, keeping
`spark_pubkey_verified_at` and setting `spark_pubkey_current_since` to the
commit time; open `recovery` challenges are consumed and the
pending row is deleted. Username, `session_refused`, the Nostr key, and
recovery shares stay. Logs `account.recovery.committed`
`{ accountId, via: "claim" }`. When the commit does not land, because the
forwarded pending recovery is already gone, or because the account no longer
holds the old key verified (then the commit deletes the pending recovery) →
**Response** `409` `{ "error": "Wallet registration could not be confirmed" }`
and `account.recovery.unconfirmed` `{ accountId }`; this request changes no
account, and no pending recovery remains to settle.

Upstream 2xx (after the commit) and every upstream 4xx (for example 409
`"signature has already been used"`) pass through with their status, body
and only the `content-type` / `cache-control` headers. Unreachable (including
the 15 s abort) or any other upstream status → **Response** `503`
`{ "error": "Lightning address service is unavailable" }`
(`lnurl_server.unreachable` `{ route: "transfer" }`). A store throw →
the same 503 (`lnurl_server.failed` `{ route: "transfer" }`). After an
upstream 4xx, 5xx or abort, and after a throw in the commit, the pending
recovery stays forwarded and the account unchanged; a throw at admission
leaves it unforwarded and contacts no upstream. Over limit → 429. Body too
large → 413.

**Storage.** `pending_recovery` (`docs/schema/pending_recovery.sql`): at most
one row per account (`account_id` primary key; `new_spark_pubkey` and
`credential_id` unique) with the old and new wallet keys, the new passkey's
credential id, public key and sign count, `created_at`, and `forwarded_at`.
It holds no secret. The commit also writes `previous_wallet`,
`passkey_credential`, `auth_session`, `push_subscription`, `account`, and
`passkey_challenge` in the same transaction. Migrated with the auth schema
when `DATABASE_URL` is set and covered by `db_change`; in memory otherwise.

### `POST /lnurlpay/:pubkey/recover`

Forward signed recover. Mounted only when `LNURL_SERVER_URL` and
`PUBLIC_BASE_URL` resolve. Rate limit 30/min/client. Body cap 1 MB
(1 048 576 bytes); a larger body gets 413
`{ "error": "Request body is too large" }` and the upstream is not contacted.

**Gate:** pubkey normalises; `auth.isSparkPubkeyClaimed(pubkey)`, or, for a
key no account claims, the key is the new key of a pending social recovery
that is forwarded or not expired. Fail → 404. Upstream
`POST /lnurlpay/<pubkey>/recover` (15 s). Status mapping:
upstream 2xx passed through with its status, body and only the
`content-type` / `cache-control` headers (a 204 stays a 204); upstream
404 → 404; unreachable, store throw, or any other upstream status (other
4xx and 5xx) → 503 as above.

**Settling** (rule 5 of [docs/social-recovery.md](docs/social-recovery.md)).
After the upstream answer and before the response, the api reads what the
lookup proves: 200 with a JSON object whose `username` normalises means the
key holds that name; 404 with the JSON string `"user not found"` means the
server verified the signature and the key holds no name; anything else
proves nothing. The lookup settles a forwarded pending recovery whose new
key is the path key, or, for the verified key of an account, that account's
forwarded pending recovery from that key, but only when it was sent more
than 30 s (twice the 15 s upstream timeout) after the recovery's
`forwardedAt`. Then the new key holding the account's username commits the
recovery (as `POST /lnurlpay/:pubkey/transfer` does on upstream 2xx), the old
key's verified `"user not found"` commits it too, and the old key holding the
username drops it; logs `account.recovery.committed` or
`account.recovery.dropped` `{ accountId, via: "lookup" }`. Every other case
keeps it. Settling never changes the answer to the wallet. A settling failure
logs `account.recovery.settle_failed` and is swallowed.

### `GET /lnurlpay/:pubkey/metadata`

Forward signed metadata for received payments. Mounted only when
`LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolve. Rate limit
120/min/client. Raw query string forwarded unchanged. A `HEAD` request is
answered 404 and the LNURL server is not contacted.

**Gate:** pubkey normalises; `getAccountByVerifiedSparkPubkey(pubkey)`
exists. Fail → 404. Upstream `GET /lnurlpay/<pubkey>/metadata` + query
(15 s). Status mapping as recover.

### `GET /lnurlp/:username/invoice`

Forward LNURL-pay invoice for a wallet-backed username. Mounted only when
`LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolve. Rate limit 20/min/client.
CORS `*`
(`Access-Control-Allow-Origin: *`, methods `GET` / `OPTIONS`). Raw query
string forwarded unchanged. A `HEAD` request is answered 404 and the LNURL
server is not contacted.

**Gate:** `normalizeUsername(:username)` not null; account exists and
`sparkPubkeyVerifiedAt` is a number. Fail → 404. Upstream
`GET /lnurlp/<username>/invoice` + query (15 s). Status mapping as
recover. Upstream may return HTTP 200 with
`{ "status": "ERROR", "reason": … }`. Unreachable → 503 as above.

The account's pending point-of-sale charge is read before the upstream
call. After an upstream 2xx whose JSON `pr` decodes to exactly
`amountSats * 1000` of that charge, the payment hash is recorded against that charge for
[paid detection](#point-of-sale-paid-detection), under the payment hash
claim (see Creation). When another charge's invoice row or another shop
payment already holds that hash (`recordInvoice` returns
`other_payment`), the BOLT11 is not handed out: the route logs
`shop.alert.duplicate_invoice` (`chargeId`, `holderChargeId`, and
`paymentId` only when a shop payment holds it) and answers **503**
`{ "error": "Lightning address service is unavailable" }`. Otherwise the
response is unchanged; a store failure logs `pos.invoice.record_failed`
and the invoice is still handed out.

### `GET /verify/:paymentHash`

LUD-21 payment verification forward. Mounted only when
`LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolve. Forwarded for a payment
hash whose path segment is only
`A-Z a-z 0-9 . _ ~ -` and is neither `.` nor `..` (for example
`a%2Fb` decoded to `a/b` is refused). A refused segment → 404
`{ "error": "Not found" }` without contacting upstream and without an
`lnurl_server.unreachable` log. No query string. Rate limit
120/min/client. CORS `*`. A `HEAD` request is answered 404 and the LNURL
server is not contacted. Upstream `GET /verify/<paymentHash>` (15 s) with
the segment joined as-is (no percent-encoding). Status mapping as recover
for reachable outcomes; network / timeout / redirect / body-read failure →
503 as above.

### Shop payment in USDT and USDC

Implements [docs/shop-stablecoin-payment.md](docs/shop-stablecoin-payment.md).
A payer settles a shop payment in USDT or USDC. Orchestra takes the coin
and pays one BOLT11 for the shop's sats, minted on the shop's verified
in-app wallet by the mint `POST /pay/:username/invoice` uses
(`requestGiftInvoice`). The shop receives an ordinary bitcoin payment and
never holds USDT or USDC.

The routes `POST /pay/:username/payment` (answers 404 otherwise),
`GET /lnurlp/cb/:username`, `GET /lnurlp/tx/:username`,
`GET /lnurlp/wait/:payment`, `GET /lnurlp/status/:payment`,
`GET /lnurlp/events/:username`, and `POST /debug/shop-proofs/:id/retry` are
mounted, and the shop payment cases of `GET /.well-known/lnurlp/:username`
and `/pos` apply, only when `LNURL_SERVER_URL` and `PUBLIC_BASE_URL`
resolve. Stablecoin rows are offered only when `resolveShopPaymentConfig`
also resolves all four of `ORCHESTRA_BASE_URL` (absolute `https` origin
without path, query, or user info), `ORCHESTRA_API_KEY` (a server key
`fn_…`; a client key `fnp_…` is refused), `SHOP_EVM_RPC` (a non-empty JSON
object from decimal chain id to an absolute `https` URL), and
`SHOP_REFUND_ADDRESS` (`0x` and 40 hexadecimal characters). `SHOP_EVM_WS` is
optional (such an object with `wss` URLs); without an entry a chain's events
come from its `SHOP_EVM_RPC` URL with `wss`. An invalid
value turns the stablecoin rows off and the process still boots. Without
them a till charge still opens a shop payment, which offers Lightning only
(and Spark in v2), and `POST /pay/:username/payment` answers 503
`stablecoin_unavailable`.
Rows live in `shop_payment`, `shop_quote`, `shop_offer`, `shop_proof`,
`shop_proof_lookup`, `shop_spark_proof`, and `shop_second_receipt`
(`docs/schema/shop_payment.sql`), and the claim on a Spark transfer in
`spark_transfer_claim` and `spark_transfer_refusal`
(`docs/schema/spark_transfer_claim.sql`), when `DATABASE_URL` is set, and in
memory otherwise.

**Methods.** `Ethereum` (1), `Arbitrum` (42161), `Optimism` (10),
`Polygon` (137), `Base` (8453), and `BinanceSmartChain` (56), each with
USDT and USDC at the contracts and decimals of the contract's method
table. Pairs are requested in this order: USDT on `Ethereum`,
`Arbitrum`, and `Polygon`, then the remaining pairs in table order, USDT
before USDC. A pair is a candidate only when Orchestra's route list
(`GET /v2/orchestration/routes`, timeout of at most 1 s, reused only until its
`validForMs` has passed since the request started; at most 25 fetches per
minute per process, `ORCHESTRA_ROUTES_PER_MINUTE`) names it with `exactOutTo` admitting `lightning:BTC`, its
contract and decimals equal the table (otherwise `shop.route.mismatch`),
and `SHOP_EVM_RPC` has an endpoint for the chain. Request matching of
method and asset ignores case; responses write the table names.

**Creation.** A till charge (after `POST /pos`, or the first pay-link
fetch) or `POST /pay/:username/payment` runs one procedure. The account's
in-process creation lock covers only the short local re-check,
availability checks, and insert sections; no code holds that lock while it
waits for an Orchestra call (route list, quote, or gas price). Route list,
quotes, and other external
work run outside the lock. A second caller waits only for those short
local sections and then re-reads:

1. In one transaction, end a lapsed `open` payment of the account with
   `end_reason` `window`. For a charge, stop with its existing shop
   payment, or when the charge is no longer pending or has expired. For a
   payer, stop with 409 `payment_open` when a charge is pending. The
   transaction first takes the account row lock (`SELECT … FOR UPDATE`),
   then the charge row lock for a charge, or for a payer the account's
   overdue pending charges, which it expires, and only then ends the lapsed
   payment, the order the settlement step and the charge watch take.
2. Stop for the usernames `invoice`, `cb`, and any that ends in `.`. A
   payer also stops when stablecoin rows are off or while the account's 60 s
   no-pair wait runs; a charge goes on in both cases. Stop unless the
   api-wide counter (60 creations per minute) and then the account counter
   (10 per minute) allow it. The counters are per process.
3. Mint one BOLT11 for the sats with one 4 s deadline for both LNURL calls.
   The `metadata` string of the wallet's pay request and the wallet's public
   key are kept with it. A description hash that is not SHA-256 of that
   string logs `shop.alert.description_hash` and stops nothing.
   A failed mint or a BOLT11 of another amount stops the procedure as a
   failed mint. A payment hash that another charge's or a payer's shop
   payment already holds stops it the same way and logs
   `shop.alert.duplicate_invoice`; when the charge's own shop payment holds
   it, that payment is used and the procedure ends. Its expiry is the
   request time plus the `expiry` tag, or plus 3600 s without one
   (`bolt11ExpiresAtMs`). For a charge, the hash is then recorded against
   the charge with `recordInvoice`, which runs as its own claim transaction
   and returns `recorded`, `this_charge`, `other_payment`, or `not_open`:
   `other_payment` stops as a failed mint with the alert, `not_open` stops
   quietly, and the other two go on. When `recordInvoice` fails with an
   error, `pos.invoice.record_failed` is logged and nothing is written, so
   a fetch answers today's pinned Lightning request. A payer creation never
   records against a charge; it reads `findChargeForPayment({ paymentHash })`
   instead: a hit stops as a failed mint with the alert, and an error writes
   nothing and answers order 9.
4. In one transaction that first takes the payment hash claim
   (`SELECT pg_advisory_xact_lock($1, $2)`: a fixed namespace and the first
   32 bits of the hash as a signed integer; an in-process map shared with
   the charge store on a memory boot), then the account row lock
   (`SELECT … FOR UPDATE`), and for a charge then the charge row lock.
   Holding them, it writes nothing when its request arrived 16 s ago or
   longer (`SHOP_CREATION_INSERT_LIMIT_MS`; the arrival of
   `POST /pay/:username/payment`, of the `POST /pos` that started the
   charge's creation, or of the pay-link fetch that started it). The payer
   route answers order 9 for that outcome. A payer also writes nothing when
   the client has disconnected (the request's abort signal is set), and
   that route answers order 9. A charge creation that hits the cutoff
   writes nothing. A `pos_charge_invoice` row of another charge for the hash stops it
   before anything is ended or inserted, as a failed mint with
   `shop.alert.duplicate_invoice`. A charge that is no longer
   pending or has expired gets nothing; a payer with a pending charge gets
   409 `payment_open`. When the account's `open` payment is this charge's
   own payment, it is used and nothing is inserted. Before anything is
   ended, the payment that holds the BOLT11's payment hash is read: this
   charge's own payment is used; any other holder rolls the whole
   transaction back, logs `shop.alert.duplicate_invoice`, deletes the
   charge invoice row only when step 4 of this attempt inserted it, and
   ends as a failed mint, so nothing else is written and an `open` payment
   stays `open`. Otherwise an `open` payment of the account ends (`window`
   when its window passed, else `superseded` for a charge or `replaced` for
   a payer), then the payment is inserted with its first quote and the secret that
   signs its v2 scan quotes. The first quote is Lightning-only: its
   `transferAmounts` has only the Lightning entry and its expiry is
   `window_ends_at`; it inserts no offers. The window ends at the charge's
   `expiresAt`, or five minutes after creation for a payer. A lost insert on the payment hash that
   the charge's own payment holds uses that payment; a holder that appeared
   after the check rolls back as above, including the end of the `open`
   payment.

While a charge is pending, `POST /pay/:username/payment` answers order 4
after the account lookup, at the recheck, or inside the insert
transaction, there only after the 16 s or client-abort exit (order 9).
Order 7 applies during the no-pair wait only when no charge is pending.

The mint's 4 s is the only external-call budget before the insert. The
insert's account lock, store, and transaction waits come on top. Step 5's
16 s cutoff is the hard limit on an insert. The offers fill runs after the
insert.

Every external call runs outside a database transaction. The quote expiry
(`quote.expiration`) is the earliest of `window_ends_at` and every offer's
`expiresAt` minus 30 s; a Lightning-only quote ends at `window_ends_at`.

**Offers of a quote.** The offers fill and a replacement request the v1
offers. They read `eth_gasPrice` per chain and request one Orchestra
exact-out quote per candidate pair in parallel, for as many pairs as the
quote budget (240 per minute) allows. A retry runs only while the step's
deadline has time left. Each quote pays the BOLT11, is tagged with the
payment id, and sends `SHOP_REFUND_ADDRESS`. Without a stored spot quote
whose USD rate has an `asOf` younger than 10 minutes (no request waits for
a spot fetch), no gas price or quote is requested and each of those pairs
logs `shop.offer.rejected` with `check` `price`. A quote is kept when it
passes the offer checks: `targetAmountOut` equals
the sats; `amountIn` is a positive integer within `requiredAmountIn` and
`maxAcceptedAmountIn` when present; the transaction's chain id and token
contract equal the table; its value is zero; its data is exactly the
ERC-20 `transfer(depositAddress, amountIn)`; the deposit address is not
used by another offer of the batch; `expiresAt` minus 30 s is at least
45 s ahead; the BOLT11 expires at least 600 s after `expiresAt`; and
the stored BTC spot quote has a USD rate with an `asOf` younger than 10
minutes, and `amountIn` in USD is at most 5 % above the sats' value at
it: the rate is parsed with `parseUsdPerBtc` (USD per BTC times 10^8),
and the check runs in BigInt with no rounding,
`amountIn × 10^16 × 100 ≤ sats × rate × 10^decimals × 105`. Without a
fresh rate the check fails. A quote whose chain's gas price
could not be read is not kept either. A failed check logs
`shop.offer.rejected` with the check name. A quote that failed logs it
too: `check` `body` for an HTTP 200 whose body does not parse, `http`
for a request sent without an HTTP 200 answer (another 2xx included),
and `budget` when no request could be sent. An offer whose deposit address
another stored offer holds is dropped
(`shop.alert.shared_deposit_address`), and the quote holds only the
inserted offers.

**Offers fill.** After a payment opened Lightning-only, for a charge or a
payer, the api runs an offers fill in the background, unless stablecoin
rows are off for the username, the account's no-pair wait runs, or less
than 45 s remain in the window. The route
list has a 1 s external-call budget. Gas prices and Orchestra quotes have
a 3 s external-call deadline that starts when the offers-fill quote step
starts and also covers its stored-spot read. Candidate pairs and offer
checks are local. Those calls run outside the account's in-process
creation lock. The lock covers only the short re-read and commit, which
can wait longer than the external-call budgets. No request handler awaits
the fill. A concurrent pay-link fetch does not start a second fill and
does not wait for this one. A throw logs `shop.creation.failed` once
with `accountId` and `paymentId`. One transaction under the account row
lock inserts a quote with the passing offers only when the payment is still
`open`, at least 45 s remain before `window_ends_at`, and the payment's
newest quote is still the Lightning-only first quote. A Lightning-only row
written by a fetch after the run read its starting quote is not newer. The
fill inserts no quote when the route list fails, there is no candidate pair,
there is no fresh spot, there is no quote budget, or no offer passes. No
candidate pair, no fresh spot, no quote budget, and no passing offer start the
60 s no-pair wait. A failed route list does not start the wait. The fill does
not increment `replacements`.

**States.** `shop_payment.status` is `open`, `accepted`, `paid`, or
`ended`; every change is one conditional update. `open` → `ended` when the
window ends, `POST /pos` supersedes it, a new payer amount replaces it, the
charge is cancelled, or the charge is paid by another invoice
(`charge_paid`). `open` or `ended` (not closed) → `accepted` when one of
its proofs is accepted. `open`, `ended`, or `accepted` (not closed) →
`paid` when its BOLT11 settles or a Spark transfer to the shop's wallet is
accepted as its v2 proof (`paid_by` `lightning` or `spark`). `accepted` → `ended` when the accepted
proof is refunded, fails, or is refused without another proof taking its
place (`orchestra_refunded`, `orchestra_failed`, `proof_refused`), or when
the final settlement read finds the BOLT11 unpaid (`expired_unpaid`). The
final settlement read, 10 minutes after the BOLT11 expiry, sets
`closed_at` on a payment that is not paid; a paid or closed payment never
changes again. The BOLT11 of a payment paid by Spark is read until the same
final read, and one that settles is recorded once in `shop_second_receipt`
with `shop.alert.second_payment`. The charge watch reads the Spark invoice of
such a payment's charge on too, until 10 minutes after the charge expires and
while the BOLT11 is read, and records one that is paid in the same way. A
settlement read before the final one that finds the BOLT11 unpaid, and any failed read, writes nothing: the watcher keeps the
time of the next read in process
memory, and `next_settle_at` holds only the first read until the payment is
paid or closed (a restart reads every open payment once, then follows the
cadence again).

**Settlement notice.** `POST /webhooks/lnurl` carries the payment hash.
The api settles the shop payment that holds it, and its till charge, before
it answers. The settlement reads of the watcher are the safety net; one
that pays a payment without a notice within 30 s logs
`shop.defect.notice_missed`.

**Error body.** Every v1 error on the callback, the proof, and the wait
route, and every v1 error on the pay link, is:

```json
{
  "statusCode": 400,
  "message": "<text>",
  "error": "<text>",
  "status": "ERROR",
  "reason": "<text>"
}
```

`POST /pay/:username/payment` uses `{ "error", "code" }` instead.

### OpenCryptoPay v2

The api serves the OpenCryptoPay v2 draft next to v1. The pinned text, the
rules this api adds, the races, and the readings of open points are in
[docs/shop-stablecoin-payment.md](docs/shop-stablecoin-payment.md#opencryptopay-v2).
A request selects v2 with exactly one `version=2`; the proof takes the
version from its quote, and the status route is always v2. All four routes
have CORS `*`, methods `GET, OPTIONS`, and `Cache-Control: no-store`, and
share the client limits of their v1 forms.

**Scan** `GET /.well-known/lnurlp/:username?version=2[&timeout=0..10]`.
Answered from the database alone, without any outside call.
**Response** `200` with the pay request; `methods` lists Lightning, Spark,
and the six EVM methods, shortened here:

```json
{
  "version": 2,
  "id": "<username>",
  "tag": "payRequest",
  "callback": "<PUBLIC_BASE_URL>/lnurlp/cb/<username>",
  "minSendable": 1000000,
  "maxSendable": 1000000,
  "metadata": "<the string the BOLT11 commits to>",
  "displayName": "<shop name>",
  "standard": "OpenCryptoPay",
  "possibleStandards": ["OpenCryptoPay"],
  "recipient": { "name": "<shop name>" },
  "quote": {
    "id": "<payment id>.<scan id>.<code>",
    "expiration": "<window end>",
    "payment": "<shop payment id>"
  },
  "requestedAmount": { "asset": "BTC", "amount": "0.00001" },
  "methods": [
    {
      "method": "Lightning",
      "available": true,
      "proofKinds": [],
      "assets": [{ "asset": "BTC", "amount": "0.00001" }]
    },
    {
      "method": "Spark",
      "available": true,
      "proofKinds": ["tx"],
      "assets": [{ "asset": "BTC", "amount": "0.00001" }]
    },
    {
      "method": "Polygon",
      "available": true,
      "proofKinds": ["tx", "hex", "userOp"],
      "assets": [{ "asset": "USDT" }, { "asset": "USDC" }]
    }
  ]
}
```

Every answer has its own `quote.id`, `<payment id>.<scan id>.<code>`, and each
gets its own transaction details; the code proves that this api issued it. Spark is available only when a read of the shop's current wallet returned
data (a transfer, a token transaction, or a balance) in the last 10 minutes. An EVM method is available when
stablecoins are configured and `SHOP_EVM_RPC` has an endpoint for its chain.
An unavailable method has `available` false and no assets.

`requestedAmount` names the price. For a till charge typed in fiat it is the
typed figure, for example
`{ "asset": "PHP", "amount": "12", "typedAmount": "12.00" }`: `amount` has no
trailing zeros, as the v2 text asks, and `typedAmount` is the stored string
unchanged, the figure to show to the payer
([docs/fiat-amounts.md](docs/fiat-amounts.md)). `minSendable`, `maxSendable`,
and every `amount` in `methods` are then absent, and the details of the chosen
method name the sats. Every other payment is priced in `BTC`, without
`typedAmount`.

**Transaction details**
`GET /lnurlp/cb/:username?version=2&quote=<scan quote>&method=&asset=`, or
the scan with `method` and `asset`, which adds `displayName` and
`metadata`. **Response** `200`: `version`, `quote` (the id of these
details), `method`, `asset`, `expiryDate`, `statusUrl`, `amount`,
`minFee`, `requestedAmount` as in the scan, and

- for Lightning `pr` with the BOLT11 and `proof` null;
- for Spark `uri` `spark:<address>?amount=<BTC>`, `proof`
  `{ "url", "accepts": ["tx"] }`, and `hint`;
- for an EVM method `uri` as in v1, from exactly one Orchestra quote
  requested for this pair, `proof` with `accepts` `["tx", "hex", "userOp"]`,
  and `hint`.

A repeat returns the same details until `expiryDate`, or new ones after
`PROOF_REJECTED`.

**Proof** `GET /lnurlp/tx/:username?quote=<details>&method=&asset=` with
exactly one of `tx`, `hex`, and `userOp`. **Response** `200`
`{ "version": 2, "txId": "<id>" }`. A Spark transfer ID is checked against
the transfers of the shop's wallet, and an accepted one pays the payment.
A transfer that paid a Spark invoice is `PROOF_REJECTED`, because that
invoice settles what it was issued for; the details name the plain address.
Before a final transfer is accepted, the Spark coordinator is asked which
transfer paid the api's own Spark invoices over the same sats to that wallet
(only when there are any), and the transfer is claimed in
`spark_transfer_claim`, which every crediting of a Spark transfer shares: a
transfer that paid another debt is `PROOF_REJECTED`, and one the coordinator
cannot place yet is `PROOF_PENDING`; the coordinator is then asked once more
2 s later. A transfer with a Spark invoice the api
did not issue is refused too and logs `shop.alert.spark_unassigned`
([One transfer, one debt](docs/shop-stablecoin-payment.md#one-transfer-one-debt)).
A second payment of a payment that is already paid is `PROOF_REJECTED`, and
sats that reached the shop are recorded in `shop_second_receipt`. After the
proof window (15 minutes after `expiryDate`) every proof is `QUOTE_EXPIRED`,
also one with a recorded result. A `hex` transaction whose signed bytes first
arrive at or after `expiryDate` is `QUOTE_EXPIRED` and is not sent, also when
its hash was reported as `tx` before. Only a v1 quote is answered by v1.

**Status** `GET /lnurlp/status/:payment?wait=0..25`. **Response** `200`
`{ "version": 2, "status": "Pending" | "Completed" | "Cancelled" | "Expired" }`.
With `wait` (a larger one counts as 25) it is held while the status is
`Pending` and woken by the commit of a change. Because an event can be lost,
each request of a `Pending` payment also has the sources read: the LNURL
server's `/verify` (without `wait` before the answer, at most 4 s; one read per
payment for all requests, then a pause of 2 s) and Orchestra's order in the
background (once per 10 s and payment, at most 2 reads in 10 s over all
payments, and none while an open page waits for one). See [v2 status](docs/shop-stablecoin-payment.md#v2-status).

**Errors** carry `version` 2, `code`, the five fields of the v1 error body,
`field` where one parameter is meant, and `retryAfter` (seconds) with a 503:

| `code`                    | Status  | When                                                                                            |
| ------------------------- | ------- | ----------------------------------------------------------------------------------------------- |
| `INVALID_REQUEST`         | **400** | A parameter is missing, repeated, or malformed.                                                 |
| `METHOD_UNAVAILABLE`      | **400** | The pair is not available, or its Orchestra quote, route, or gas price failed.                  |
| `PROOF_REJECTED`          | **400** | The proof does not pay these details, and that is final.                                        |
| `UNKNOWN_LINK`            | **404** | Unknown username or payment, no verified wallet, or `version=2` on a path without a route.      |
| `NO_PENDING_PAYMENT`      | **404** | Nothing is open; the body adds the link's fields.                                               |
| `QUOTE_EXPIRED`           | **404** | Unknown, foreign, or v1 quote; an expired one; a proof more than 15 minutes after `expiryDate`. |
| `PAYMENT_NOT_PENDING`     | **404** | The payment is accepted, paid, or ended, or less than 30 s remain.                              |
| `INTERNAL_ERROR`          | **500** | A store failed (logs `lnurl_server.failed`).                                                    |
| `PROOF_PENDING`           | **503** | The proof is not decided yet, also when a store failed at the proof.                            |
| `RATE_LIMITED`            | **503** | Over the client limit, or over the details limits of the client or of the payment.              |
| `TEMPORARILY_UNAVAILABLE` | **503** | Another payment of the amount is being confirmed.                                               |

### `GET /lnurlp/cb/:username`

Shop payment callback. No auth. Mounted only when `LNURL_SERVER_URL` and
`PUBLIC_BASE_URL` resolve. Registered after `GET /lnurlp/:username/invoice`,
so `GET /lnurlp/cb/invoice` stays the invoice forward of the username
`cb`. CORS `*`, methods `GET, OPTIONS`, `Cache-Control: no-store`. A `HEAD`
request is answered 404. Rate limit 120/min/client; over it →
**Response** `503` with the text `Too many requests` (not 429, because
Tether Wallet reads a 4xx here as final). All errors use the shop payment
error body. A store or service failure → **Response** `503` `Lightning
address service is unavailable` (logs `lnurl_server.failed` with `route`
`callback`).

Invalid username, the username `invoice`, unknown account, or no verified
wallet → **Response** `404` `Not found`.

**LNURL amount path** (no `method`): when the account has an open amount
and `amount` equals its sats times 1000 → **Response** `200`
`{ "pr": "<bolt11>", "routes": [] }` with the payment's BOLT11. Another or
no amount → **Response** `400` `Amount does not match this payment`; no open
amount → **Response** `404` `No pending payment found`. This path never
mints.

**Detail** (with `method`), checked in this order:

| Order | Condition                                                                                                                                    | Response                                 |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| 1     | `quote` or `asset` is missing, or `quote`, `method`, `asset`, or `amount` is repeated.                                                       | **400** `That payment is not offered`    |
| 2     | No open amount, `quote` is not a UUID or (in lowercase) neither the current nor the previous quote of the open amount, or its expiry passed. | **404** `Quote expired`                  |
| 3     | `method` `Lightning` and `asset` `BTC` (any case).                                                                                           | **200** `{ "pr": "<bolt11>" }`           |
| 4     | A stablecoin method and asset that the quote offers with `available` true.                                                                   | **200** with the stablecoin detail below |
| 5     | Anything else.                                                                                                                               | **400** `That payment is not offered`    |

Stablecoin detail:

```json
{
  "expiryDate": "<quote expiry>",
  "blockchain": "<method>",
  "uri": "ethereum:<token>@<chainId>/transfer?address=<deposit address>&uint256=<amountIn>",
  "hint": "Pay this URI. Then send the transaction hash as tx, or the signed raw transaction as hex, with quote and method, to <PUBLIC_BASE_URL>/lnurlp/tx/<username>"
}
```

The URI carries the lowercase contract, the decimal chain id (also 56 for
`BinanceSmartChain`), the lowercase deposit address, and `amountIn` in
decimal. The first detail of an offer sets `shop_offer.detail_issued_at`
and, when the payment has none yet, `shop_payment.next_history_at` 10 s
ahead, which starts the watcher's order reads. A repeat returns the same
detail while the quote is valid.

### `GET /lnurlp/tx/:username`

Shop payment proof. No auth. Mounted only when `LNURL_SERVER_URL` and
`PUBLIC_BASE_URL` resolve. CORS `*`, methods `GET, OPTIONS`,
`Cache-Control: no-store`. A `HEAD` request is answered 404. Rate limit
120/min/client. All errors use the shop payment error body. A store or
service failure → **Response** `503` `Payment is being confirmed` (logs
`lnurl_server.failed` with `route` `proof`), so the wallet repeats the
proof as after any 5xx.

Invalid username, the username `invoice`, unknown account, or no verified
wallet → **Response** `404` `UNKNOWN_LINK`, and a missing, empty, repeated,
unknown, or v2 `quote` is answered as [OpenCryptoPay v2](#opencryptopay-v2)
states. Those bodies hold every field of the v1 error body. The rest of
this section is the answer to a v1 quote.

Query: `quote`, `method`, an optional `asset`, and exactly one of `tx` or
`hex`; unknown keys are ignored. Checked in this order: a repeated
`method`, `asset`, `tx`, or `hex` → **Response** `400`
`Payment was not accepted`; `quote` that is not a quote of a
shop payment of this username (current or earlier, any status) →
**Response** `404` `Quote expired`; a missing or unknown `method`
(matched without case), neither or both of `tx` and `hex`, or a malformed
value → **Response** `400` `Payment was not accepted`. A request over the
rate limit gets **Response** `503` `Too many requests` for every case
above and for a proof that is not stored yet; a stored proof is answered
from its row as it stands. Without the stablecoin configuration or without
an RPC endpoint for the method's chain, a stored proof is answered as it
stands and a new one → **Response** `503` `Payment is being confirmed`,
with nothing stored or sent: the quote is this username's, only its
verification cannot run now, and the wallet retries. 404 `Quote expired`
stays bound to quote membership.

The whole request stays within 18 s; each RPC call times out after 3 s and
Orchestra gets at most 10 s. A step the budget no longer allows is left to
the watcher, and the stored row answers (**503** while unresolved).

- `tx`: 64 hexadecimal characters with or without `0x`, stored as `0x`
  plus the lowercase hash (`normalizeHex32`). The hash of a published
  transaction or of an ERC-4337 user operation.
- `hex`: optional `0x`, then an even number of 100 to 4096 hexadecimal
  characters: a signed EVM transaction the wallet did not publish.

**Repeat.** Before any chain read, a stored proof of this quote's offers
whose `tx_hash` or `user_op_hash` equals the `tx`, or whose `tx_hash`
equals the hash of `hex`, answers from that row (the `accepted` row first,
then the row of the request's `asset`, then the oldest). Within the budget
a row without a log index reads its receipt once, a `hex` row that was
never sent is sent, and an unresolved row with a log index whose last
submit is empty or at least 2 s old is submitted again (at most 5 times per
minute per proof).
A hash only proofs of other quotes hold is not a repeat.

**Verification of `tx`.** `eth_getTransactionReceipt`, else
`eth_getUserOperationReceipt` with the same hash; a failed RPC call counts
as not found. Neither found → a lookup row (at most 4 rows per quote, done
ones included, counted under the quote's row lock) and **Response** `503`
`Transfer not found yet`; the watcher keeps looking. A receipt that did not succeed (`status` not
`0x1`, or a user operation whose `success` is not `true`) → **Response**
`400` `Payment was not accepted`. The ERC-20 `Transfer` logs to an offer's
deposit address from that offer's contract (only offers of `asset` when it
is given) select the offer, a log with the offer's `amountIn` first. No
such log → **Response** `400` `Payment was not accepted`, or
`Transaction already used` when every such log belongs to a proof of
another quote. One proof is one log (`chain_id`, `tx_hash`, `log_index`);
its value is stored, and a different amount is still submitted.

**Verification of `hex`.** A legacy (EIP-155), EIP-2930, or EIP-1559
transaction whose chain id is the method's, whose `to` is an offer
contract of this quote and method (of `asset` when given), whose value is
zero, whose data equals that offer's transfer data byte for byte, and
whose fee reaches the offer's `minFee` (`hexFeeReaches`; for EIP-1559 the
current `eth_gasPrice` is read), while the payment is neither `accepted` nor
`paid`. A failed check → **Response** `400`
`Payment was not accepted`, nothing stored or sent. A gas price that cannot
be read → **Response** `503` `Payment is being confirmed`, nothing stored.
Otherwise the proof is stored with `raw_hex` and sent with
`eth_sendRawTransaction`. `already known` or `nonce too low` counts as
sent when `eth_getTransactionByHash` finds the hash; `insufficient funds`,
`invalid`, or `intrinsic gas` records the proof `refused` and answers 400;
any other error answers 503 and the watcher sends it again. Within the
budget the request then reads the receipt once. A `hex` proof is submitted
only once its receipt with status `0x1` is found and has filled the log
index, so that Orchestra can see the deposit (a `xchain_deposit_mismatch`
is then definitive for it too); without a receipt yet the request answers
**503** `Payment is being confirmed`, the receipts duty reads and sends the
transaction again, and the submits duty submits it after the fill. A
receipt with another status records the proof `refused`. A transaction
the node still does not know keeps the proof unresolved until its
`give_up_at`, after which it becomes `stuck` like any unresolved proof.

**Submit.** Every verified proof with a log index is submitted to Orchestra
(`POST /v1/orchestration/submit` with `{ quoteId, txHash }`), also when the
payment is `ended`, `paid`, or already `accepted`, and after the quote
expired. An order makes the proof follow its status; `400
xchain_deposit_mismatch` refuses it; `409 quote_expired` makes it `late`;
anything else leaves it unresolved for the watcher.

Responses by stored result:

| Stored result                | Response                                                                                             |
| ---------------------------- | ---------------------------------------------------------------------------------------------------- |
| `accepted`                   | **200** `{ "txId": "<tx_hash>" }`                                                                    |
| `superseded`                 | **400** `Another transfer is paying this payment`                                                    |
| `late`                       | **400** `Invoice expired`                                                                            |
| `refunded`                   | **400** `The transfer was refunded`                                                                  |
| `failed`                     | **400** `The transfer was not completed`                                                             |
| `refused`                    | **400** `Transaction already used` when `refusal` is `tx_used`, otherwise `Payment was not accepted` |
| unresolved, held, or `stuck` | **503** `Payment is being confirmed`                                                                 |

A proof becomes `accepted` when its Orchestra order is progressing
(`processing`, `confirming`, `awaiting_approval`, `swapping`, `bridging`,
`delivering`) and its transferred value lies within the offer's
`requiredAmountIn` (or `amountIn`) and `maxAcceptedAmountIn` (or
`amountIn`), while the payment is neither paid nor closed and no other
proof of it is `accepted` (otherwise `superseded`; a `superseded` proof
whose order resumed is accepted the same way once no proof is `accepted`),
or when its order `completed`. A proof whose amount is unknown or outside those bounds, whose
order is `refunding`, `unfulfilled`, or unknown, or whose payment is
already paid, is held and answers 503 until its order is final. Acceptance
moves the payment to `accepted`, so it stops being the open amount and the
next pay-link poll with `timeout` is the 404 for no pending payment.
`txId` is the transaction hash; Orchestra's order id is never sent.

A `completed` order makes its proof `accepted` (from unresolved,
`superseded`, `late`, `refused`, or `stuck`) and, in the same transaction,
makes the proof that was accepted first `superseded`. The other final
statuses map as follows: `refunded` → `refunded`, `failed` and
`fallback_delivered` → `failed` (`shop.alert.order_failed`), and `expired`
→ `refused` with `refusal` `expired_order`; each moves only from the
results the States table allows. A progressing order of a proof whose
payment is already closed makes the proof `late`
(`shop.alert.late_deposit`). When the proof that was `accepted` becomes
`refunded`, `failed`, or `refused` while the payment is neither paid nor
closed, the oldest `superseded` proof of the payment (earliest
`created_at`, then `id`) whose order is progressing and whose amount is
known and within the bounds becomes `accepted` in the same transaction and
the payment stays `accepted`; only when none qualifies does the payment end
(`orchestra_refunded`, `orchestra_failed`, or `proof_refused`).

**Locks.** Every transaction that changes a proof's result, the merge of
two rows of one deposit, the order-status duty's step for a replaced
order, and the orders duty's `next_history_at` decision first lock the
payment's `shop_payment` row, then every proof row of the payment with one
`SELECT … FOR UPDATE` ordered by id (`lockPaymentForProofs`); none of them
locks an account row. A submit answer whose order a row of another payment
holds (step 3 below) reads that row's payment without a lock first, then
locks both `shop_payment` rows in the order of their ids, then the proof
rows of both payments with one `SELECT … FOR UPDATE` ordered by id
(`lockPaymentsForProofs`), and reads the holder again under the locks; a
holder that moved to a payment not locked applies the answer once more in
a new transaction. The two statements that write several existing
`shop_payment` rows take them in the order of their ids too: the
watcher's lapsed-window end (`endLapsedWindows`, `SELECT … ORDER BY id
FOR UPDATE`, then one `UPDATE` of the locked ids) and
`POST /debug/accounts/merge`, which locks the merged account's payment
rows (`SELECT … ORDER BY id FOR UPDATE`) after both account rows and all
its charge rows and before it moves them. Every other transaction locks or
writes at most one existing `shop_payment` row. The settlement step locks the account,
`pos_charge`, and `shop_payment` rows (a payer's payment only its
`shop_payment` row) and no proof row, so no two of these wait for each
other in opposite order. Every transaction that locks or writes both
`pos_charge` and `shop_payment` rows takes the account row lock first, then
the `pos_charge` rows, then the `shop_payment` rows: the settlement step,
the charge watch, `POST /pos`, `DELETE /pos`, the creation's step 1
re-check and its step 8 insert (after the payment hash claim), and the
merge (both account rows, then all of the merged account's charge rows in
the order of their ids, then its payment rows, before it deletes or moves
any of them). The amount of a `hex` proof is the amount in its
verified transfer `data`; a `tx` or `detected` proof's is the value of its
`Transfer` log.

**One deposit, two rows.** Every path that stores a proof (the route, the
lookup duty, and the order duty) first reuses a stored row of the same
offer and transaction, which takes a missing log index, value,
user-operation hash, or order. An order goes only to a row that has none:
a second order of the same transaction and offer gets its own row, and
while an unlogged row of that offer and transaction still exists, the
order is stored on a later history read, once that row has its log index.
When a submit or a filled-in log index or order shows that two rows hold
one deposit, rows of the same offer merge in one transaction: the
`accepted` row is kept, else the row that holds an order, else the older
one; it takes the log index,
value, and order of the other row that it lacks, and the order's status
travels with `provider_order`. Two rows that hold different orders are
never merged: a row whose only matching transfer log another row of the
same offer and transaction holds with another order (a successor or
recovered order paid by the same transaction) keeps no log index, stays
its own proof, and is no longer read. When the other row belongs to another offer, the
row whose log index or order is being filled in (the later fill) is
recorded `refused` with `refusal` `tx_used` when the collision comes from
storing a proof (step 4); when it comes from a submit or a status read
that returned an order another row holds (step 3), the newer of the two
rows (later `created_at`, then the greater id) is, from any result the
States table allows for `refused`; an `accepted` one included, which lets
a `superseded` proof take its place or ends the payment with
`proof_refused`. A proof refused as `tx_used` keeps its order but is no
longer followed: its submits, receipt reads, and status reads stop, and a
status read already in flight when it is refused applies nothing. When
step 3 refuses the row that held the order (it is the newer one), the
order moves in the same transaction to the submitted proof, the older row
that survives: the refused row gives up `provider_order` and
`order_status`, the survivor records the order (its submits stop and the
status duty reads it) with the refused row's `order_found_at`, so the fast
reads and the 24 h status limit do not restart, and with a final status the
refused row stored rather than the submit's answer, and is evaluated. An
`accepted` refused row hands its place to a survivor of the same payment
only when that evaluation accepts it (a progressing order or `completed`,
as the States table states); otherwise, and always when the survivor
belongs to another payment (it is evaluated on its own payment), the
oldest qualifying `superseded` proof of the refused row's payment takes
the place, or that payment ends with `proof_refused`. While the order is
`refunding`, `unfulfilled`, or an unknown status the survivor is held, is
not `accepted`, and answers 503 until the States table accepts it (a later
`completed` moves it to `accepted` and an `ended` payment that is not
closed back to `accepted`) or its order is final. The newer row that holds
the order may belong to another payment: it is refused and hands the order
over the same way, under both payment rows' locks, and every change to
that payment (its proof's refusal, `shop.proof.refused`, and the loss of
its accepted proof) happens under its row lock. When the newer row that
holds the order was already ended by that order (`refunded`, `failed`,
`refused` with `expired_order`, or a stored final status), it cannot be
refused and keeps the order (Orchestra counted the deposit on its offer);
the submitted row is then recorded `refused` with `tx_used` instead, and
its submits stop. A newer row already `refused` for another reason
(`mismatch`, `hex_rejected`) whose order is not final keeps its result and
hands the order to the survivor as above.

**Replaced orders.** A status read that answers `unfulfilled` with a
`supersededByOperationId` of another order does not move the proof: it
keeps its order with the `unfulfilled` status (held, or still `accepted`),
its status reads stop without `shop.alert.order_stuck`, the successor's id
is stored as its `superseded_by_order`, and the payment's
`successor_wait_until` moves 24 h ahead (`SHOP_SUCCESSOR_WAIT_MS`) when it
is empty or earlier and its `next_history_at` is set to now when it is
empty. The orders duty then stores the successor order, which carries its
own `sourceTxHash`, as its own `detected` proof, so every row keeps its own
transaction and order; an order recovered from an order a proof holds is
stored the same way. A replaced proof that was never accepted answers a
repeat with 503.

**Log fields.** Each shop event is one `logEvent` line with `paymentId`,
and with `quoteId`, `offerId`, `proofId`, `providerRef` (Orchestra's quote
id), or `orderId` where it applies: the proof events carry the proof's
offer, quote, provider reference, and order (`shop.alert.proof_stuck`,
`shop.alert.order_stuck`, and `shop.proof.retried` included); the
Orchestra client's
`shop.orchestra.error`, `shop.orchestra.rate_limited`,
`shop.orchestra.budget_exhausted`, and `shop.alert.orchestra_request`
carry the ids of the payment or proof the call is for. The creation picks
the payment's id before its route-list read, so `shop.route.mismatch`,
`shop.mint.failed`, and `shop.alert.duplicate_invoice` carry it too.
`shop.alert.duplicate_invoice` of a creation carries that `paymentId`, and
`holderPaymentId` and `holderChargeId` when they are known (a payer's
`findChargeForPayment` hit and a `pos_charge_invoice` row of another charge
in step 8 carry only `holderChargeId`); from the invoice routes it carries
`chargeId` (the pending charge), `holderChargeId` when a charge holds the
hash, and `paymentId` (the holding payment) only when a shop payment holds
it. `shop.creation.failed` is logged once by a charge's creation that
throws, whether `POST /pos` or a pay-link fetch started or joined it, with
`accountId`, `chargeId`, and the error's `name`, `code`, and `errno`, and
once by a quote replacement that throws, with `accountId` and
`paymentId`; the fetch is answered from the state.

### `GET /lnurlp/events/:username`

The open connection over which the payment page hears of a shop payment. No
auth. Mounted only when `LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolve. The
query names exactly one of `charge=<till charge id>` and
`payment=<shop payment id>` (`normalizeUuid`).

**Response** `200` `text/event-stream; charset=utf-8`, `Cache-Control:
no-store`, `X-Accel-Buffering: no`. The first line is `retry: 1000`.

```text
event: payment
data: {"payment":"<id>","charge":"<id or null>","amountSats":21,"status":"Pending","paymentStatus":"accepted","comparing":false}
```

`status` and `paymentStatus` are those of `GET /lnurlp/wait/:payment`. The
state on hand comes when the connection opens, so a new connection brings what
was missed. While the payment is `Pending`, the connection compares it with its
sources at the same time (`ShopPaymentsV2.confirmSources`): the LNURL server,
Orchestra for every order, and the Spark network for every undecided transfer.
That state says `comparing: true`, and it follows with `comparing: false` only
once each of them has answered. A source that fails is asked again after 2, 4,
8, and then every 10 s, and an order read without a free place waits for its
turn; until then every event says `comparing: true`. All of it ends with the
connection. Every other state comes as
soon as its commit raises the signal of the payment, in any container. Once compared, nothing is read between two signals; a
comment line every 5 seconds keeps an idle connection open. A pending charge
whose payment has not opened yet sends nothing until it opens. `event: gone`
(`data: {}`) says that the api does not know the payment, or that the charge has
no payment and is not pending; an open connection hears it at the instant such
a charge runs out.

A `HEAD` request is answered 404. Errors have the shop payment error body:
`400` `Name one charge or one payment`, `404` `Not found` for a username without
a verified wallet, `429` `Too many requests` over 120 per minute and client or
while the client holds 50 open connections, and
`503` `Lightning address service is unavailable` while 1000 connections are open
(logs `shop.events.unavailable`) or when a store throws (logs
`lnurl_server.failed` with `route` `events`). A store that fails later ends the
connection and logs `shop.events.failed`.

### `GET /lnurlp/wait/:payment`

Shop payment status for the payment page. No auth. Mounted only when
`LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolve. CORS `*`,
`Cache-Control: no-store`. A `HEAD` request is answered 404. Rate limit
120/min/client; over it → **Response** `429` `Too many requests` with the
shop payment error body. A store failure → **Response** `503` `Lightning
address service is unavailable` with that body (logs `lnurl_server.failed`
with `route` `wait`).

`:payment` that is not a UUID (`normalizeUuid`; any letter case, looked up
in lowercase) or no shop payment → **Response** `404` `Not found` with the
shop payment error body.

**Response** `200`:

```json
{ "status": "Pending", "paymentStatus": "accepted", "invoiceExpiresAt": "2026-10-17T12:20:00.000Z" }
```

`paymentStatus` is the stored status. `status` is DFX's
`PaymentLinkPaymentStatus`: `Completed` when `paid`; for an `ended`
payment with `closed_at` set, `Cancelled` when `end_reason` is
`superseded`, `replaced`, or `cancelled` and `Expired` otherwise; else
`Pending`. `invoiceExpiresAt` is the BOLT11 expiry. Without `since`, or
when `status` is not `Pending`, the answer is immediate. With
`?since=<paymentStatus>`, the request waits while the stored status still
equals `since` and `status` is `Pending`, re-reading every
`WAIT_SATS_POLL_MS` (250 ms) for up to `WAIT_SATS_TIMEOUT_MS` (25 s), both
from `src/lib/message.ts`, then answers with the state on hand. This re-read
loop is a defect against the
[hard rule](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based).

### Point-of-sale paid detection

No HTTP route. A background worker (`startPosPaidWorker`, every 2 s like
the Spark invoice worker) runs when `LNURL_SERVER_URL` and
`PUBLIC_BASE_URL` resolve. It watches charges that are `pending`, or
`expired` less than ten minutes ago; it stops watching a charge once it is
paid or cancelled. This worker and the shop payment tick below find payments by
timer and are defects against the
[hard rule](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based).

- **Spark:** with free in-app payments on, the Spark invoice stored for a
  charge (`POST /pay/:username/invoice`) is queried through
  `query_spark_invoices` on the Spark coordinator. `FINALIZED` marks the
  charge paid, unless its transfer already paid another debt: then
  `spark.alert.transfer_claimed` is logged once and the charge stays open for
  its BOLT11.
- **Lightning:** every BOLT11 the api hands out for the shop at exactly the
  charge amount while the charge is pending (the forwarded
  `GET /lnurlp/:username/invoice` and `POST /pay/:username/invoice`) is
  recorded with its payment hash in `pos_charge_invoice`. The worker asks
  the LNURL server's LUD-21 `GET /verify/<paymentHash>`; `settled: true`
  marks the charge paid.

Marking paid is one conditional update: the first confirmation wins and
later ones change nothing. A charge can become paid only from `pending` or
`expired`, never from `cancelled`. The api reads the open charge
before it mints an invoice and records the invoice against that charge
only when the charge's `expiresAt` is after that issue time (and it is not
cancelled or paid). So the issue time decides, not the write or poll time:
a payment confirmed after the five minutes for an invoice issued inside
them still marks the charge paid, and an invoice is never attached to a
charge opened while it was being minted. No
zap receipt, gift, or message is written for a till payment. Logs:
`pos.paid` (account id only), `pos.spark.query_failed`,
`pos.verify.failed` (count only), `pos.worker.tick.failed`.

**Shop payment of the charge.** With the LNURL server resolved, marking a
charge paid runs in one transaction together with its shop payment
([Shop payment in USDT and USDC](#shop-payment-in-usdt-and-usdc)), locking
the account row, then the `pos_charge` row, then the `shop_payment` row.
The account is the charge's current one: the charge is read again after
the account lock, and when an account merge moved it meanwhile, the
account it moved to is locked instead (at most two account locks; a
charge gone or still moving changes nothing and is read again on the next
tick). When the settled hash is the shop payment's `payment_hash`, the shop
payment moves to `paid`; when the charge was already paid by another
invoice before, that logs `shop.alert.double_settled`, and when it was
cancelled before, `shop.alert.cancelled_settled` (the charge stays
cancelled). When the Spark invoice or another BOLT11 settled,
an `open` shop payment ends with `end_reason` `charge_paid`. The shop
payment's BOLT11 is recorded against the charge, so Orchestra paying it is
one of the BOLT11s above.

**Shop payment tick.** `startPosPaidWorker` also starts a second tick
(`startShopPaymentWorker`) for the shop payment duties, every 2 s, without
overlap, separate from the charge watch's tick so that a slow Orchestra or
RPC call never delays a till confirmation. Its duties run in this order,
each with its own call budget per tick and a 5 s timeout per call, taking
rows by their own next-try column, oldest first (the settlement duty takes
the next read the watcher keeps in memory instead, and `next_settle_at` for a
payment not read yet):

1. **End lapsed windows:** `open` payments whose `window_ends_at` passed
   end with `window`.
2. **Settlement:** the LUD-21 `GET /verify/<paymentHash>` read of the
   charge watch (`verifyLightningPayment`) for payments that are neither
   paid nor closed, and for payments paid by Spark until their final read,
   `accepted` and charge-backed payments first, every 5 s
   for 15 minutes after creation, then every 30 s, and a final read 10
   minutes after the BOLT11 expiry. Each read is applied under the lock of
   locks of a charge-backed payment: the account row, then the
   `pos_charge` row, then the `shop_payment` row; when an account merge
   moved the payment between the unlocked read and the lock, the account
   it moved to is locked instead (`lockAccountOf`, at most two locks; a
   payment still moving is left for the next tick). A payer's payment locks
   only its `shop_payment` row. Settled → `paid`, and `markPaid` for its
   charge (a charge already paid by another invoice logs
   `shop.alert.double_settled`; a cancelled charge logs
   `shop.alert.cancelled_settled` and stays cancelled). Only a successful
   final read that reports the invoice unpaid closes the payment; an
   `accepted` payment then ends with `expired_unpaid` and logs
   `shop.alert.accepted_unpaid`, an `open` one ends with `window`, and
   both log `shop.payment.ended` with the reason. The duty waits until
   every read of the tick and its write have ended before it rethrows the
   first failure. A payment `accepted` for more than one
   hour logs `shop.alert.accepted_long` once per process.
3. **Orders** (odd ticks): Orchestra history by the payment's BOLT11 every
   10 s, one page per read, from the first issued detail until 30 minutes
   after its last offer's `expiresAt`, also after the payment is paid or
   closed. An order no proof holds is stored as a `detected` proof, an
   order recovered from one a proof holds included. A failed read keeps
   the offset. The offers alone decide whether that watch has ended: while
   it runs, or while a full page is read on, the next read is after 10 s;
   once it has ended, every read, a failed one included, decides the next
   one under the payment row and its proof rows: while some proof's
   `superseded_by_order` is held by no proof and `successor_wait_until` has
   not passed, the payment is read every 60 s
   (`SHOP_SUCCESSOR_HISTORY_INTERVAL_MS`) instead; when the wait passes
   first, the duty logs `shop.alert.successor_missing` and clears
   `next_history_at` and `successor_wait_until` together.
4. **Lookups:** `tx` hashes not yet found, after 10 s, 30 s, and 60 s, then
   every 2 min for one hour (`shop.proof.lookup_expired`).
5. **Receipts:** `hex` proofs without a receipt and `detected` proofs
   without a log index, after 30 s, then every 2 min, until `give_up_at`
   (24 h after it was stored, or after an operator retry; a `detected`
   proof's is never moved), and a `hex` proof only while it has neither a
   result nor an order. A `hex` transaction without a receipt is sent
   again, however long the node does not know it, so a transaction mined
   late is still submitted. A receipt that fills the log index of a `hex`
   proof sets its `next_submit_at` to 10 s after the fill when none is
   scheduled and the proof may still be submitted (no result, no order).
6. **Submits:** unresolved proofs that may still be submitted and have a
   log index. A proof stored with its log index is first due 10 s after it
   was stored, and a proof whose log index is filled later 10 s after the
   fill; each watcher submit schedules the next one 20 s, then 30 s later,
   then every 5 min, so either is submitted after 10 s, 30 s, and 60 s,
   then every 5 min. A retried proof is submitted at its retry, then about
   20 s and 50 s later, then every 5 min.
7. **Stuck proofs:** an unresolved proof past its `give_up_at` (24 h after
   it was stored, or after an operator retry) becomes `stuck`
   (`shop.alert.proof_stuck`); `POST /debug/shop-proofs/:id/retry` moves it
   back.
8. **Order status** (even ticks): Orchestra status by order id every 10 s
   for 10 minutes, then every 60 s, until a final status or 24 h after the
   order was found (`shop.alert.order_stuck`), or an `unfulfilled` status
   with `supersededByOperationId` (see Replaced orders; no alert). A proof
   refused as `tx_used` is not read. The stop at a stored final status and
   the 24 h stop clear `next_status_at` only while the proof, read again
   under its payment row and proof rows, still holds the order, status,
   and `next_status_at` the duty selected; the alert is logged once, by the
   container whose transaction cleared it, with fields read in that
   transaction. A status read is applied only while the proof, read again
   under its payment row and proof rows, still holds that order and the
   duty still follows it: it has an order and a set `next_status_at` and
   is not refused as `tx_used`, the selection's own conditions. A proof
   the duty stopped during the call (a final status, the 24 h stop, a
   replaced order, a `tx_used` refusal) keeps its result, refusal,
   status, and schedule, its payment does not change, and nothing is
   logged. A status read sets the next read only while `next_status_at`
   is still the one the duty selected, so a row another container's read
   rescheduled meanwhile keeps that schedule; the status is still
   applied, unless the proof holds a final status of that order by then.
   A final status is terminal: no later write of the same order replaces
   it (a status in progress or another final one), re-evaluates the
   proof, or restarts the reads, as the same-offer merge keeps a final
   status.

Duties 3 to 8 are the safety net behind events
([EVM events](docs/shop-stablecoin-payment.md#evm-events)). For every offer
with an issued detail the api subscribes to the token transfers to its deposit
address (`eth_subscribe` `logs`), for a broadcast `hex` transaction to the new
blocks of its chain (`newHeads`), and for every order to Orchestra's event
stream. An event stores, submits, or decides the proof at once. After every
new subscription the api reads once what it may have missed. A deposit or an
order status that a duty finds first logs `shop.defect.evm_transfer_missed` or
`shop.defect.order_event_missed`.

After these duties a tick logs the missing settlement notices and reads at
undecided Spark proofs that are due, of at most 4 payments, each every 60 s
until the end of its proof window (one seen settling for 24 h more). This is
a safety net: one decided this way logs `shop.defect.spark_proof_missed`,
because an event or a request should have decided it. When
the time of a transfer nobody has seen ends, `shop.spark.unseen` is logged, or
`shop.alert.spark_unread` when the last read failed, because its sats can then
be in the shop's wallet.

A settling Spark transfer is read without that net as follows. The event
stream of the shop's wallet tells when it became final. That it was returned
the operator tells the sender only, and that it expired nobody
(`spark/so/stream/event_handler.go` of `buildonspark/spark` at `b06c4056`; SDK
0.15.0 has no such event for the receiver, `src/proto/spark.ts` 957-968), so
every v2 callback, `hex` (also v1) or repeated
Spark proof, status request, page connection, and scan that meets the payment
compares the transfer with the Spark network: the scan outside its request, a
held status once at its start, a page until it is answered, the others before
they answer (at most 4 s, a Spark proof within its 13 s). The requests of one
container share one read per payment, and the next starts 2 s after the last
ended; while two containers overlap, each has its own. A return matters to
nobody else: the payment's state stays the same. No read is timed for it, and
a passed expiry decides nothing.

A payer can therefore still get `TEMPORARILY_UNAVAILABLE` (`retryAfter` 5)
while the operator itself reports the transfer as settling, or while the
operator does not answer. After an expiry the former lasts up to about a
minute, until the operator's own job has run; a plain wallet transfer names no
expiry and settles until the operators complete or return it. The first
request after the return gets its details. See [Spark](docs/shop-stablecoin-payment.md#spark).

A rejecting tick logs `shop.worker.tick.failed`.

Orchestra calls also count against the in-process budgets per minute:
quotes 240, submits 30 (proof requests at most 20), status and history
reads 50 together, route-list fetches 25, order event streams 14. An HTTP 429 pauses only the endpoint that answered it,
until its `Retry-After` (seconds) or else its `X-RateLimit-Reset` (epoch
ms): status and history pause separately although they share one budget.
A quote that got the 429 sends its one retry once that pause ends, when it
ends inside the step's time; otherwise the retry is not sent.

### `GET /pos`

Bearer session. Returns the signed-in member's open point-of-sale charge,
or `charge: null`, plus up to 20 newest rows of any status. A pending row
whose `expiresAt` is not in the future is marked `expired` before the
response and is not `charge`. Amounts are whole sats. TTL is five minutes.

Status is `pending`, `paid`, `cancelled`, or `expired`. Every charge object
carries `paidAt` (ISO-8601, or `null` until paid). The api marks a charge
`paid` once a payment for an invoice it handed out for that charge is
confirmed (see [Point-of-sale paid detection](#point-of-sale-paid-detection)).
`charge` is the pending charge, or else the newest row when it was paid less
than 60 s ago, so the till can show the confirmation after a late poll.
That the till learns of a paid charge by polling this route, which only
reads stored state, is a defect against the
[hard rule](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based).
`history` includes paid rows. A paid charge no longer pins the LNURL-pay
bounds.

When `LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolve, `charge` also
carries `shopPayment`: `{ "id": "<uuid>", "status": "open" | "accepted" | "paid" | "ended" }`
for the charge's shop payment, or `null` when it has none. The till shows
`accepted` as "on its way" and the charge as paid only when the charge is
`paid`. `history` rows never carry it, and without the LNURL server the key
is absent.

The currency the operator typed and that exact decimal string are stored on
the charge at creation. This response returns that string to the shop.
`GET /pay/:username` returns the same string to the payer. Both show it.
Typing 12.00 stores 12.00. Both sides show 12.00, never 12.01 or 11.99.
Paying in bitcoin does not replace it. The payer's own display currency does
not replace it. A body that carries only `amountSats` is valid. It stores
`amountCurrency`, `amount`, `amountUsd`, `amountChf`, `amountEur`, and
`amountPhp` as null. It does not price those sats from a spot or a daily close.

**Payments received without a till charge.** A customer can also pay the
shop's address (for example its static sticker QR) with no open charge and
type the amount in their own wallet. `received` lists those payments, so the
till shows money that arrived without a charge. Only the signed-in account's
own data is read: the completed incoming `wallet_transfer` rows the server
observed in the account's current and previous wallets through the Spark
viewer key, of type `preimage_swap` (Lightning) or `transfer` (a plain Spark
transfer), created in the last 24 hours (and no later than now plus the
5-minute clock allowance below), newest first, at most 20. Deposits,
exits, leaf swaps, `unrecognized` rows, and pending, cancelled, expired, or
returned transfers are not listed. Amount and time come only from that
server-observed record.

- **Not a payment from someone else.** A transfer whose sender key is one of
  the account's own wallet keys (a move between the member's own wallets) is
  not listed. Its own wallet keys are its current and previous wallets and
  every wallet whose `wallet_transfer` rows it holds, so a wallet that an
  account merge moved in (the merge moves the transfers, not the
  `previous_wallet` row) still counts as its own. Payments from anyone else are listed,
  including the platform account and other members, because they are
  payments the wallet received.
- **No payment twice.** A payment that settled one of the account's open
  (`pending`) or `paid` till charges is shown only as that charge. The paid
  charges taken into account are those paid at or after the start of the
  24-hour window minus the clock allowance: a payment created inside the
  window cannot have settled a charge that was marked paid before it. A Spark
  payment settled a charge when its observed Spark invoice is the charge's
  Spark invoice (compared trimmed and case-insensitively). The observed record
  of a Lightning receipt carries no payment hash, so a Lightning receipt settled
  a charge when the account's own wallet report (`wallet_payment`, see
  `POST /me/wallet/report`) of that transfer id as payment id carries a payment
  hash recorded for the charge (`pos_charge_invoice`). While that report is
  missing (or has no payment hash), a Lightning receipt is withheld when it was
  created inside the lifetime of an open or paid charge that has BOLT11
  invoices and whose settling payment is not known yet (neither an observed
  Spark transfer with its Spark invoice nor a reported payment hash of one of
  its BOLT11s): from its first BOLT11 issue time to its `paidAt` (now for an
  open charge), widened by the 5-minute clock allowance
  (`CLIENT_INSTANT_FUTURE_SKEW_MS`) between the Spark operator clock and this
  server's clock. A payment of an invoice of a `cancelled` or `expired` charge
  is listed, since the till does not show it as paid. Amount and time are
  never used to match a payment to a charge. These rules apply to each stored
  row, and a transfer id is listed only when none of its rows (one per wallet
  of the account) is excluded by them.
- **Entry.** `{ "id", "amountSats", "receivedAt", "kind" }`: `id` is the Spark
  transfer id (the payment id the shop's own wallet shows), `amountSats` the
  received whole sats (one entry per transfer id, summed when one transfer
  reached two of the account's wallets, and `lightning` when any of those rows
  is a Lightning receipt), `receivedAt` the operator creation time (ISO-8601), and `kind` is
  `lightning` or `spark`. There is no fiat figure (`docs/fiat-amounts.md`):
  nobody typed an amount for such a payment and no figure was frozen when it
  was created, so the entry carries only the received sats, and neither the
  api nor the till prices those sats. No counterparty, invoice, payment hash, Spark
  address, or key is returned.

**Response** `200`:

```json
{ "charge": null, "history": [], "received": [] }
```

Every charge object carries `id`, `amountSats`, `status`, `createdAt`,
`expiresAt`, `paidAt`, and the six fiat fields `amountCurrency`, `amount`,
`amountUsd`, `amountChf`, `amountEur`, and `amountPhp`.

**Response** `200` (two payments received without a charge):

```json
{
  "charge": null,
  "history": [],
  "received": [
    {
      "id": "0a1b2c3d-0000-4000-8000-000000000002",
      "amountSats": 2100,
      "receivedAt": "2026-10-04T12:03:10.000Z",
      "kind": "lightning"
    },
    {
      "id": "0a1b2c3d-0000-4000-8000-000000000001",
      "amountSats": 500,
      "receivedAt": "2026-10-04T11:40:02.000Z",
      "kind": "spark"
    }
  ]
}
```

**Response** `200` (paid 10 s ago, sats-only):

```json
{
  "charge": {
    "id": "0b6f…",
    "amountSats": 21,
    "status": "paid",
    "createdAt": "2026-10-04T12:00:00.000Z",
    "expiresAt": "2026-10-04T12:05:00.000Z",
    "paidAt": "2026-10-04T12:01:00.000Z",
    "amountCurrency": null,
    "amount": null,
    "amountUsd": null,
    "amountChf": null,
    "amountEur": null,
    "amountPhp": null
  },
  "history": [
    {
      "id": "0b6f…",
      "amountSats": 21,
      "status": "paid",
      "createdAt": "2026-10-04T12:00:00.000Z",
      "expiresAt": "2026-10-04T12:05:00.000Z",
      "paidAt": "2026-10-04T12:01:00.000Z",
      "amountCurrency": null,
      "amount": null,
      "amountUsd": null,
      "amountChf": null,
      "amountEur": null,
      "amountPhp": null
    }
  ],
  "received": []
}
```

**Response** `401`: `{ "error": "Unauthorized" }`.

### `POST /pos`

Bearer session. `{ "amountSats" }` alone, an integer ≥ 1, is 201. `amountCurrency`,
`amount`, `amountUsd`, `amountChf`, `amountEur`, and `amountPhp` are null.
`amountCurrency` without `amount`, or `amount` without `amountCurrency`, is
400 `{ "error": "Expected amountCurrency and amount together" }`. A bad amount
or a bad currency is 400 `{ "error": "Expected a typed fiat amount" }`. A fiat
body is `{ "amountSats", "amountCurrency", "amount" }`. `amountSats` is the
integer the client sent. It is not recomputed from the string. `amount` is that
string after trim and one comma-to-dot, with the fraction kept (`"12.00"` stays
`"12.00"`). The typed currency's numeric column stays null. JSON `amount` and
the matching `amountXxx` are that string. The other three are the frozen
two-decimal strings, or null when that spot leg is missing or cannot be parsed.
The freeze is `other = typedAmount * (spot[other] / spot[typed])`, half-up to
cents, from the spot quote `GET /fx/spot` serves. It is never taken from
`amountSats` and never from a daily table. A throw while pricing one other
currency stays inside the freeze and leaves that currency null. A missing quote
or a spot read that throws does not fail the charge. The typed string is still
stored. Requires a username
and a receiving address (see [Receiving address](#receiving-address); the
error for none is `Set up your wallet first`). Resolves
that address and rejects
amounts whose millisats fall outside inclusive `minSendable`..`maxSendable`.
One unexpired pending charge at a time. The insert enforces that again
(`pos_charge_account_pending_idx`; the in-memory store rejects before
append), so a second request that already passed the earlier read is still 409. `201` `{ "charge" }` with `expiresAt` five minutes after `now`. While
pending, `GET /.well-known/lnurlp/:username` keeps the wallet pay request's
callback and metadata and sets both sendable bounds to that millisat amount.

When `LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolve, the charge is
inserted, and the account's `open` shop payment ended (`end_reason`
`superseded`, or `window` when its window already passed), in one
transaction that first locks the account row (`SELECT … FOR UPDATE`).
It does not wait for the in-process creation lock. After that transaction,
the creation procedure of
[Shop payment in USDT and USDC](#shop-payment-in-usdt-and-usdc) starts in
the background for the charge, also when no stablecoin is configured; its failure logs `shop.creation.failed` and
never changes the response. A shop payment never makes this route answer 409.

**Response** `400`: `{ "error": "Expected a JSON body with an integer \"amountSats\"" }`,
`{ "error": "Expected amountCurrency and amount together" }`,
`{ "error": "Expected a typed fiat amount" }`,
`{ "error": "Set a username first" }`,
`{ "error": "Set up your wallet first", "code": "wallet_required" }`, or
`{ "error": "Amount is outside the wallet range" }`.

**Response** `409`: `{ "error": "A payment is already open" }`.

**Response** `502`: `{ "error": "Lightning Address could not be resolved" }`.

### `DELETE /pos`

Bearer session. Cancels every unexpired pending charge for the account,
not only the newest. An already expired row is not cancelled. When
`LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolve, the cancel and the end of
the charge's `open` shop payment (`end_reason` `cancelled`) run in one
transaction that first locks the account row. A shop payment never makes
this route answer 409.

**Response** `200`: `{ "charge": null }` when at least one row was cancelled.

**Response** `404`: `{ "error": "No open payment" }`.

### `GET /pay/:username`

Public pay-link card. No auth. Normalises `:username`, loads the account,
and returns the trimmed display name (or the normalised username when the
name is blank) plus `minSats`, `maxSats`, and `charge` from the member's
receiving address (see [Receiving address](#receiving-address)). No open charge → `charge` is `null` and the bounds stay
the wallet sat range. An unexpired pending point-of-sale charge → both
bounds equal that amount and `charge` carries `id`, `amountSats`, `expiresAt`
(ISO-8601), and the six fiat fields from
[docs/fiat-amounts.md](docs/fiat-amounts.md). The shop and the payer both show
that typed string. Typing 12.00 shows 12.00 on both sides, never 12.01 or 11.99.
A sats-only charge carries those six fields as null. A bad wallet window is
still 502 before any pin. `currentPending` throwing is the existing 502. Does
not return the callback, the address, or provider metadata.

**Response** `200` (no open charge):

```json
{ "name": "Ada", "username": "ada", "minSats": 1, "maxSats": 100000000, "charge": null }
```

**Response** `200` (unexpired pending charge):

```json
{
  "name": "Ada",
  "username": "ada",
  "minSats": 21,
  "maxSats": 21,
  "charge": {
    "id": "0b6f…",
    "amountSats": 21,
    "expiresAt": "2026-09-01T12:05:00.000Z",
    "amountCurrency": null,
    "amount": null,
    "amountUsd": null,
    "amountChf": null,
    "amountEur": null,
    "amountPhp": null
  }
}
```

Invalid username, unknown account, or no receiving address (no verified
wallet, or the LNURL server not configured) →
**Response** `404` `{ "error": "Not found" }`.

The LNURL server is unreachable, the store throws, `currentPending` throws, `minSendable` or `maxSendable`
is not a safe integer, or `maxSats < minSats` → **Response** `502`
`{ "error": "Lightning Address could not be resolved" }`.

### `GET /pay/charges/:id`

Public till receipt. No auth. Returns `serializePosCharge` and nothing secret:
`id`, `amountSats`, `status`, `createdAt`, `expiresAt`, `paidAt`, and the six
fiat fields. `accountId` and `sparkInvoice` are omitted. A paid charge is
returned. Missing → **Response** `404` `{ "error": "Not found" }`.

### `GET /pay/:username/charges/:id`

Same receipt when the charge belongs to the normalised username. Registered
before `/:username`. Unknown username, a missing charge, or a charge owned by
someone else → **Response** `404` `{ "error": "Not found" }`. A paid charge is
returned. The body is `serializePosCharge` and nothing secret.

### `POST /pay/:username/invoice`

One BOLT11 invoice for an exact satoshi amount. No auth. Same account
lookup as `GET /pay/:username` (including the till pin). Body
`{ "amountSats": <integer>, "comment"?: <string> }` (amount) must sit inside `[minSats, maxSats]` and the
millisatoshi value must sit inside the provider window. A different amount
while a charge is open is the existing 400 and does not call the invoice
callback. The charge amount must still sit in the provider millisatoshi
window or that same 400 is returned and the callback is not called.
Settlement calls the member's receiving address: their verified wallet
through the LNURL server (internally, never over the public URL). `comment`
is never sent to the invoice callback; it only becomes the memo of a Spark
invoice without a charge (below). No bearer token.

**Response** `200`:

```json
{ "pr": "lnbc...", "amountSats": 21, "sparkInvoice": null, "charge": null }
```

The `pr` is returned only when it decodes to exactly `amountSats * 1000`
millisatoshis.

`charge` is the id of the point-of-sale charge the mint involved: the one
that was pending before it, or one that was stored while the request ran (the
account's newest charge after the mint is another one than before it).
It is named also when that charge was paid or cancelled before the answer.
`null` proves that the invoice belongs to no charge and was not minted beside
one; the payment page shows only such an invoice for an entered amount.

While a point-of-sale charge is pending, the payment hash of `pr` is
recorded against that charge, under the payment hash claim (see
Creation). When another charge's invoice row or another shop payment
already holds that hash (`recordInvoice` returns `other_payment`), the
BOLT11 is not handed out: the route logs `shop.alert.duplicate_invoice`
(`chargeId`, `holderChargeId`, and `paymentId` only when a shop payment
holds it) and answers **502**
`{ "error": "Lightning Address could not be resolved" }`. While that charge is pending,
`sparkInvoice` is non-null when `amountSats` equals its amount (the till
pin already enforces that) and free in-app payments are on (the same
condition that issues Spark invoices for gifts). It is then a `spark1…`
invoice for exactly `amountSats` to the shop's verified wallet key with
memo `pos:<chargeId>`; one per charge, so a repeat call returns the stored
string. A 21.gifts in-app wallet pays it without a fee. A store failure
while recording or issuing is logged (`pos.invoice.record_failed`,
`pos.spark_invoice.issue_failed`) and does not fail the response: the
invoice is still handed out. While
a charge is open, `comment` is ignored.

Without a pending charge, `sparkInvoice` is non-null when free in-app
payments are on: a `spark1…` invoice for exactly `amountSats` to the
member's verified wallet key, so a 21.gifts in-app wallet sending to a
member pays it without a fee. Its memo is the optional `comment`, trimmed,
cut to the member's `commentAllowed` characters (missing is 0) and then to
120 UTF-8 bytes without splitting a character; a blank, non-string, or
not-allowed comment leaves the memo out. It is minted after `pr` and
stored as a `pay` member invoice (see **Member invoices** under
[Free in-app payments](#free-in-app-payments)) so the receiver gets the receive push once it is paid;
there is no zap receipt and no gift record. A store failure logs
`pay.spark_invoice.store_failed` and the invoice is still returned, without
a push. Free in-app payments off → `sparkInvoice` is `null`.

Invalid username, unknown account, or no receiving address (no verified
wallet with the LNURL server configured) → **Response** `404`
`{ "error": "Not found" }`. Missing or invalid JSON, a non-integer, or an
amount outside the window → **Response** `400`
`{ "error": "Enter a whole number of sats" }`. A resolve failure, a failed
account or charge lookup, an empty or non-safe-integer window, a failed
invoice fetch, a BOLT11 that is missing, not a safe integer amount, or not
the requested amount, or a failed charge read for `charge` → **Response** `502`
`{ "error": "Lightning Address could not be resolved" }`. A failed store of
the member Spark invoice is not a 502 (see above).

### `POST /pay/:username/payment`

Opens a shop payment for an amount the payer entered on the payment page
([Shop payment in USDT and USDC](#shop-payment-in-usdt-and-usdc)). No auth,
no bearer token. CORS is the allow-list of the other `/pay` routes. The
route group is always mounted; it opens a payment only when
`LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolve. Body
`{ "amountSats": <integer> }` (a `comment` key is accepted and ignored).
Same account lookup as `GET /pay/:username`. Checks run in this order:

| Order | Condition                                                                                                                                                         | Response                                                                                     |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 1     | Invalid username, unknown account, or no receiving address (no verified wallet, or the LNURL server not configured).                                              | **404** `{ "error": "Not found" }`                                                           |
| 2     | The wallet's pay request cannot be resolved, the store throws, or its window is empty or not a safe integer.                                                      | **502** `{ "error": "Lightning Address could not be resolved" }`                             |
| 3     | Missing or invalid JSON, or `amountSats` is not an integer of at least 1.                                                                                         | **400** `{ "error": "Enter a whole number of sats" }`                                        |
| 4     | A till charge is pending.                                                                                                                                         | **409** `{ "error": "A payment is already open", "code": "payment_open" }`                   |
| 5     | The amount is outside the pay request's sat range or millisatoshi window.                                                                                         | **400** `{ "error": "Enter a whole number of sats" }`                                        |
| 6     | The username is `invoice`, `cb`, or ends in `.`, or `ORCHESTRA_BASE_URL`, `ORCHESTRA_API_KEY`, `SHOP_EVM_RPC`, or `SHOP_REFUND_ADDRESS` does not resolve.         | **503** `{ "error": "Stablecoin payment is unavailable", "code": "stablecoin_unavailable" }` |
| 7     | The account's 60 s no-pair wait is running, or the api started 60 creations in the last minute, or this account started 10 (per process).                         | **503** `stablecoin_unavailable` as in order 6                                               |
| 8     | The mint fails, the BOLT11 is for another amount, or its payment hash is already held by a shop payment or recorded against a charge (logs `pay.invoice_failed`). | **502** `{ "error": "Lightning Address could not be resolved" }`                             |
| 9     | `findChargeForPayment` fails with an error, or the insert step finds the request at least 16 s old or its client disconnected.                                    | **503** `stablecoin_unavailable` as in order 6                                               |

Orders 4 and 6 run again under the account's creation lock (order 4 also
inside the insert transaction); order 7 runs only there, once per creation.
A store failure during the creation → **Response** `502` `{ "error":
"Lightning Address could not be resolved" }` (logs `pay.failed`), the
answer of order 2: the page cannot tell whether a payment opened, so it
repeats the request as after any other 5xx.
The offers fill runs after the payer's insert, in the background. The
route does not wait for it. A failed route list, no candidate pair, no
fresh spot, no quote budget, and no passing offer leave the answer at
200: the payment is already open Lightning-only. A `findChargeForPayment`
error, the insert at 16 s or later, and a disconnected client still
answer order 9.
The api-wide counter is asked first and the account counter only when it
allows. Orders 7 and 9 do not depend on the client address.

An `open` payer-opened payment of the account is always replaced: it ends
with `end_reason` `replaced` and the new payment is created. Its window
ends five minutes after creation.

**Response** `200`:

```json
{ "payment": "<uuid>", "expiresAt": "2026-10-17T12:05:00.000Z" }
```

`expiresAt` is the payment's `window_ends_at`. The page then fetches the
pay link and checks that `quote.payment` is this id. The route answers without
awaiting any Orchestra call, while the background offers fill may already have
started.

### `POST /lnurl/pay-request`

Bearer session. Fetches the LNURL pay request of a Lightning Address or a
bech32 LNURL on another host, so the app can pay addresses whose server sends
no CORS headers. Body `{ "target": "<user@domain>" | "<bech32 LNURL>" }`. An
optional `lightning:` prefix (any case) is dropped and the target is lowercased.
A bech32 LNURL written in mixed case is refused.

The pay-request URL (`https://<domain>/.well-known/lnurlp/<user>`, or the
decoded LNURL) must use `https`, have no port other than the default 443 and no user name or
password, and its host
must be a DNS name of at most 253 characters with at least two labels: no
address literal, no
`localhost`, no `.local`, `.internal`, or `.localhost` name, no trailing dot.
Every address the host resolves to must pass the public address check: no
loopback, private, shared, link-local, benchmark, documentation, 6to4 relay
(`192.88.99/24`), multicast, or reserved IPv4 (also when carried as IPv4-mapped, IPv4-compatible,
IPv4-translated, 6to4, or NAT64 IPv6). IPv6 unique-local, link-local, site-local, multicast,
documentation, Teredo, `2001:1::/32`, benchmarking, ORCHID, `5f00::/16`,
discard, and local NAT64 ranges
are refused, and any other IPv6 answer must lie in global unicast `2000::/3` or
the well-known NAT64 prefix `64:ff9b::/96` and not in the IETF special-purpose
block `2001::/23`. A Lightning Address whose name is only dots is refused. A
target on the host of `PUBLIC_BASE_URL` (compared without a trailing dot) is
refused (the app pays those itself). The fetch does not follow redirects and reads at most 64 KB. Each host lookup
and each fetch waits at most 5 seconds, and one relay call waits at most 8
seconds in total (below the server's 10-second idle timeout), so the client
always gets an answer.

The response must be a pay request: `tag` `payRequest`, an `https` `callback`
that passes the same host checks, a string `metadata`, safe-integer
`minSendable` of at least 1 and `maxSendable` not below it, and an optional
non-negative integer `commentAllowed` (missing or null means 0).

**Response** `200`:

```json
{
  "target": "bob@example.com",
  "minSendableMsat": 1000,
  "maxSendableMsat": 100000000,
  "commentAllowed": 255,
  "description": "Pay bob",
  "domain": "example.com"
}
```

`description` is the metadata's `text/plain` entry, or an empty string.

No session → **Response** `401` `{ "error": "Unauthorized" }`. More than 30
requests to `/lnurl/pay-request` and `/lnurl/invoice` together within one
minute for the same member → **Response** `429`
`{ "error": "Too many requests" }` with `Retry-After: 60`. Missing or malformed
target (including one over 2048 characters), a target that fails the URL or address checks, a target on this app's
host, or a response that is not a valid pay request (including a callback host
that resolves to a non-public address) → **Response** `400`
`{ "error": "Not a payable address" }`. HTTP 404 or 410, or an LNURL
`{ "status": "ERROR" }` body → **Response** `404`
`{ "error": "Address not found" }`. A host that does not resolve in time, network failure, timeout (per step or
for the whole call), redirect, any
other non-2xx status, a body over 64 KB, or a body that is not a JSON object →
**Response** `502` `{ "error": "Address could not be reached" }`.

Logs carry a short reason and the status on failure, the domain on a
pay-request success, and `amountMsat` on an invoice success. The target, its
query string, the comment, and the invoice are never logged.

### `POST /lnurl/invoice`

Bearer session. Body
`{ "target": "...", "amountMsat": <integer>, "comment"?: "<string>" }`.
Resolves `target` again with the same checks as `POST /lnurl/pay-request`
(the client never sends a callback URL). `amountMsat` must be a whole number
of millisatoshis within `[minSendable, maxSendable]`. `comment` may be absent,
null, or a string of at most `commentAllowed` characters. The callback is
called with `amount` and, when the comment is not empty, `comment`, under the
same fetch limits. The returned BOLT11 must decode to exactly `amountMsat`
and carry a description hash equal to SHA-256 of the pay request's
`metadata`.

**Response** `200`:

```json
{ "pr": "lnbc..." }
```

Errors as for `POST /lnurl/pay-request`, plus: `amountMsat` not a number, not
a whole number, or outside the bounds → **Response** `400`
`{ "error": "Amount out of range" }`; `comment` neither absent, null, nor a
string, not well-formed Unicode, longer than 2000 UTF-16 code units, or longer than `commentAllowed` → **Response** `400` `{ "error": "Comment too long" }`; the
invoice fetch fails, or the invoice is missing, undecodable, for another
amount, or for another description hash → **Response** `502`
`{ "error": "Address could not be reached" }`.

### `GET /favicon.ico`

Brand mark for browsers that request `/favicon.ico` without HTML. No auth.
No JSON. No env vars. No Open Graph tags.

**Response** `200`: binary body, `Content-Type: image/x-icon`,
`Cache-Control: public, max-age=86400`.

**Response** `404`: empty body when the file is missing.

### `GET /favicon.svg`

SVG brand mark at the origin root. No auth. No JSON. No env vars. No Open
Graph tags.

**Response** `200`: binary body, `Content-Type: image/svg+xml`,
`Cache-Control: public, max-age=86400`.

**Response** `404`: empty body when the file is missing.

### `GET /apple-touch-icon.png`

Apple touch icon at the origin root. No auth. No JSON. No env vars. No Open
Graph tags.

**Response** `200`: binary body, `Content-Type: image/png`,
`Cache-Control: public, max-age=86400`.

**Response** `404`: empty body when the file is missing.

### `POST /auth/passkey/register/begin`

Starts a discoverable-credential registration. Empty body, `{}`, or a body
containing neither `name` nor `viewKey` mints a new account id (no row until
finish). `user.name` is that UUID and `user.displayName` is `21.gifts`.
Non-empty invalid JSON is `400` `{ "error": "Begin body is not valid JSON" }`
and does not open a challenge. Empty or whitespace-only body still starts a
new registration. Optional JSON `{ "viewKey": "<64 lowercase hex>" }` claims
an existing provisioned account: `404` when the profile is missing, `409`
when it already has a passkey, `400` when `viewKey` is present but not a
string. A string `viewKey` ignores `name` and does not overwrite the
provisioned account's name or username, and it does not mint an id.

Optional `{ "name": "<handle>" }` (not combined with a claim) validates the
handle with `normalizeUsername` (1–32 characters of a-z, 0-9, hyphen,
underscore, or dot). Non-string `name` (including `null`) is `400`
`{ "error": "Expected a JSON body with an optional \"name\" string" }`. An
invalid handle is `400` with that username charset error. A taken handle is
`409` `{ "error": "Username is already in use" }`. Failed begin writes no
challenge row. On success the challenge stores `requestedName` as the
normalised handle; `user.name` and `user.displayName` are that handle.
`user.id` remains the pending account UUID encoded as UTF-8.

When `APP_BUILD_REQUIRED` is set and `X-App-Build` differs, **Response**
`403` `{ "error": "A new app version is ready. Reload the page.", "code": "app_outdated" }` before every other check (see Login controls). While the login
switch is closed, **Response** `503` `{ "error": "Logins are paused for an update. Try again later.", "code": "logins_closed" }`:
for a new account right after the JSON check, and for a claim after the
`404` / `409` checks unless the provisioned account is the platform account
or on the allowlist. A refused begin writes no challenge row.

When `WEBAUTHN_RP_ID` is unset, blank, not on the allowlist (`21.gifts` /
`dev.21.gifts` / `staging.21.gifts` / `localhost`), or no CORS origin matches that RP ID:

**Response** `500`:

```json
{ "error": "Server auth is not configured" }
```

Otherwise **Response** `200`:

```json
{
  "challengeId": "<64 hex chars>",
  "options": { "challenge": "<base64url>", "rp": { "id": "21.gifts", "name": "21.gifts" } }
}
```

`options` is `PublicKeyCredentialCreationOptionsJSON` (`residentKey` and
`userVerification` required, attestation `none`). `options.extensions.prf`
is `{}` so a capable authenticator enables hmac-secret. The api never sees
PRF output or a mnemonic. `user.id` is the pending account UUID encoded as
UTF-8 (the provisioned account when claiming by `viewKey`). The process
still boots without `WEBAUTHN_RP_ID` — only these routes fail closed.

### `POST /auth/passkey/register/finish`

Verifies the attestation and issues a session immediately (no poll).

Body:

```json
{ "challengeId": "<hex>", "credential": {} }
```

`credential` is the browser `RegistrationResponseJSON`. The request `Origin`
must be in the RP ID's expected origins (CORS allowlist filtered to that RP
ID).

| Status | Body                                                                                              | When                                                                                                                                                                                               |
| ------ | ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 403    | `{ "error": "A new app version is ready. Reload the page.", "code": "app_outdated" }`             | `APP_BUILD_REQUIRED` set and `X-App-Build` differs; checked first                                                                                                                                  |
| 500    | `{ "error": "Server auth is not configured" }`                                                    | RP ID missing, not on the allowlist, or no matching origin                                                                                                                                         |
| 503    | `{ "error": "Logins are paused for an update. Try again later.", "code": "logins_closed" }`       | Login switch closed after the passkey verified: always for a new account, and for a claim unless the account is the platform account or allowlisted; no account, credential, or session is written |
| 400    | `{ "error": "Finish body is not valid JSON" }`                                                    | Body is not JSON                                                                                                                                                                                   |
| 400    | `{ "error": "Expected a JSON body with challengeId and credential" }`                             | Missing body, or JSON that is not `{ challengeId, credential }`                                                                                                                                    |
| 400    | `{ "error": "Unknown or expired challenge" }`                                                     | Unknown `challengeId`                                                                                                                                                                              |
| 400    | `{ "error": "Challenge expired" }`                                                                | Past challenge TTL                                                                                                                                                                                 |
| 400    | `{ "error": "Challenge already used" }`                                                           | Finish already attempted; challenge is consumed before verification                                                                                                                                |
| 400    | `{ "error": "Wrong challenge type" }`                                                             | Challenge is not `register`                                                                                                                                                                        |
| 400    | `{ "error": "Invalid origin" }`                                                                   | Missing or disallowed `Origin`                                                                                                                                                                     |
| 400    | `{ "error": "Invalid passkey" }`                                                                  | Attestation verify failed or duplicate credential                                                                                                                                                  |
| 400    | `{ "error": "Username must be 1–32 characters of a-z, 0-9, hyphen, underscore, or dot" }`         | Stored register name no longer normalizes; no credential and no session                                                                                                                            |
| 403    | `{ "error": "You signed in with the wrong account. Please try again with the correct account." }` | Account with `sessionRefused`; no bearer is persisted                                                                                                                                              |
| 409    | `{ "error": "Username is already in use" }`                                                       | Register-challenge name taken at finish, or the account row was not inserted; no credential, no session                                                                                            |

**Response** `200`:

```json
{
  "token": "<hex>",
  "account": {
    "id": "<uuid>",
    "linkingKey": null,
    "role": "basis",
    "name": null,
    "username": null,
    "location": null,
    "lightningAddress": null,
    "lightningAddressVerified": false,
    "forumLawsDismissed": false,
    "viewKey": "<64-hex>",
    "createdAt": 0,
    "rulesAgreedAt": null,
    "setup": "name",
    "missing": ["name", "username", "lightning-address", "rules"],
    "hasPosted": false,
    "aboutMe": null,
    "aboutMeHasPhoto": false,
    "aboutMessageId": null,
    "notificationLevel": "all",
    "amountUnit": "btc",
    "locale": null,
    "fiat": null,
    "funding": null,
    "walletRequired": true,
    "walletBackupSeenAt": null,
    "walletIntroSeen": false,
    "hadExternalWallet": false,
    "sparkPubkey": null,
    "sparkWalletVerified": false,
    "passkeyCredentialId": "<base64url>",
    "passkeyRenewFailed": false,
    "passkeyRenewClosed": false,
    "passkeyRenewPrfUnsupported": false,
    "socialRecoverySetUp": false
  }
}
```

The `account` object is the same owner JSON as `GET /me` (includes `viewKey`, `setup`, `missing`, `hasPosted`, `aboutMe`, `aboutMeHasPhoto`, `aboutMessageId`, `notificationLevel`, `amountUnit`, `locale`, `fiat`, `walletRequired`, `walletBackupSeenAt`, `walletIntroSeen`, `hadExternalWallet`, `sparkPubkey`, `sparkWalletVerified`, `passkeyCredentialId`, `passkeyRenewFailed`, `passkeyRenewClosed`, `passkeyRenewPrfUnsupported`, and `socialRecoverySetUp`). `passkeyRenewPrfUnsupported` is true only when the newest unacknowledged failed row has error name `prfUnsupported`. `locale` and `fiat` are null until the member's app stores them. The example above is a nameless new register (`name: null`, `username: null`, `setup: "name"`). When begin stored a name, `name` and `username` are that normalised handle (example `ada`), `nameSkippedAt` stays null, there is no profile note, and `setup` is `lightning-address`. Finish does not take `name` from the body. The recovery phrase is not a setup step and does not change `setup` or `missing`. Existing members start with `walletRequired: false`. Seed finish sets `walletRequired: true` and does not change `walletBackupSeenAt`. Replace refuses and changes nothing. `walletBackupSeenAt` does not decide whether a seed exists. The nameless example remains `walletRequired: true` with `setup: "name"` when the name is unset.

A new register row is stored with `walletRequired: true` and `walletBackupSeenAt: null`. First-passkey claim of a provisioned row sets `walletRequired: true` in the same write as the credential (`createFirstPasskeyCredential`: Postgres CTE locks the account row with `FOR UPDATE`, then inserts and sets `wallet_required`; memory store writes both in one method) and does not clear a seen timestamp. Passkey replace refuses and does not change these columns. Seed finish sets `walletRequired: true` without changing `walletBackupSeenAt`. A social recovery commit (`POST /lnurlpay/:pubkey/transfer` or a settling lookup) sets `walletRequired: true` without changing `walletBackupSeenAt`. Operator `POST /debug/accounts` provision leaves `walletRequired` false. The api never stores a mnemonic or PRF output.

### `POST /auth/passkey/authenticate/begin`

Starts a discoverable-credential assertion. `allowCredentials` is empty.
Same 403 `app_outdated` and 500 as register begin. The login switch does not
apply here, because the account is unknown until finish.

**Response** `200`: `{ "challengeId", "options" }` where `options` is
`PublicKeyCredentialRequestOptionsJSON`. `options.extensions.prf.eval.first`
is the base64url SHA-256 of `21gifts-nostr-v1`. The api never sees PRF
output or a mnemonic.

### `POST /auth/passkey/authenticate/finish`

Verifies the assertion against a stored credential, updates `signCount`,
issues a session. A non-increasing `signCount` is refused as
`{ "error": "Invalid passkey" }` except the authenticator `0/0` case.
Body shape matches register finish. Extra 400:
`{ "error": "Unknown credential" }` when the assertion `id` is missing or
not stored. A credential that is not stored but is the new passkey of a
pending social recovery (forwarded, or not older than `CHALLENGE_TTL_MS`) is
**409** `{ "error": "Recovery is not finished", "code": "recovery_pending" }`
instead, so the app keeps that passkey: the recovery may still commit with it
(through `POST /lnurlpay/:pubkey/transfer` or a settling lookup). Without a
pending recovery the credential is read once more: the commit stores the
credential and deletes the pending recovery in one transaction, so a commit
that lands between the two reads signs in instead of answering
`Unknown credential`. An account with `sessionRefused` is **403**
`{ "error": "You signed in with the wrong account. Please try again with the correct account." }`
and does not persist a bearer. Same 403 `app_outdated` as register finish,
checked first. While the login switch is closed, an account that is neither
the platform account nor allowlisted gets **503** `{ "error": "Logins are paused for an update. Try again later.", "code": "logins_closed" }`
after the passkey verified, with no sign-count or session write. Success
body matches register finish (`linkingKey` is whatever the account currently
has).

### `POST /auth/passkey/replace/begin`

After a valid Bearer this returns **409**
`{ "error": "A recovery phrase cannot be replaced" }`.
It does not create a challenge, does not delete or insert a passkey, and
does not mint a session. Social recovery is the only path that gives an
account a different recovery phrase (`POST /auth/passkey/recovery/begin`,
`POST /auth/passkey/recovery/finish`, and the commit through
`POST /lnurlpay/:pubkey/transfer` or a settling lookup).

Missing or invalid Bearer stays **401** `{ "error": "Unauthorized" }`.
Unconfigured WebAuthn stays **500** `{ "error": "Server auth is not configured" }`,
checked before the bearer.

### `POST /auth/passkey/replace/finish`

After a valid Bearer this returns **409**
`{ "error": "A recovery phrase cannot be replaced" }`.
It does not parse a ceremony once the session is valid. It does not create
a challenge, does not delete or insert a passkey, and does not mint a session.

Missing or invalid Bearer stays **401** `{ "error": "Unauthorized" }`.
Unconfigured WebAuthn stays **500** `{ "error": "Server auth is not configured" }`,
checked before the bearer.

### `POST /auth/passkey/seed/begin`

Requires `Authorization: Bearer`. Issues WebAuthn creation options for one
extra seed passkey. No `excludeCredentials`. WebAuthn user id and user name
are the account id.

When `walletRequired` is true → **Response** `409`:
`{ "error": "This account already has a recovery phrase" }` (no challenge).
That 409 stores a failed renew row and does not change the account.
A 200 stores no renew row. 401 and 500 store no row.

Missing or invalid Bearer stays **401** `{ "error": "Unauthorized" }`.
Unconfigured WebAuthn stays **500** `{ "error": "Server auth is not configured" }`,
checked before the bearer.

**Response** `200`: `{ "challengeId", "options" }` like register begin, with
no `excludeCredentials`.

### `POST /auth/passkey/seed/finish`

Body is `challengeId` plus `credential`. Requires `Origin`. Does not mint a
session; the existing Bearer stays valid.

When `walletRequired` is already true (body not parsed), or when the
credential id is taken, the account is missing, or the insert does not
land → **Response** `409`:
`{ "error": "This account already has a recovery phrase" }`.
A `sessionRefused` bearer is **401** `{ "error": "Unauthorized" }` from
session resolution, before finish runs.

Other ceremony failures stay **400** with the same strings as the old
replace finish: Invalid origin, Unknown or expired challenge, Challenge
expired, Challenge already used, Wrong challenge type, Invalid passkey,
`{ "error": "Finish body is not valid JSON" }`, and
`{ "error": "Expected a JSON body with challengeId and credential" }`.

A 400 or 409 after the session is known stores a failed renew row and does
not change the account. Success stores `outcome: "succeeded"` with null
error fields, then acknowledges open failed rows. 401 and 500 store no row.

**Response** `200`: the owner account itself, via
`serializeOwnerAccountWithPosts`, same shape as `GET /me`. No `token` and
no `account` wrapper. `passkeyCredentialId` is the new credential id,
`walletRequired` is true, `passkeyRenewClosed` is false,
`walletBackupSeenAt` is unchanged. Logs `auth.passkey.seed.ok` only on success.

Missing or invalid Bearer stays **401** `{ "error": "Unauthorized" }`.
Unconfigured WebAuthn stays **500** `{ "error": "Server auth is not configured" }`,
checked before the bearer.

### `POST /auth/passkey/recovery/begin`

Starts a social recovery ([docs/social-recovery.md](docs/social-recovery.md)).
No session. The 403 `app_outdated` check of register begin runs first (see
Login controls). Rate limit 30/min/client, a window of its own. Body
(strict):

```json
{
  "sparkPubkey": "0281363910b0dc0015a4a25e758da30f0e28388ea5252c0e3713936f2d4ef7d3d5",
  "lookup": { "signature": "<lowercase hex DER>", "timestamp": 1761700000 }
}
```

`sparkPubkey` is the old wallet's identity key. `lookup` is that wallet's
signed address lookup: `signature` (16 to 144 lowercase hex characters) is the
DER signature by that key over
`breez-lnurl:v2\nrecover\n<app host>\n<sparkPubkey>\n<timestamp>`, and
`timestamp` is Unix seconds. The api forwards it to the LNURL server as
`POST /lnurlpay/<sparkPubkey>/recover` with the body
`{ "signature", "timestamp" }` (15 s) and reads the answer as the recover
route does: the key holds a username, the server verified the signature and
the key holds no name (`"user not found"`), or nothing is proven.

In this order:

1. WebAuthn not configured → **Response** `500`
   `{ "error": "Server auth is not configured" }`.
2. LNURL server off → **Response** `503`
   `{ "error": "Lightning address service is unavailable" }`.
3. Over limit → **Response** `429` `{ "error": "Too many requests" }`.
4. Invalid JSON → **Response** `400`
   `{ "error": "Begin body is not valid JSON" }`. An absent body, another
   shape, or a key that does not normalise → **Response** `400`
   `{ "error": "Expected a JSON body with sparkPubkey and lookup" }`.
5. No account is verified on the key: when no previous wallet has it either →
   **Response** `404` `{ "error": "Not found" }`, without contacting the LNURL
   server. For a previous wallet's key the lookup is forwarded: a verified
   answer → **Response** `409`
   `{ "error": "This account was already recovered. Sign in with the new passkey.", "code": "recovery_done" }`,
   otherwise **Response** `503`
   `{ "error": "Lightning address service is unavailable" }`.
6. Session-refused account → **Response** `403`
   `{ "error": "You signed in with the wrong account. Please try again with the correct account." }`.
   Login switch closed for the account → **Response** `503`
   `{ "error": "Logins are paused for an update. Try again later.", "code": "logins_closed" }`.
   Both answer before the LNURL server is contacted.
7. The lookup is forwarded. A forwarded pending recovery of the account is
   settled with it first, as the lookup of its old key (see
   `POST /lnurlpay/:pubkey/recover`): a commit → `409` `recovery_done` and
   `account.recovery.committed` `{ accountId, via: "begin" }`; a drop goes on
   with `account.recovery.dropped` `{ accountId, via: "begin" }`; a keep (the
   lookup was sent within 30 s of the forward, or its answer neither commits
   nor drops) → `503` `Lightning address service is unavailable`; a commit
   that does not land (the forwarded recovery is already gone, or the account
   no longer holds the old key verified) → `503`
   `Lightning address service is unavailable`.
8. Lookup not verified → `503` `Lightning address service is unavailable`.
   The key no longer holds the account's username (`"user not found"`, or
   another name) → **Response** `409`
   `{ "error": "This account needs an operator to recover it", "code": "recovery_operator" }`,
   unless a commit (the transfer's claim or a settling lookup) landed while
   the lookup ran: when no account holds the key verified any more and a
   previous wallet has it → `409` `recovery_done`.
9. One locked step under the account row consumes the account's open
   `recovery` challenges, drops a pending recovery that was not forwarded, and
   stores the new `recovery` challenge. When the account no longer holds the
   key verified, became session-refused, or has a forwarded pending recovery
   by then → `503` `Lightning address service is unavailable`.

An unreachable LNURL server on the forward of step 5 or 7 (including the 15 s
abort) logs `lnurl_server.unreachable` `{ route: "recovery" }` and answers
`503` `{ "error": "Lightning address service is unavailable" }`. A store
throw at any step → `503`
`{ "error": "Lightning address service is unavailable" }`.

**Response** `200`:

```json
{
  "challengeId": "<64 hex>",
  "options": { "challenge": "<base64url>", "extensions": { "prf": {} } },
  "accountId": "<uuid>",
  "username": "alice"
}
```

`options` is `PublicKeyCredentialCreationOptionsJSON` as for a seed passkey
(`POST /auth/passkey/seed/begin`), except the user id: it is 32 random bytes,
drawn anew on every begin and never stored, so the authenticator creates an
independent passkey instead of reusing an earlier passkey of this account.
The user name is the account id, the display name is the account name or
`21.gifts`, and there is no `excludeCredentials`. Logs `auth.passkey.recovery.begin`
`{ accountId, challengeId }`. Every refusal except 429 and the build-check
403 (`auth.app.outdated`) logs `auth.passkey.recovery.fail` with
`stage: "begin"`; never the key, the signature, or the timestamp.

**Storage.** The challenge is a `passkey_challenge` row of type `recovery`
with the account id; the partial index
`passkey_challenge_open_account_type_idx` serves the consume of the open
ones.

### `POST /auth/passkey/recovery/finish`

Stores a pending social recovery
([docs/social-recovery.md](docs/social-recovery.md), The recovery message).
No session; requires `Origin`. The 403 `app_outdated` check of register
finish runs first. Rate limit 30/min/client, a window of its own. Body
(strict):

```json
{
  "challengeId": "<64 hex>",
  "credential": {
    "id": "<base64url>",
    "rawId": "<base64url>",
    "type": "public-key",
    "response": { "clientDataJSON": "…", "attestationObject": "…", "transports": [] },
    "clientExtensionResults": {}
  },
  "newSparkPubkey": "0319d6c5d64753556063000ab42725bfe774fe722f00fbc692142eade1fd1ea52f",
  "signature": {
    "pubkey": "0281363910b0dc0015a4a25e758da30f0e28388ea5252c0e3713936f2d4ef7d3d5",
    "signature": "<128 lowercase hex, r then s>"
  }
}
```

`credential` is the new passkey's attestation, without PRF results.
`signature.signature` is the old wallet's compact ECDSA signature (low S,
over one SHA-256 of the UTF-8 message; Breez SDK `signMessage` with
`compact: true`) over five lines joined by LF with no trailing LF:
`21gifts-account-recovery-v1`, the account id, the ceremony's challenge as
issued, the new passkey's credential id, and `newSparkPubkey`. The
credential id is the one the verified attestation carries, never the
browser's `credential.id`. A signature with a high S is refused.

In this order:

1. WebAuthn not configured → **Response** `500`
   `{ "error": "Server auth is not configured" }`.
2. Over limit → **Response** `429` `{ "error": "Too many requests" }`.
3. Absent body, another shape, a missing `credential`, or a key that does
   not normalise → **Response** `400`
   `{ "error": "Expected a JSON body with challengeId, credential, newSparkPubkey and signature" }`.
   Invalid JSON → **Response** `400`
   `{ "error": "Finish body is not valid JSON" }`.
4. `Origin` missing or not allowed → `400` `{ "error": "Invalid origin" }`.
5. The challenge: unknown, or its account is gone → `400`
   `Unknown or expired challenge`; older than `CHALLENGE_TTL_MS` → `400`
   `Challenge expired`; not of type `recovery` → `400` `Wrong challenge type`.
   A consumed challenge passes here, so the locked step can recognise a
   repeat.
6. Session-refused account → `403` wrong account; login switch closed for
   the account → `503` `logins_closed` (see Login controls).
7. `signature.pubkey` is not the account's verified wallet key → `400`
   `{ "error": "Invalid recovery signature" }`. `newSparkPubkey` is that key
   → **Response** `409`
   `{ "error": "Wallet key is already in use", "code": "recovery_key_in_use" }`.
8. The attestation does not verify for the challenge → `400`
   `{ "error": "Invalid passkey" }`. The signature does not verify → `400`
   `Invalid recovery signature`.
9. One locked step under the account row: the account must still hold that
   key verified and not be session-refused, else `400`
   `Invalid recovery signature`; the challenge must be the account's and
   inside `CHALLENGE_TTL_MS`, else `400` `Challenge already used`; a consumed
   challenge is a repeat only when the account's pending recovery has the
   same credential id and new key, else `400` `Challenge already used`; any
   other pending recovery of the account → **Response** `409`
   `{ "error": "A recovery is already pending" }` (a forwarded one is never
   replaced); a new key that is any account's wallet key, a previous wallet's
   key, or another pending recovery's new key → `409`
   `Wallet key is already in use` with `"code": "recovery_key_in_use"`, the
   same body as step 7; a credential id that is a stored passkey
   or another pending recovery's → `400` `Invalid passkey`. Then it consumes
   the challenge and stores the pending recovery.

A store throw, including the unique violation of a parallel finish of
another account → **Response** `503`
`{ "error": "Lightning address service is unavailable" }`.

**Response** `200` `{ "status": "pending" }`. It mints no session, and the
account does not change until the address transfer commits
(`POST /lnurlpay/:pubkey/transfer`). A repeat of the finish that stored the
pending recovery, with the same challenge, credential id and new wallet key,
answers 200 again and changes nothing; any other use of a consumed challenge
is refused (`Challenge already used`). Logs `auth.passkey.recovery.finish`
`{ accountId }` when it stores. Every refusal except 429 and the build-check
403 logs `auth.passkey.recovery.fail` with `stage: "finish"`, the account id
once known, and the challenge id only when it is 64 lowercase hex; never the
keys, the signature, the credential, or the body.

**Storage.** `pending_recovery` (`docs/schema/pending_recovery.sql`, see
`POST /lnurlpay/:pubkey/transfer`). A pending recovery that was not
forwarded counts as absent once it is older than `CHALLENGE_TTL_MS`; a
forwarded one never expires.

### `GET /me`

Returns the account bound to the bearer session.

Missing or invalid bearer → **Response** `401`:

```json
{ "error": "Unauthorized" }
```

An account with `sessionRefused` and a still-valid minted token → **Response** `403`:

```json
{ "error": "You signed in with the wrong account. Please try again with the correct account." }
```

**Response** `200`:

```json
{
  "id": "<uuid>",
  "linkingKey": "<hex>",
  "role": "basis",
  "name": null,
  "username": null,
  "location": null,
  "lightningAddress": null,
  "lightningAddressVerified": false,
  "forumLawsDismissed": false,
  "viewKey": "<64-hex>",
  "createdAt": 0,
  "rulesAgreedAt": null,
  "setup": "name",
  "missing": ["name", "username", "lightning-address", "rules"],
  "hasPosted": false,
  "aboutMe": null,
  "aboutMeHasPhoto": false,
  "aboutMessageId": null,
  "notificationLevel": "all",
  "heartSats": 1,
  "amountUnit": "btc",
  "locale": null,
  "fiat": null,
  "funding": null,
  "grantPayoutToday": { "state": "blocked", "reason": "verify" },
  "walletViewerPublicKey": "02<64-lowercase-hex>",
  "walletRequired": false,
  "walletBackupSeenAt": null,
  "walletIntroSeen": false,
  "hadExternalWallet": false,
  "sparkPubkey": null,
  "sparkWalletVerified": false,
  "passkeyCredentialId": null,
  "passkeyRenewFailed": false,
  "passkeyRenewClosed": false,
  "passkeyRenewPrfUnsupported": false,
  "socialRecoverySetUp": false
}
```

The example above is an existing member (`walletRequired: false`,
`walletBackupSeenAt: null`, `walletIntroSeen: false`, `hadExternalWallet: false`,
`sparkPubkey: null`, `sparkWalletVerified: false`).
New register/claim owner JSON has `walletRequired: true` and `setup: "name"`
when the name is unset. The recovery phrase is not a setup step and does not
change `setup` or `missing`. `sparkPubkey` / `sparkWalletVerified` are set
when the member binds a wallet (`PUT /me/wallet`) and when registration is
accepted, and `sparkPubkey` becomes the new verified key on a social recovery
commit; they are owner-only.
The Software Developer badge is the live `role` (`software_developer`); there
is no separate staff label.

About me is the profile-note text when it is a real bio, else null (auto
name-copy is not a bio, including after a display-name rename when the note
text still equals the stored profile-note `name` (Ada→Grace with text `Ada`
stays `null`)).

| Field                             | Type            | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------------------- | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                              | string          | Opaque account id                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `linkingKey`                      | string \| null  | Historical LNURL-auth linking key (hex), or `null` for passkey accounts                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `role`                            | string          | `basis`, `verified`, `director`, `moderator`, `fond`, `software_developer`, `initiator`, or `founder`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `name`                            | string \| null  | Display name, or `null` until set                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `username`                        | string \| null  | Unique LUD-16 / NIP-05 local-part (`a-z0-9-_.`, no trailing `.`, no `..`), or `null` until set. Cannot skip. Fixed once the wallet is verified.                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `location`                        | string \| null  | Free-text location set by the owner, or `null` when unset. Not unique. Not a setup step.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `lightningAddress`                | string \| null  | Receiving address: the verified in-app wallet `<username>@<host of PUBLIC_BASE_URL>`, or `null` without one (or with the LNURL server off). Name kept for app compatibility; the stored external address is never returned.                                                                                                                                                                                                                                                                                                                                                                        |
| `lightningAddressVerified`        | boolean         | `true` exactly when `lightningAddress` is set (verified wallet). Name kept for app compatibility.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `forumLawsDismissed`              | boolean         | `true` after the welcome-forum living-room laws hint was dismissed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `viewKey`                         | string          | Durable 64 lowercase hex capability secret for GET /view/:viewKey. Owner-only. Not a session.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `createdAt`                       | number          | Creation time (epoch ms)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `rulesAgreedAt`                   | number \| null  | Epoch ms of first living-room rules agreement, or `null`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `setup`                           | string \| null  | Next wizard step: `name`, `username`, `lightning-address` (the receiving-wallet step, done once the wallet is verified), `rules`, or `null` when complete. The union still includes `wallet` for older clients; the api never returns it. Skip timestamps count as done except username, which cannot be skipped. Wallet backup is not a setup step. Clients must not invent a parallel sequence.                                                                                                                                                                                                  |
| `missing`                         | string[]        | Factually unset fields (`name`, `username`, `lightning-address`, `rules`) even when skipped. Only a verified wallet clears `lightning-address`. Never includes `wallet`. Does not include `profileMessageId`.                                                                                                                                                                                                                                                                                                                                                                                      |
| hasPosted                         | boolean         | True when there is a live forum row that is not the profile note (replies still count) OR when `aboutMe` is non-null. A profile note that is only the display-name copy, a photo without bio text, a missing note, and a soft-hidden note do not count.                                                                                                                                                                                                                                                                                                                                            |
| `aboutMe`                         | string \| null  | Profile-note text when it is a real bio, else `null` (missing or soft-hidden (`deletedAt` set); auto name-copy is not a bio, including after a display-name rename when the note text still equals the stored profile-note `name` (Ada→Grace with text `Ada` stays `null`))                                                                                                                                                                                                                                                                                                                        |
| `aboutMeHasPhoto`                 | boolean         | True when the live profile note has a stored JPEG/PNG/WebP. Independent of `aboutMe` (photo-only and name-copy notes can still have a photo). Bytes are `GET /me/about/photo`. Does not expose `profileMessageId`.                                                                                                                                                                                                                                                                                                                                                                                 |
| `aboutMessageId`                  | string \| null  | Id of the stored About me note when `aboutMe` is non-null. `null` when `aboutMe` is `null` (including a name-copy note). Not a display name.                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `notificationLevel`               | string          | Owner fan-out filter: `all`, `active`, `mentions`, or `none`. `none` is none of the living-room stream, including the dedicated `@username` channel. Default `all`. Owner-only; omitted from public `GET /view/:viewKey` and member cards.                                                                                                                                                                                                                                                                                                                                                         |
| `heartSats`                       | integer         | Whole-sat amount one heart payment sends. Default `1`; valid `1`–`10000000`. Owner-only; omitted from public `GET /view/:viewKey` and member cards. `POST /me/heart-sats` sets it.                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `amountUnit`                      | string          | Owner amount-entry unit: `btc` or `fiat`. Default `btc`. Owner-only; omitted from public `GET /view/:viewKey` and member cards. The last unit the member chose on any amount field.                                                                                                                                                                                                                                                                                                                                                                                                                |
| `locale`                          | string \| null  | Owner UI language: `en`, `de`, `es`, or `fil`, or `null` when not stored yet. Owner-only; omitted from public `GET /view/:viewKey` and member cards. A stored value wins over the browser.                                                                                                                                                                                                                                                                                                                                                                                                         |
| `fiat`                            | string \| null  | Owner fiat: `CHF`, `EUR`, `USD`, or `PHP`, or `null` when not stored yet. Owner-only; omitted from public `GET /view/:viewKey` and member cards. A stored value wins over the language default.                                                                                                                                                                                                                                                                                                                                                                                                    |
| `funding`                         | object \| null  | Funding-program grant. `null` for `basis`. Otherwise always an object; no row and a withdrawn grant are both `{ status: "none", trialUtcDate: null, admittedAt: null, reviewedByName: null, dailyPayoutStoppedNotice: false }` (never `withdrawn`). A failed owner grant read is `{ status: "unknown", trialUtcDate: null, admittedAt: null, reviewedByName: null, dailyPayoutStoppedNotice: false }`; it never fabricates `none`. `dailyPayoutStoppedNotice` is true only for the six legacy daily accounts with no grant row. Admitted includes live `reviewedByName`.                           |
| `funding.shopPaymentDue`          | boolean \| null | Present inside non-`basis` `funding`. True exactly when the account is in the grant program today and its qualifying server-verified shop payments today and yesterday UTC sum to less than half its daily grant, rounded up in whole sats, and also true (fail closed, like `payoutToday`'s `shop_payment`) when no stored quote with a USD rate exists or the roster decides a skip, which wins over a failed transfer read; otherwise `null` when the transfer, roster, or stored-spot read failed or the grant read failed, because the required amount or program membership is then unknown. |
| `funding.shopPaymentSats`         | number \| null  | Present inside non-`basis` `funding`. The owner's qualifying server-verified shop payments today and yesterday UTC together, in whole sats; `null` when the account is not in the grant program today, the owner grant read failed, or the transfer read failed (a failed roster or stored-spot read leaves it set). Owner-only wallet data.                                                                                                                                                                                                                                                       |
| `funding.shopPaymentPendingSats`  | number \| null  | Present inside non-`basis` `funding`. The owner's outgoing Spark transfers to 21.gifts shops that are sent but not completed (`wallet_transfer.status` `pending`: the shop's wallet has not claimed them yet), in whole sats, over the same two UTC days and with the same shop rules as `shopPaymentSats`. Information only: they never count toward `shopPaymentRequiredSats`, `shopPaymentDue`, or `payoutToday`. `null` whenever `shopPaymentSats` is, and when only the pending read failed. Owner-only wallet data.                                                                          |
| `funding.shopPaymentRequiredSats` | number \| null  | Present inside non-`basis` `funding`. The whole sats those payments must reach: half the daily grant, rounded up, at least 1; `null` when the account is not in the grant program today, no stored BTC-USD quote with a USD rate exists, the roster decides a skip, or the grant, roster, or stored-spot read failed (a failed transfer read leaves it set). With `shopPaymentSats` it lets the grant page show what is still missing. Owner-only wallet data.                                                                                                                                     |
| `funding.payoutToday`             | object \| null  | Present inside non-`basis` `funding`. Exactly one explanation for today's daily grant: `{ state: "paid" \| "due" \| "blocked", reason }`, or `null` when a required store read failed. Paid daily and welcome gifts win first; otherwise the first missing condition is `verify`, `admission`, `wallet`, `recovery_share`, `shop_payment`, then `media_post`. A withdrawn grant is owner-visible `none`, stops at `blocked` / `admission`, and never reaches `due`. All conditions with no recorded payout are `due`; `payments_paused` is the only due reason.                                    |
| `grantPayoutToday`                | object \| null  | Compatibility field for `basis`, whose documented `funding: null` contract is unchanged. It carries the same payout object (normally `{ state: "blocked", reason: "verify" }`) for `basis` and is `null` for every other role. A recorded daily or welcome gift today still wins before the current role.                                                                                                                                                                                                                                                                                          |
| `walletViewerPublicKey`           | string \| null  | The deployment's 66-lowercase-hex read-only Spark viewer identity key that the app grants. It can never move funds. Null when viewer initialization was unavailable.                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `walletRequired`                  | boolean         | True when a seed-bearing passkey exists (new register/claim, seed finish, or a social recovery commit through `POST /lnurlpay/:pubkey/transfer` or a settling lookup). Default false does not mean a seed is present. It does not make `setup` `'wallet'`.                                                                                                                                                                                                                                                                                                                                         |
| `walletBackupSeenAt`              | number \| null  | Epoch ms recorded after an existing member activates a passkey that can show a recovery phrase, so the app can offer Show recovery phrase next time instead of Activate. Not a confirmation. Not a seed check; it does not decide whether a seed exists. Null when that has not been recorded.                                                                                                                                                                                                                                                                                                     |
| `walletIntroSeen`                 | boolean         | `false` for every account until `POST /me/wallet-intro-seen`, then `true` for good (no reset; a later account write does not clear it). Owner-only; omitted from public member cards and view profiles.                                                                                                                                                                                                                                                                                                                                                                                            |
| `hadExternalWallet`               | boolean         | `true` when the account has a stored legacy external payout address (`account.lightning_address`, kept as data). Read-only; no route sets it. Owner-only; omitted from public member cards and view profiles.                                                                                                                                                                                                                                                                                                                                                                                      |
| `sparkPubkey`                     | string \| null  | Identity public key of the member's wallet (66 lower-case hex), or `null` until claimed. Owner-only; omitted from public member cards and view profiles.                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `sparkWalletVerified`             | boolean         | True when `sparkPubkeyVerifiedAt` is a number (LNURL server accepted a registration signed by that key). After a social recovery commit, the new key is verified by the accepted address transfer and `sparkPubkeyVerifiedAt` keeps the first verification time. Owner-only.                                                                                                                                                                                                                                                                                                                       |
| `passkeyCredentialId`             | string \| null  | Null when `walletRequired` is not true, even if a login passkey exists. When `walletRequired` is true it is the newest credential id (`created_at` desc, `credential_id` desc with `COLLATE "C"`). Owner-only.                                                                                                                                                                                                                                                                                                                                                                                     |
| `passkeyRenewFailed`              | boolean         | True only when that account has a failed renew row whose `acknowledged_at` is null. Owner-only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `passkeyRenewClosed`              | boolean         | True only when `walletRequired` is not true and a failed renew row has non-null `acknowledged_at`. A later seed (`walletRequired` true) is not closed. While this is true the account still has no seed. Owner-only.                                                                                                                                                                                                                                                                                                                                                                               |
| `passkeyRenewPrfUnsupported`      | boolean         | True only when the newest unacknowledged failed renew row has error name `prfUnsupported`. Owner-only. False when that row is absent, acknowledged, or a different error.                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `socialRecoverySetUp`             | boolean         | True when the api holds a 21.gifts recovery share for the account's current verified wallet (`sparkPubkey` with `sparkWalletVerified`; `PUT /me/recovery-share`). A share of a previous wallet does not count. No grant or date check. Owner-only.                                                                                                                                                                                                                                                                                                                                                 |

`payoutToday` is computed for the current UTC day from the same durable facts
as the payout paths. A recorded `daily` gift to this member today is
`{ state: "paid", reason: null }`; if there is no daily gift but a `welcome`
gift was recorded today, it is `{ state: "paid", reason: "welcome" }` only for
an exactly `verified` non-platform welcome recipient. For every other role and
the platform account it is `{ state: "paid", reason: null }`: the row still
replaces that day's daily payout. Otherwise the api stops at the first missing
condition in this order: the role must no longer be `basis`
(`verify`), the member must be in the grant program today (`admission`), the
in-app wallet must be verified (`wallet`), a recovery share must exist when
`recoveryShareRequired` applies (`recovery_share`), qualifying verified shop
payments today and yesterday must sum to at least half the daily grant rounded
up (`shop_payment`), and a live top-level photo or video post must exist today
(`media_post`). The grant USD is what `decideSpendInstruction` selects from the
live roster and effective grant status; the stored `FxSpotStore.latest()` USD
quote prices it, also while the daily roster's `paymentsEnabled` switch is
false. A roster skip or a missing/unusable stored spot fails closed at
`shop_payment`. When all six hold, no recorded payout is `due`; its reason is
`payments_paused` only when that switch is false, otherwise null. Each read is lazy. A failure
of one of these reads makes the payout field null without failing `GET /me`
and logs `funding.payout_today.failed { accountId }`. A failed grant read keeps
the non-`basis` funding object with `status: "unknown"` and all grant-derived
fields null/false as documented above; `funding.shopPaymentDue` is also null.
When only the shop-payment read fails, `funding.shopPaymentDue` is likewise
`null` because absence is unknown, never conservatively reported as true,
unless the required amount is already unknown without a stored USD quote or on
a roster skip, which stays true; `funding.shopPaymentSats` and
`funding.shopPaymentPendingSats` are then null. The pending sum is a second
read of `wallet_transfer`, at most once per request; when only it fails,
`funding.shopPaymentPendingSats` alone is null.

The long-standing contract that `funding` is null for `basis` protects the
grant record and is retained. Therefore `basis` receives the same explanation
in top-level `grantPayoutToday`; non-`basis` receives it only as
`funding.payoutToday` and has top-level `grantPayoutToday: null`.

### `GET /me/activity`

Bearer required (same session as `GET /me`). No living-room-rules gate.

Missing or invalid bearer → **Response** `401`:

```json
{ "error": "Unauthorized" }
```

Store throw → **Response** `503`:

```json
{ "error": "Gift stats are unavailable" }
```

**Response** `200` (empty series when the account has no attributed gifts):

```json
{
  "donatedSats": 0,
  "receivedSats": 0,
  "donatedOverTime": [],
  "receivedOverTime": [],
  "owedSats": 0,
  "creditSats": 0,
  "owedOverTime": [],
  "creditOverTime": [],
  "fx": {
    "quote": "BTC-USD",
    "dayBasis": "utc",
    "source": "coinbase-exchange-daily-close",
    "quotes": [{ "code": "USD", "pair": "BTC-USD", "source": "coinbase-exchange-daily-close" }]
  }
}
```

`donatedOverTime` / `receivedOverTime` reuse the `spendOverTime` day objects from `GET /gifts/stats`, including additive CHF/EUR/PHP. The stored payment-time USD/CHF/EUR/PHP is what is returned. Missing fiat is JSON `null`, never 503. Empty activity is 200 zeros with USD-only `fx.quotes` (no Coinbase / Frankfurter). Given = confirmed forum zaps this account paid on notes that are not loans, excluding both `repay:` full-share and `repayp:` partial repayment invoices, plus outbound house gifts of kind daily and welcome when isPlatform is true. Moderator stipends (kind === 'moderator') are omitted. Received = indexed zaps on authored notes that are not loans (including hidden notes and replies), plus message.sats remainder on top-level non-loan notes only (a loan note is omitted entirely, including a hidden one; gift-as-reply sats are not Received), plus house gifts of kind daily and welcome to the account's recipient handle (its username, matched only once the wallet is verified; the stored external address is not used). A loan is a note with goalRepayable === true. An unknown note (getById undefined) still counts as a donation. Forum zaps are not mixed into GET /gifts/stats.

`owedSats` is what this account still owes; `creditSats` is what others still owe this account; series are SpendDay rows only on days with a movement; `cumulativeSats` is the outstanding balance and may fall; `sats` is that day's net change; an identified credit is a payer receipt on a goalRepayable note that counts toward the plan; anonymous receipts are neither. For an early-closed frozen fiat loan, an identified payer's grant movements count only when that payer's immutable `message_credit_payer_snapshot.units` is positive. A missing snapshot row or zero units means that payer has no repayment-plan share, so its receipt sats create neither `owedSats` nor `creditSats`. A repayment movement is either a legacy full-share `message_repayment.due_sats` when that share has no canonical parts, or the exact `message_repayment_part.sats` for each settled part; the part source suppresses a duplicate legacy row for the same share. Balances are not clamped; a grant carries the oldest indexed ingest line of that receipt on the same note (the amount fixed when it was paid; a later ingest does not replace it) as USD/CHF/EUR/PHP and a repayment carries none, so each loan-series fiat field is the signed sum of the stored grant amounts for that currency, all missing on a day stays JSON null and does not clear the cumulative, and no rate book is read; loans stay out of `donatedSats` and `receivedSats`.

### `GET /me/loans`

Bearer required. The member's own loans in one call: their live repayable asks (top-level notes with `goalRepayable` true and a term, not hidden) that are still collecting or not fully repaid, newest first. A funded loan whose every share is paid is left out. Read-only; a local Sunday does not refuse it.

Success → **Response** `200`:

```json
{
  "sundayRest": false,
  "loans": [
    {
      "messageId": "<uuid>",
      "text": "first 160 characters of the note",
      "createdAt": "2026-09-20T00:00:00.000Z",
      "goalSats": 30000,
      "sats": 30000,
      "goalCurrency": "BTC",
      "goalAmount": "30000",
      "goalAmountUsd": null,
      "goalAmountChf": null,
      "goalAmountEur": null,
      "goalAmountPhp": null,
      "amountUsd": null,
      "amountChf": null,
      "amountEur": null,
      "amountPhp": null,
      "termDays": 30,
      "fundedAt": "2026-09-26T12:00:00.000Z",
      "closedAt": null,
      "maxSats": 800,
      "maxAmount": null,
      "daysDue": 12,
      "daysPaid": 11,
      "repaidSats": 11000,
      "totalSats": 30000,
      "due": {
        "payableSats": 800,
        "payableAmount": null,
        "payablePeople": 2,
        "waitingSats": 200,
        "waitingAmount": null,
        "waitingPeople": 1,
        "waitingShares": 1,
        "behindDays": 0,
        "lastPayment": false
      },
      "next": { "dueOn": "2026-10-09", "sats": 1000, "amount": null }
    }
  ],
  "lenderWaiting": { "shares": 0, "loans": 0, "sats": 0 }
}
```

- `text` is the first 160 characters of the note. `goalCurrency` is the ask currency (`BTC` when none is stored) and `goalAmount` the typed amount (the goal sats when none is stored). The `goalAmount*` and `amount*` keys are the stored ask snapshots and collected totals, as on the public note.
- `fundedAt` is null while the loan is still collecting; such a loan has `daysDue` 0, `daysPaid` 0, `repaidSats` 0, zero `due` counts, and `next: null`. `closedAt` is the explicit close instant or null. `maxSats` and `maxAmount` are the largest optional amount `POST /messages/:id/repayment` accepts. Funded loans walk unpaid remainders in plan order, skip givers who cannot receive, and stop before the first receivable share whose legacy, oversized, or claim-only reservation would return 409; later payable shares are not advertised. For a still-collecting loan, the maximum is the collected amount restricted to receiving givers. `maxSats` sums the separately rounded sat price of each bill that maximum would create, while `maxAmount` is the two-decimal fiat string, else null.
- `daysDue` and `daysPaid` are those of `GET /messages/:id/repayment`. One read of legacy repayments and parts supplies the plan, `repaidSats`, every open remainder, and all derived totals. `repaidSats` adds exact `message_repayment_part.sats` and only legacy full-share rows with no parts, so every payment is counted once. `totalSats` is `repaidSats` plus every unpaid remainder in sats and never combines different settlement snapshots; sats with no account are not repaid and not counted.
- `due` covers every due, unpaid share. `payable*` are the shares whose lender can receive (the ones `POST /messages/:id/repayment/due` bills), `waiting*` the shares whose lender cannot. `*People` counts distinct lenders and `waitingShares` the waiting shares. `behindDays` is the number of due days before today that still have an unpaid share that is not waiting and did not fall due before its lender's wallet was verified (the rule of `daysPaid` in `GET /messages/:id/repayment`). `lastPayment` is true when paying `payable` would finish the loan.
- `next` is the next repayment day after the due days: `dueOn` (`YYYY-MM-DD` UTC), its sats, and its amount; null when no later day remains.
- `*Amount` and `amount` are two-decimal strings in the loan's currency for a fiat loan, else `null`. For a fiat loan the not-yet-invoiced units within `totalSats`, `payableSats`, `waitingSats`, and `next.sats` are priced from the current stored `FxSpotQuote`, read once per request for every loan, and are `null` without that currency rate. Open invoices and settled parts keep their stored sats.
- `sundayRest` is true when the device `Time-Zone` names a zone that is in Sunday: the existing rule, under which repayments are refused today.
- `lenderWaiting` is the caller's side as a lender. While the caller cannot receive (no verified wallet), `shares` counts the due, unpaid shares owed to the caller on every live funded loan the caller gave to (found through the caller's in-app invoices, counted only when the caller is one of its givers), `loans` the loans they belong to, and `sats` their sum in sats (a fiat share priced like `waitingSats`; `null` when one has no rate). All zero when the caller can receive.

Missing/invalid bearer → **Response** `401` `{ "error": "Unauthorized" }`.
A loan whose debt cannot be computed (one of the caller's, or one the caller gave to) → **503** `{ "error": "Ask amount is unavailable" }`. A missing or unreadable spot leaves only the affected sat fields null.
Store failure → **503** `{ "error": "Messages are unavailable" }` (logs `me.loans.failed`).

### `GET /loans/open`

No session. Public JSON array of open loans. A loan is listed when its credit note is repayable, not deleted, has a term, is fully funded (`goalFundedAt` set), has an account id, and its repayment plan is not fully paid. The account-id filter matches `listFundedCredits` (`account_id` is not null). Notes still collecting, fully repaid loans, deleted notes, and notes with no account id are omitted.

The app contract is `GET /loans/open` → a JSON array of `{ messageId, accountId, name, currency, outstanding, overdue }`.

Success → **Response** `200`:

```json
[
  {
    "messageId": "<uuid>",
    "accountId": "<account id>",
    "name": "Ada",
    "currency": "CHF",
    "outstanding": "1.50",
    "overdue": false
  }
]
```

`name` is the borrower's current public display name. `currency` is the fiat goal currency, or `BTC` for a bitcoin loan. `outstanding` is the plan total minus what is paid, in that currency: a two-decimal string for fiat and a number of sats for bitcoin, the same units as `GET /messages/:id/repayment`. `overdue` is true when an unpaid share is due before the current UTC day. A share due today is not overdue. Due days follow `repaymentDueDate`, including the earliest start of 2026-11-28 that applies to every plan. Rows are ordered with overdue loans first, then by currency code, then by outstanding amount descending, then by `messageId`. The array has no giver list, note text, or sat breakdown.

An empty list is **200** `[]`. A loan whose debt cannot be computed is **503** `{ "error": "Ask amount is unavailable" }` for the whole list. Store failure is **503** `{ "error": "Messages are unavailable" }` (logs `loans.open.failed`). Sunday does not refuse this read.

### `POST /me/wallet-backup-seen`

Bearer required. Records that this account can show a recovery phrase. Not a confirmation and not a setup step. Empty body. Does not change `walletRequired`.

Missing/invalid bearer → **Response** `401` `{ "error": "Unauthorized" }`.

Success → **Response** `200` with the owner JSON (same shape as `GET /me`).
The first successful POST sets `walletBackupSeenAt` to the server clock
(epoch ms). Later POSTs return the original timestamp unchanged
(idempotent; no second write). Logs `account.wallet.backup_seen` with
`{ accountId }` only. Never stores or logs a mnemonic or PRF output.

### `POST /me/passkey-renew/report`

Bearer required. Client report of a passkey renew attempt. Accepts only
`failed` or `cancelled` (`succeeded` is 400). Stores a renew row (server
generates `id` and `createdAt`; User-Agent from the header). Does not
change the account row. Before the length cap, a phrase of 12 or more
whitespace-separated tokens, or a run of 64 or more token characters, is
stored as `[redacted]` on error name (80), error code (80), message (500),
and user agent (300). Optional debug fields are public authenticator facts
only: `authenticatorAttachment` (`platform` or `cross-platform`),
`transports` and `extensions` (allowlisted names; anything else is dropped),
`aaguid` (32 hex, or a hyphenated UUID of those bytes), `prfEnabled` /
`prfPresent` / `residentKey` / `hmacSecret` booleans, `authenticatorFlags`
(WebAuthn flags byte 0–255: UP 0x01, UV 0x04, BE 0x08, BS 0x10, AT 0x40,
ED 0x80), `publicKeyAlgorithm` (COSE integer from -65536 to 65535),
`credProtect` (allowlisted policy name, or numeric code 1–3), and
`clientCapabilities` (sorted names of browser capabilities that were true).
A value that is not in that set is stored as null and does not reject the
row. Credential id, attestation, challenge, and PRF output are not accepted.
Returns owner JSON loaded after the insert,
including `passkeyRenewFailed`, `passkeyRenewClosed`, and
`passkeyRenewPrfUnsupported` (true only when the newest unacknowledged
failed row is `prfUnsupported`). A seed that landed during the request is
not closed. `passkeyRenewClosed` is true only while `walletRequired` is false.

Missing/invalid bearer → **Response** `401` `{ "error": "Unauthorized" }`.

Invalid JSON, unknown keys, or a body that fails the strict schema
(including `outcome: "succeeded"`) → **Response** `400`.

Success → **Response** `200` with the owner JSON (same shape as `GET /me`).

### `POST /me/passkey-renew/ack`

Bearer required. Empty body is fine. Acknowledges failed unacknowledged
renew rows only. Does not change the account row. Returns owner JSON
loaded after the acknowledgement, including `passkeyRenewFailed`,
`passkeyRenewClosed`, and `passkeyRenewPrfUnsupported` (true only when
the newest unacknowledged failed row is `prfUnsupported`). A seed that landed during the request is not closed.
`passkeyRenewClosed` is true only while `walletRequired` is false.

Missing/invalid bearer → **Response** `401` `{ "error": "Unauthorized" }`.

Success → **Response** `200` with the owner JSON (same shape as `GET /me`).

### `POST /me/setup/skip`

Skip a skippable wizard step. Body:

```json
{ "step": "name" }
```

or `{ "step": "lightning-address" }`. Still only `name` or `lightning-address`.
Sets the matching skip timestamp to now; does not clear `name` or the
wallet. `lightning-address` is the receiving-wallet step (token kept for app
compatibility). `step: "wallet"` is **400** with the same copy as an
invalid step: `{ "error": "Expected a JSON body with step \"name\" or \"lightning-address\"" }`.
`step: "rules"` and unknown steps are the same **400**. Success → **200**
owner JSON.

### `GET /members/:accountId`

Bearer required. `:accountId` must be a UUID. After auth,
`requireAction(caller, 'forum.read')` — missing rules → **409**
`{ "error": "missing_requirements", "missing": ["rules"] }`. Unknown id →
**404**. Store throw → **503** `{ "error": "Messages are unavailable" }`.
Success → live `id` / `name` / `username` (`string | null` LUD-16 / NIP-05
local-part) / `location` / `role` / `lightningAddress` (the receiving
address: verified wallet, or `null`) / ISO
`createdAt` plus `profileMessage` (`serializeMessage` with `accountId` /
`replyCount`, or `null`), derived `aboutMe` (profile-note text when it
is a real bio, else `null` when the profile note is missing or
soft-hidden via `deletedAt` (same as `profileMessage`); auto name-copy
is not a bio, including after a display-name rename when the note text
still equals the stored profile-note `name` (Ada→Grace with text `Ada`
stays `null`); keep `profileMessage`), `aboutMeHasPhoto` (true when the
live profile note has a stored photo; false when `profileMessage` is
`null`), uncapped live `postCount` / `replyCount` from `countByAccount`
(not the latest-200 window), `trust` (`verifiedBy` / `proposedBy` /
`confirmedBy` / `appointedBy`, each `{ id, name }` or `null`), and
`fundingReviewedAt` (`grant.admittedAt` when the effective grant is
admitted, else `null`) and `fundingReviewedByName` (the live display name
of `decidedBy` when that time is set and the trimmed name is non-empty,
otherwise `null`). The Software Developer badge is the live `role`; there is no separate staff
label. Default
`trust` is all-null when no stored edges exist. Never `viewKey` /
`eventId`. Uncapped `shopCount` from `countShopsByAccount` is always present,
including 0, and is not derived from the capped shop list. A live top-level
`#21GiftsShop` note belongs to its assigned `shopAccount.id` when set and
otherwise to its author account; a shop assigned to someone else does not
belong to the author. Uncapped `creditCount` from `countCreditsByAccount` is
always present, including 0, and is not derived from the capped credit list.
A live top-level note with `goalRepayable === true` belongs to its author
account, not a shop assignment and not a hashtag; funded, unfunded, and
still-live repaid notes all count; deleted notes and replies do not. Never
pending/trial/rejected/withdrawn on the member card.

### `GET /members/:accountId/posts`

Bearer required. Same 401 / 409 / 404 / 503 as `GET /members/:accountId`
(`members.posts.failed` on 503). Live-only top-level notes by the member,
newest-first, capped at 200. Body `{ "messages": [...] }` via
`serializeMessage` like signed-in `GET /messages` (`accountId`,
`replyCount`, `payable` when a non-empty `eventId` and a receiving address are set,
`authorCanReceive` (true when the author has a receiving address, signed or not);
optional `goalSats` omitted when unset, optional `goalRepayable: true` when
the stored column is true (omitted when null; never false), optional
`goalFundedAt` as an ISO-8601 string when `goal_funded_at` is set (omitted
otherwise), optional
`goalClosedAt` as an ISO-8601 string when `goal_closed_at` is set (omitted
otherwise), optional `goalTermDays` when the stored column is not null
(omitted when null), and when
`goalCurrency` is stored also `goalCurrency`, `goalAmount`, and the four
`goalAmount*` snapshots — a snapshot may be null, a legacy row omits those
keys).
Omits `parentId`. Replies by that member are not listed.

### `GET /members/:accountId/shops`

Bearer required. Same 401 / 409 / 404 / 503 as `GET /members/:accountId`
(`members.shops.failed` on 503). Lists only live top-level `#21GiftsShop`
notes owned by the member under the assigned-shop rule described above,
newest-first (`createdAt` desc, `id` desc), capped at 200. Body
`{ "messages": [...] }` uses the same `serializeMessage` shape as the posts
route, including `accountId`, attributed `replyCount`, `payable` when a
non-empty `eventId` and a non-blank Lightning Address are set, and
`authorCanReceive` (true when the author has a receiving address, signed or not); it omits
`parentId`.

### `GET /members/:accountId/credits`

Bearer required. Same 401 / 409 / 404 / 503 as `GET /members/:accountId`
(`members.credits.failed` on 503). Lists only live top-level credit notes
owned by the member as author (`goalRepayable` exactly true; no shop
assignment, no hashtag), newest-first (`createdAt` desc, `id` desc),
capped at 200. Funded, unfunded, and still-live repaid notes all count;
deleted notes and replies do not. Body `{ "messages": [...] }` uses the
same `serializeMessage` shape as the posts route, including `accountId`,
attributed `replyCount`, `payable` when a non-empty `eventId` and a
non-blank Lightning Address are set, and `authorCanReceive` (true when the author has a receiving address, signed or not); it omits `parentId`.

### `GET /members/:accountId/replies`

Bearer required. Same 401 / 409 / 404 / 503 as `GET /members/:accountId`
(`members.replies.failed` on 503). Live-only replies by the member,
newest-first, capped at 200. Body `{ "messages": [...] }` via
`serializeMessage` with `payable` when a non-empty `eventId` and a receiving address are set, `authorCanReceive` (true when the author has a receiving address, signed or not), `accountId`, and optional
`parentId` when set; omits `replyCount`. Replies never include `goalSats`,
`goalRepayable`, or `goalTermDays`.
Top-level notes by that member are not listed.

### `GET /members/:accountId/activity`

A session has the same auth and 401 / 409 / 404 as `GET /members/:accountId`.
An operator token skips the session and `forum.read` gate; 404 still
applies. Success is the
same JSON as `GET /me/activity` for **that** member, including loan series that
sum stored grant fiat and leave a missing currency null. 503 `{ "error": "Gift
stats are unavailable" }` when the gift store throws.

Operator access: an operator key token as Bearer returns the same body without a session or role check. A bearer that is not a valid key token falls through to the session rules above.

### `GET /mentions`

Signed-in suggestions for `@` in a forum post or reply. Bearer session with `forum.read`.
Missing or invalid Bearer → **Response** `401` `{ "error": "Unauthorized" }`.
`forum.read` not yet allowed → **Response** `409` `{ "error": "missing_requirements", "missing": [...] }`.

Query `q` is optional. Omitted, empty, or whitespace, including a lone `@`
after trim, is the first page. Otherwise trim, strip one leading `@`, and
lowercase. The result must match `^[a-z0-9][a-z0-9._-]{0,31}$`. Anything else
→ **Response** `400` `{ "error": "Invalid query" }`.

A valid token matches the start of the stored username, the start of a
username segment split on `.` `_` `-`, the start of the trimmed display
name, or a display-name word split on space, `.`, `_`, or `-`. A token
that itself contains `.`, `_`, or `-` matches only a whole-string start.
Comparison is lowercase. `_` is a literal separator, not a wildcard.

**Response** `200`:

```json
{ "accounts": [{ "id": "…", "username": "ada", "name": "Ada" }] }
```

At most 20 rows, ordered by `lower(trim(username))` then `id`. Blank
usernames are skipped. `name` is the trimmed display name, or the stored
username when that name is blank. Does not store `@username` marks.

### `GET /accounts/by-username/:username`

Exact account lookup. Bearer session with `forum.read`.
Missing or invalid Bearer → **Response** `401` `{ "error": "Unauthorized" }`.
`forum.read` not yet allowed → **Response** `409` `{ "error": "missing_requirements", "missing": [...] }`.

`:username` is trimmed and lowercased. It must match `^[a-z0-9][a-z0-9._-]{0,31}$`
and must not be `_`. Anything else → **Response** `400` `{ "error": "Username is not valid" }`.

**Response** `200`:

```json
{ "id": "…", "username": "Ada", "name": "Ada Lovelace" }
```

`username` is the stored string. `name` is the stored display name, including
`null`. No other fields. No row, or a stored username that is not a non-empty
string → **Response** `404` `{ "error": "No account with that username" }`.

### `GET /trust-chain`

Stored trust graph. Bearer session required (any role, including basis).
Missing or invalid Bearer → **Response** `401`:

```json
{ "error": "Unauthorized" }
```

Bare `GET /trust-chain` returns
**founder seeds only** (`edges` empty) so a large chain is not dumped on
first paint. `GET /trust-chain?around=<id>` returns that chain member plus
one hop of **stored** public edges with at most one incoming edge per
subject: the oldest eligible sibling (`createdAt` then `id`), skipping a
non-chain oldest sibling so a later displayable contact can show. Eligible:
`verify`, `moderator_appoint`, and `moderator_propose` only when the live
subject is at least a moderator; `moderator_confirm` and `moderator_reject`
never. Later appoint,
confirm, or propose do not replace an earlier eligible contact. A pending
propose (subject still `verified`) stays private and is not a hop neighbor.
Neighborhood must consider all stored edges for each subject, not only
edges that touch `around`. Nodes are accounts at least verified (never
`basis`).
No synthetic or inferred edges. Lightning addresses, view keys, and
linking keys are omitted. Omitting `around` (or empty) is founder seeds.
A supplied `around` that is not a uuid (including Postgres `22P02`),
unknown, or `basis` → **404** `{ "error": "Not found" }`. Unauthenticated
`around` is 401, not 404.

Store throw → **Response** `503`:

```json
{ "error": "Trust chain is unavailable" }
```

Logged as `trust.chain.failed`.

**Response** `200` bare GET (or empty `around`; empty arrays when none):

```json
{
  "nodes": [{ "id": "<uuid>", "name": "Cyrill", "role": "founder" }],
  "edges": []
}
```

**Response** `200` `?around=<id>` (one hop of stored public edges; empty `edges` when the member has none):

```json
{
  "nodes": [
    { "id": "<uuid>", "name": "Cyrill", "role": "founder" },
    { "id": "<uuid>", "name": "Ada", "role": "verified" }
  ],
  "edges": [{ "from": "<actor-uuid>", "to": "<subject-uuid>", "kind": "verify" }]
}
```

### `GET /trust/proposals`

Staff pending-moderator queue. Bearer **session** required (moderator),
or an operator token (below). No `forum.read` /
rules gate — a moderator without rules agreement is still **200**.

Operator access: an operator key token as Bearer returns the same body without a session or role check. A bearer that is not a valid key token falls through to the session rules above.

Lists pending proposals: the latest `moderator_propose` / `moderator_reject`
edge is `moderator_propose`, the live subject is still `verified`, and
there is no `moderator_confirm` or `moderator_appoint`. Missing
subjects are omitted. Oldest `createdAt` first, then propose-edge `id`
(FIFO). JSON `{ "proposals": [ … ] }` including an empty list. Each item
is `{ id, subject: { id, name, role: "verified" }, proposedBy: { id, name },
createdAt }` with the propose-edge `id` and ISO-8601 `createdAt`. A missing actor is
`{ id, name: null }`. `GET /trust-chain` still omits a pending
`moderator_propose`. Once the subject is at least a moderator, that propose is
eligible as the public incoming edge only when it is the oldest eligible
sibling (`createdAt` then `id`).

Missing/invalid/expired bearer → **Response** `401`:

```json
{ "error": "Unauthorized" }
```

Live role is not at least moderator → **Response** `403`:

```json
{ "error": "Forbidden" }
```

Store or project throw → **Response** `503`:

```json
{ "error": "Trust chain is unavailable" }
```

Success (including an empty list) → **Response** `200`:

```json
{
  "proposals": [
    {
      "id": "<propose-edge-uuid>",
      "subject": { "id": "<uuid>", "name": "Ada", "role": "verified" },
      "proposedBy": { "id": "<uuid>", "name": "Mod" },
      "createdAt": "2026-09-16T00:00:00.000Z"
    }
  ]
}
```

On success the process logs `trust.proposals.listed` with `{ count }`
only. On throw it logs `trust.proposals.failed`.

### `POST /trust/verify`

Bearer session. Body `{ "accountId": "<uuid>", "confirmedName": "<string>" }`. Caller must be at least
`moderator`. Inserts a `verify` edge from the caller to the subject,
then sets `account.role` to `verified`. `verified` is a real-life
confirmation (forum badge), not a verified wallet.

Missing/invalid bearer → **401** `{ "error": "Unauthorized" }`.
Caller not staff → **403** `{ "error": "Forbidden" }`.
Body is not JSON with an `accountId` string → **400**
`{ "error": "Expected a JSON body with an \"accountId\" string" }`.
Body is not JSON with a `confirmedName` string → **400**
`{ "error": "Expected a JSON body with a \"confirmedName\" string" }`.
`accountId` is not a UUID or the subject is missing → **404**
`{ "error": "Not found" }`.
Subject is the caller, a verify edge belongs to someone else, or the
subject is ineligible (`role` is not `basis`, except the caller-owned
retry below) → **409** `{ "error": "Conflict" }`.
Stored `name` is null or empty after trim, or `confirmedName` is not
exactly the stored name, including on the idempotent path → **409**
`{ "error": "Conflict" }`.
Unexpected store throw → **503** `{ "error": "Trust chain is unavailable" }`
logged as `trust.write.failed`.

The `confirmedName` check applies only to verify; the other staff POSTs
still take `{ "accountId" }` and the original accountId 400 sentence.

Idempotent **200** when the existing verify edge's actor is the caller and
the subject is already `verified` (no second insert). If that caller-owned
edge exists and the subject is still `basis`, completes the role write and
returns **200**. After a **200** that leaves the subject exactly `verified`
(new edge, completed role write, or this idempotent repeat), the subject is
welcome-pinged only when it is non-platform and a live top-level photo or
video exists, including About me. An account without a receiving address (no verified wallet, or the
LNURL server off), or one that already has the welcome gift (once per
account, as for `POST /messages`), is not pinged. Omitted messages or spend
ping skips that ping. A ping failure still returns **200**.

Otherwise insert the edge then update role, log `trust.verified`
`{ subjectId, actorId }`.

**Response** `200`:

```json
{ "id": "<uuid>", "name": "Ada", "role": "verified" }
```

### `POST /trust/propose-moderator`

Bearer session. Body `{ "accountId": "<uuid>" }`. Staff only. Subject role
must be `verified`, not self. **409** when currently pending (latest
propose/reject is propose) or any `moderator_confirm` / `moderator_appoint`
exists, when the subject is not `verified`, or when after insert this row
is not the oldest open propose (the insert is deleted; remaining pending is
then best-effort cleared and fan-out for that propose-edge id, failure stays
**409**; empty open after a concurrent reject is the same **409**). When this
insert is the oldest open propose and extras exist, delete newer extra
proposes and still **200**. **200** inserts a **new**
`moderator_propose` after a reject (history kept; old propose/reject rows
are not deleted). Role is unchanged. Logs `trust.moderator_proposed`.
After **200**, delete `moderator_proposal` rows with
`replyId === subject.id`, then wrap `notifyModeratorProposed` (in-app
`moderator_proposal` plus Web Push to other staff). Then re-list: if
pending is empty or the pending propose-edge `id` is not this insert,
delete those rows again; if a different propose is pending, fan out for
that actor only when a second re-list still shows that same id, and
delete the rows if a re-list after that fan-out no longer matches.
HTTP still **200** if notify (or the purge) fails.
Same 401/403/404/409/503 shapes as `POST /trust/verify`. **400**
`{ "error": "Expected a JSON body with an \"accountId\" string" }`.
**200** `{ id, name, role }` (role unchanged).

### `POST /trust/confirm-moderator`

Bearer session. Body `{ "accountId": "<uuid>" }`. Staff only. A pending
proposal must exist (latest propose/reject is propose); the caller id must
not equal that latest proposer's actor id (independent second staff member).
Subject must still be `verified`. Inserts `moderator_confirm` then re-lists:
if the pending propose-edge `id` from `pendingModeratorProposals`
(ignoring this confirm insert) is no longer the same, or that id is not
also the oldest open propose (an older open propose is still present), delete
that confirm and **409** without promoting. Otherwise sets
role to `moderator`, logs `trust.moderator_confirmed`. If the caller
already stored `moderator_confirm` and the subject is still `verified`,
completes the role write and returns **200**. If the caller already stored
that edge and the subject is at least a moderator (`roleAtLeast(subject.role,
'moderator')`, including `software_developer`, `fond`, `initiator`, and
`founder`), returns **200** with the stored role unchanged; a founder subject
with the caller-owned confirm edge therefore stays `founder`. A `director` is
not at that rank and not `verified`, so a confirm on a director is **409** with
or without that edge and the role stays `director`. Without that
edge, a new grant still requires a `verified` subject. Same
401/403/404/409/503 JSON shapes (409 when a confirm
edge belongs to someone else). **400**
`{ "error": "Expected a JSON body with an \"accountId\" string" }`.
A new grant returns **200**
`{ id, name, role }` with `role: "moderator"`. An idempotent **200**
returns the stored role. After a 200 that leaves the subject at least at the
moderator rank (new grant and idempotent same-actor 200), the api deletes
`moderator_proposal` rows with
`replyId === subject.id`, then notifies the subject only
(`moderator_appointed`, Web Push url `/welcome`). Notify failure does not
fail the POST.

### `POST /trust/reject-moderator`

Bearer session. Same auth as `POST /trust/propose-moderator` (staff,
moderator+). Body `{ "accountId": "<uuid>" }`. **409** self / not pending
(latest propose/reject is not propose, or any confirm/appoint) /
`role !== verified`. The original proposer **may** reject. Inserts
append-only `moderator_reject` then re-lists: if a concurrent confirm or
appoint already closed the grant, or the pending propose-edge `id` is still
the same (this reject lost the same-ms id tie), delete that reject and
**409**. If a newer propose already reopened the queue (including a
same-actor same-ms re-propose with a different edge `id`), **200** keeps
the reject in history and does not drop `moderator_proposal` rows. Role stays
`verified`. Logs
`trust.moderator_rejected` `{ subjectId, actorId }`. When pending is empty
after insert, re-lists once more and deletes `moderator_proposal` rows with
`replyId === subject.id` only if pending is still empty; if a re-list after
that delete shows a new pending propose, fan out for that actor and
re-list again so a concurrent close drops those rows. No notify
for the reject itself. Same 401/403/404/409/503 JSON shapes as
`POST /trust/verify`. **400**
`{ "error": "Expected a JSON body with an \"accountId\" string" }`.
**200** `{ id, name, role }` (role unchanged).

### `POST /trust/appoint-moderator`

Bearer session. Body `{ "accountId": "<uuid>" }`. Caller must be `founder`
(moderators → **403**). Subject must not be self, not `founder`, and not
already at least a director (`roleAtLeast(subject.role, 'director')`);
subject may be `basis` or `verified`. Inserts
`moderator_appoint` then sets role to `moderator`, logs
`trust.moderator_appointed`. If the caller already stored `moderator_appoint`
and the subject is at least a moderator (`roleAtLeast(subject.role,
'moderator')`, including `software_developer`, `fond`, and `initiator`),
returns **200** with the stored role unchanged. If that edge exists and the
subject is a `director`, returns **409** and the role stays `director` (only
the operator sets or clears it). If that edge exists and the
subject is below director, completes the role write and returns **200**. A
subject already at least a director with no caller-owned appoint edge is
**409** (a founder subject is always **409** and stays `founder`).
Same 401/403/404/409/503 shapes as `POST /trust/verify` (403
when the caller is not a founder). **400**
`{ "error": "Expected a JSON body with an \"accountId\" string" }`.
A new grant returns **200**
`{ id, name, role }` with `role: "moderator"`. An idempotent **200**
returns the stored role. After a 200 that leaves the subject at least at the
moderator rank (new grant and idempotent same-actor 200), the api deletes
`moderator_proposal` rows for the subject
(`deleteByTypeAndReplyId`) then notifies the subject only
(`moderator_appointed`, Web Push url `/welcome`). Notify failure does
not fail the POST.

### `POST /funding/apply`

Bearer session. Role `basis` → **403** `{ "error": "Forbidden" }`.
Applications are open to `verified` and above; the grant program has
no application pause since round 1 (UTC 2026-10-16). Apply requires a
filled About me (real bio, not empty/name-only), an About me photo, and a
non-empty location, checked in that order: missing About me → **400**
`{ "error": "About me is required" }`; missing photo → **400**
`{ "error": "About me photo is required" }`; missing location → **400**
`{ "error": "Location is required" }`. Effective status `none`,
`rejected`, or `withdrawn` upserts `pending` (`appliedAt` now; trial/admitted/decided
cleared). A member who withdrew applies like anyone else: no priority and
no reserved place. `pending` / `trial` / `admitted`, or a pending write that
matches no row, → **409** `{ "error": "Conflict" }`. **200**
`{ "funding": OwnerFundingJson }` logs `funding.applied` `{ accountId }`.
Store throw → **503** `{ "error": "Funding is unavailable" }`
(`funding.write.failed`). Missing session → **401**
`{ "error": "Unauthorized" }`.

### `GET /funding/applications`

Staff Bearer (moderator). Lists effective **pending** grants
oldest `appliedAt` first (expired trials included after lazy persist). A
withdrawn grant is not pending and is not listed.
JSON `{ "applications": [ { accountId, name, role, appliedAt } ] }`.
Logs `funding.applications.listed`. Same 401/403/503 shapes as
`GET /trust/proposals` with `{ "error": "Funding is unavailable" }`.

Operator access: an operator key token as Bearer returns the same body without a session or role check. A bearer that is not a valid key token falls through to the session rules above.

### `GET /funding/applications/:accountId`

Staff Bearer. **404** when the id is not a UUID, the account is missing,
or there is no grant. **200** `{ account: { id, name, role, lightningAddress },
grant: { status, appliedAt, trialUtcDate, admittedAt, decidedAt },
messages }` with **effective** grant status and the same video-drop as
member posts (`MESSAGE_LIST_LIMIT`, `serializeMessage`). The status is one of
`pending`, `trial`, `admitted`, `rejected`, or `withdrawn`: staff see that a
member left the program on their own (`decidedAt` is the withdrawal time).
`account.lightningAddress` is the receiving address (verified wallet) or
`null`.

Operator access: an operator key token as Bearer returns the same body without a session or role check. A bearer that is not a valid key token falls through to the session rules above.

### `POST /funding/trial`

Staff Bearer. Body `{ "accountId" }`. Target must be effective pending,
not self, not `basis`. Sets `trial`, `trialUtcDate` = today UTC,
`decidedAt`/`decidedBy` now. **200** `{ id, name, role, funding }`.
Self / ineligible (including a withdrawn grant) → **409**. Same 401/403/400/404/503 as
`POST /trust/verify` with Funding-unavailable 503.

After the write, when the spend ping is configured and the member has a
receiving address, the api pings spend for the member's newest live
top-level photo or video of that UTC day (About me included), as a daily
payout. From the UTC day `RECOVERY_SHARE_REQUIRED_FROM` that ping also needs a
21.gifts recovery share for the member's current verified wallet
([docs/social-recovery.md](docs/social-recovery.md)); without one it logs
`spend.ping.skipped` / `not_eligible` and does not ping. No such post, or one
from an earlier UTC day, does not ping. A failed share, roster, stored-spot, or
shop-sum read, lookup, or ping logs `funding.daily_ping.failed` and the answer
stays **200**.

### `POST /funding/admit`

Staff Bearer. Target effective pending **or** trial, not self, not
`basis`. Sets `admitted`, `admittedAt` now, `trialUtcDate` null.
**200** same shape as trial. From effective pending it sends the same ping
as `POST /funding/trial`, including its recovery share condition; from an
active trial it does not ping.

Admission is limited per grant round. Round 1 starts UTC 2026-10-16 and
has 10 places; only grants with status `admitted` and `admittedAt` at or
after the round start count. A withdrawn grant does not count, so a place
is free again as soon as an admitted member withdraws
([`POST /funding/withdraw`](#post-fundingwithdraw)). The store counts and writes in one atomic
step (`admitWithinPlaces`: Postgres transaction with
`pg_advisory_xact_lock`, count, then the status-CAS update), so concurrent
admissions never exceed the round. A full round is **409**
`{ "error": "All grant places are taken" }`, logs `funding.admit.full`
`{ accountId, actorId }`, and leaves the grant unchanged. Applications stay
open while the round is full.

### `GET /funding/places`

No session. Public count of the current grant round:
`{ "round": 1, "startsAt": "2026-10-16T00:00:00.000Z", "places": 10,
"admitted": 0, "placesLeft": 10, "nextGoalShops": 20 }`. `admitted` uses
the same count as `POST /funding/admit`. `placesLeft` is never below 0.
`nextGoalShops` is the fixed goal of active shops that opens the next
round: once `qualifyingShops` from `GET /funding/goal` reaches it, the next
round opens, and that round's size is set when it opens. A store throw → **503** `{ "error": "Funding is
unavailable" }` and log `funding.places.failed`.

### `POST /funding/reject`

Staff Bearer. Target effective pending or trial, not self. Sets
`rejected` and clears trial/admitted. **200** same shape as trial. A
withdrawn grant is **409** like any other ineligible target.

### `POST /funding/withdraw`

Bearer session. The caller leaves the grant program on their own, for
example to give the place to someone else. There is no staff variant and no
`accountId`: the route acts on the caller's own grant and ignores any body.
No session → **401** `{ "error": "Unauthorized" }`. Role `basis` → **403**
`{ "error": "Forbidden" }`.

Effective status `pending`, `trial`, or `admitted` (an expired trial is
effective `pending`) stores the new status `withdrawn`: `trialUtcDate` null,
`admittedAt` null, `appliedAt` and `note` kept, `decidedAt` now, `decidedBy`
the caller's own account id. The write is a compare-and-set on the stored
status the route read (`transition`), so a staff decision that lands first
makes it miss → **409** `{ "error": "Conflict" }`, never a lost update.
Effective status `none`, `rejected`, or `withdrawn` → **409**
`{ "error": "Conflict" }` and nothing is written.

**200** `{ "funding": OwnerFundingJson }`, which for a withdrawn grant is
exactly the no-grant object (`status: "none"`, see `GET /me` `funding`).
Logs `funding.withdrawn` `{ accountId, from }` with `from` the effective
status before the write. Store throw → **503**
`{ "error": "Funding is unavailable" }` (`funding.write.failed`).

From the moment of the write the member is out of the grant program:
`inGrantProgramToday` is false, so from the grant gate day (UTC 2026-10-01,
already passed) `eligibleToday` is false too: no daily ping, no payout
invoice. An
admitted place is free at once (`GET /funding/places`). A row on the daily
payout roster is not changed; being listed lifts no payout condition, so a
listed withdrawn member is not paid. The member may apply again
(`POST /funding/apply`) without priority or a reserved place. A later
application overwrites the `withdrawn` row, but the withdrawal stays in the
append-only `db_change` log (before image with the earlier status, after
image `withdrawn` with `decided_by` and `decided_at`), which
[`GET /funding/withdrawals`](#get-fundingwithdrawals) reads. A local Sunday
does not refuse a withdrawal: the Sunday rest pauses community activity, and
leaving the program starts none.

### `GET /funding/withdrawals`

Operator only: an operator key token as Bearer, like
`GET /funding/daily-roster/links`. No session grants access: no bearer, any
other bearer, and every session including moderator and above → **401**
`{ "error": "Unauthorized" }`. Without a loaded SSH key login → **503**
`{ "error": "Debug is not configured" }`.

**200** lists every withdrawal ever made, newest first (then `accountId`
ascending), also when the member has applied again since:

```json
{
  "withdrawals": [
    {
      "accountId": "<uuid>",
      "name": "Ada",
      "withdrawnAt": 1763020800000,
      "from": "admitted",
      "admittedAt": 1762934400000,
      "reapplied": true
    }
  ]
}
```

With `DATABASE_URL` the list is read from `db_change`: `funding_grant`
UPDATE rows whose after image has status `withdrawn` and whose before image
has `pending`, `trial`, or `admitted`. `withdrawnAt` is the after image's
`decided_at` (epoch ms; the log time when that is null), `from` the stored
status before, and `admittedAt` the before image's `admitted_at` or `null`.
Without a database the in-memory store records each such write itself, so
the answer is the same. `name` is the live display name, or `null` when the
account no longer exists. `reapplied` is true when the account's current
grant exists and is no longer `withdrawn`. Logs `funding.withdrawals.listed`
`{ count }`. Store throw → **503** `{ "error": "Funding is unavailable" }`
(`funding.list.failed`).

### `GET /funding/payout-days`

Staff Bearer (moderator). Seven UTC days ending today, oldest first,
and one row per person who missed a grant day, received a daily
payout, or received a welcome gift in that window, including a person
who was not entitled. Does not use the pre-2026-10-01 open gate and
does not run lazy trial expiry. JSON
`{ "days": [ "YYYY-MM-DD", … ], "rows": [ { accountId, name, days, welcome } ] }`
where each cell is `blocked`, `missed`, or `paid`, and `welcome` is
seven booleans in the same order. A day is `paid` only for
`gift.kind === "daily"`, which does not set `welcome`. A welcome gift
sets `welcome` and does not change `blocked`, `missed`, or `paid`.
Both may be true on the same UTC day. Moderator stipends, blank
handles, gifts outside the window, and other kinds do not count.
Entitlement comes from the grant alone: it does not reconstruct whether a
21.gifts recovery share was stored on a day, so a day an entitled member was
not paid for lack of a required share shows as `missed`. A withdrawn grant
entitles no day: no day from the withdrawal on is `missed`, and because the
withdrawal clears `trialUtcDate` and `admittedAt`, days before it are not
reconstructed either (as for a rejected grant), so they are `blocked` unless
a daily payout was recorded (`paid`).
Logs `funding.payouts.listed` `{ count }`.
No session → **401** `{ "error": "Unauthorized" }`. Below moderator →
**403** `{ "error": "Forbidden" }`. Store throw → **503**
`{ "error": "Funding is unavailable" }` (`funding.payouts.failed`).

Operator access: an operator key token as Bearer returns the same body without a session or role check. A bearer that is not a valid key token falls through to the session rules above.

### `GET /funding/daily-roster`

Bearer session, then at least initiator (`canEditDailyPayoutRoster`). No session → 401 `{ "error": "Unauthorized" }`. Any other role, including moderator and software developer → 403 `{ "error": "Forbidden" }` and never 503. The API roster store is always present. Success 200 is only `{ comment, paymentsEnabled, defaultAmountUsd, recipients: [{ address, amountUsd, accountId, username, name }], moderatorPaymentsEnabled, moderators: [{ address, amountUsd, accountId, username, name }] }`. `defaultAmountUsd` is always 1: the USD paid to an unlisted admitted or trial grant. Moderator rows stay out of `recipients` and are returned on `moderators`. Each row is a listed account: `accountId`, its trimmed lower-case `username` (or `null`), its trimmed `name` (or `null`), the amount, and `address`, the row's edit key: `<username>@<host of PUBLIC_BASE_URL>`, the bare username when the LNURL server is off, or the account id when the account has no username. `address` is not a payout address and does not say whether the wallet is verified. A store 400 whose `error` is exactly `Invalid comment`, `Invalid payments switch`, `Invalid address or amount`, `Address already listed`, or `Unknown address` stays 400 with that text. Any other store throw → 502 `{ "error": "Daily roster is unavailable" }`.

Operator access: an operator key token as Bearer returns the same body without a session or role check. A bearer that is not a valid key token falls through to the session rules above. The operator read logs `{ operator: true, action }` instead of an account id.

### `POST /funding/daily-roster/comment`

Same session gate (at least initiator; operator tokens do not write) and success/502 as GET. Body `{ comment: string }`. A body that is not that object, including a non-string comment → 400 `{ "error": "Invalid comment" }`. Newlines (`\n`, `\r`, `\r\n`) become spaces, then trim. Empty after trim is valid. Longer than 500 characters after that is 400 `{ "error": "Invalid comment" }` and is not cut. The stored `{ comment }` is that normalized string. The store returns any of these five exact texts unchanged: `Invalid comment`, `Invalid payments switch`, `Invalid address or amount`, `Address already listed`, `Unknown address`.

### `POST /funding/daily-roster/payments`

Same session gate (at least initiator; operator tokens do not write) and success/502 as GET. Body `{ enabled: boolean }` only. Strings, numbers, and missing fields → 400 `{ "error": "Invalid payments switch" }`. Sets `paymentsEnabled` only. Store 400 texts are the same five.

### `POST /funding/daily-roster/recipients`

Same session gate (at least initiator; operator tokens do not write) and success/502 as GET. Public body `{ accountId: string, amountUsd: number }` or `{ username: string, amountUsd: number }`; a body with both is 400 `Invalid person or amount`, and `accountId` must match `MESSAGE_ID_RE`. `amountUsd` must be a finite number; numeric strings are rejected here. Local bad body → 400 `{ "error": "Invalid person or amount" }`. The route loads the account by id or by username; the wallet does not matter, so an account without a verified wallet can be listed, and its row gets a payout address once it has one. Being listed lifts no other payout condition, such as the grant and its 21.gifts recovery share. Unknown account → 400 `{ "error": "Unknown person" }`. Store failure on that load → 502 `{ "error": "Daily roster is unavailable" }`, logged as `recipient-add`. The API store receives the account id and the amount via `addRecipient`. An account already in the bucket → 400 `{ "error": "Address already listed" }`. Store 400 texts are the same five.

### `POST /funding/daily-roster/recipients/update`

Same session gate (at least initiator; operator tokens do not write) and success/502 as GET. Body `{ username: string, amountUsd: finite number }` or `{ address: string, amountUsd: finite number }`. The row is named by `username`, or by `address` holding the editor row's edit key: `<username>@<host of PUBLIC_BASE_URL>` (any other domain names no account), a bare username, or an account id when no account has that username. A body with both is 400. The wallet does not matter. If the body is an object (not an array) whose `username` or `address` is a string but the amount fails → 400 `{ "error": "Invalid address or amount" }`. Any other local failure, including a missing key → 400 `{ "error": "Unknown address" }`. No account for the key, or the account not in the bucket → 400 `{ "error": "Unknown address" }`. The account id and amount go to `updateRecipient`. Store 400 strings are the same five.

### `POST /funding/daily-roster/recipients/delete`

Same session gate (at least initiator; operator tokens do not write) and success/502 as GET. Body `{ username: string }` or `{ address: string }`. The row is named by `username`, or by `address` holding the editor row's edit key: `<username>@<host of PUBLIC_BASE_URL>` (any other domain names no account), a bare username, or an account id when no account has that username. A body with both is 400. The wallet does not matter. Local failure, no account for the key, or the account not in the bucket → 400 `{ "error": "Unknown address" }`. The account id goes to `deleteRecipient`. Store 400 texts are the same five.

### `POST /funding/daily-roster/moderators`

Same session gate (at least initiator; operator tokens do not write) and success/502 as GET. Public body `{ accountId: string, amountUsd: number }` or `{ username: string, amountUsd: number }`; a body with both is 400 `Invalid person or amount`, and `accountId` must match `MESSAGE_ID_RE`. `amountUsd` must be a finite number; numeric strings are rejected here. Local bad body → 400 `{ "error": "Invalid person or amount" }`. The route loads the account by id or by username; the wallet does not matter, so an account without a verified wallet can be listed, and its row gets a payout address once it has one. Being listed lifts no other payout condition, such as the grant and its 21.gifts recovery share. Unknown account → 400 `{ "error": "Unknown person" }`. Store failure on that load → 502 `{ "error": "Daily roster is unavailable" }`, logged as `moderator-add`. The API store receives the account id and the amount via `addModerator`. An account already in the bucket → 400 `{ "error": "Address already listed" }`. Store 400 texts are the same five. Moderator rows stay out of `recipients`.

### `POST /funding/daily-roster/moderators/update`

Same session gate (at least initiator; operator tokens do not write) and success/502 as GET. Body `{ username: string, amountUsd: finite number }` or `{ address: string, amountUsd: finite number }`. The row is named by `username`, or by `address` holding the editor row's edit key: `<username>@<host of PUBLIC_BASE_URL>` (any other domain names no account), a bare username, or an account id when no account has that username. A body with both is 400. The wallet does not matter. If the body is an object (not an array) whose `username` or `address` is a string but the amount fails → 400 `{ "error": "Invalid address or amount" }`. Any other local failure, including a missing key → 400 `{ "error": "Unknown address" }`. No account for the key, or the account not in the bucket → 400 `{ "error": "Unknown address" }`. The account id and amount go to `updateModerator`. Store 400 strings are the same five.

### `POST /funding/daily-roster/moderators/delete`

Same session gate (at least initiator; operator tokens do not write) and success/502 as GET. Body `{ username: string }` or `{ address: string }`. The row is named by `username`, or by `address` holding the editor row's edit key: `<username>@<host of PUBLIC_BASE_URL>` (any other domain names no account), a bare username, or an account id when no account has that username. A body with both is 400. The wallet does not matter. Local failure, no account for the key, or the account not in the bucket → 400 `{ "error": "Unknown address" }`. The account id goes to `deleteModerator`. Store 400 texts are the same five.

### `POST /funding/daily-roster/moderators/payments`

Same session gate (at least initiator; operator tokens do not write) and success/502 as GET. Body `{ enabled: boolean }` only, passed to `setModeratorPaymentsEnabled`. Strings, numbers, and missing fields → 400 `{ "error": "Invalid payments switch" }`. Sets `moderatorPaymentsEnabled` only. Store 400 texts are the same five.

### `GET /funding/daily-roster/links`

Operator only: an operator key token as Bearer; anything else, including a member session → 401 `{ "error": "Unauthorized" }`. Without a loaded SSH key login → 503 `{ "error": "Debug is not configured" }`. Success 200 is the account link check of every stored roster row, linked to an account or not:

```json
{
  "rows": 22,
  "linked": 21,
  "unlinked": [{ "bucket": "daily", "address": "someone@example.com", "amountUsd": 3 }],
  "buckets": {
    "daily": { "rows": 16, "linked": 15, "totalUsd": 43, "linkedUsd": 40 },
    "moderator": { "rows": 6, "linked": 6, "totalUsd": 30, "linkedUsd": 30 }
  }
}
```

`unlinked` lists the rows without an account in `id` order (stored order on a memory boot) with their stored legacy address (or `null`) and amount; they are in no document and are never paid. `totalUsd` sums every row of the bucket, `linkedUsd` only the linked rows. Logs `funding.daily_roster` `{ operator: true, action: "links" }`. A store throw → 502 `{ "error": "Daily roster is unavailable" }` (`funding.daily_roster.failed`). Never logs an address.

### `GET /funding/goal`

Bearer session. Any signed-in role, including `basis`. An operator key token reads the same body without a session;
the body holds only counts. Missing bearer, or a bearer that is neither an
operator token nor a session, is **401** `{ "error": "Unauthorized" }`. Seven UTC days
ending on the server clock's today, oldest first. A shop is a live
top-level forum note (`parent_id` null, `deleted_at` null) whose text
has the hashtag token `21GiftsShop` (case-insensitive, not followed by
`[A-Za-z0-9_]`) and whose `shop_account_id` is set. That note counts on
a UTC day when the account currently assigned to it has at least one
`pos_charge` with `created_at` on that day, any status (`pending`,
`cancelled`, or `expired`). Distinct notes, not accounts. A note
qualifies when that account has a charge on at least 5 distinct UTC
days inside the window. Those 5 days need not be consecutive.
Duplicate note ids count once. Reassigning the account, clearing it,
removing the hashtag, or soft-deleting the note rewrites every past
day. This is not `GET /shops/activity` and not a historical usage log.
JSON `{ "days": [ { "day": "YYYY-MM-DD", "shopCount": 0 } ], "qualifyingShops": 0 }`
with exactly 7 day objects, missing days included as zero. No
Sunday-rest gate. A store throw → **503**
`{ "error": "Funding goal is unavailable" }` and log
`funding.goal.failed` with no account, note, or charge ids.

### `GET /shops/activity`

No session is required. Missing or invalid bearer is still 200 with
the same body. Thirty UTC days ending on the
server clock's today, oldest first. A shop is a live top-level forum
note (`parent_id` null, `deleted_at` null) whose text has the hashtag
token `21GiftsShop` (case-insensitive, not followed by `[A-Za-z0-9_]`)
and whose `shop_account_id` is set. That note counts on a UTC day when
the account currently assigned to it has at least one `pos_charge` with
`created_at` on that day, any status (`pending`, `paid`, `cancelled`, or
`expired`). Distinct notes, not accounts: one account on two notes
counts twice. Duplicate note ids count once. Reassigning the account,
clearing it, removing the hashtag, or soft-deleting the note rewrites
every past day. This is not a historical usage log. JSON
`{ "days": [ { "day": "YYYY-MM-DD", "shopCount": 0 } ] }` with exactly
30 objects, missing days included as zero. No Sunday-rest gate. Does
not create a BOLT11 invoice. A store throw → **503**
`{ "error": "Shop activity is unavailable" }` and log
`shops.activity.failed` with no account, note, or charge ids.

### `GET /shops/activity/shops`

Staff only: a bearer session of at least `moderator` (`requireStaff`, the
rule of the funding staff routes). A missing or invalid bearer is **401**
`{ "error": "Unauthorized" }`, a lower role **403** `{ "error": "Forbidden" }`,
both before the shop, charge, pin, identity, and account reads. A
throw while resolving the session is not mapped to 503 and is not
logged as `shops.activity.list.failed`, as on the funding staff routes.
The public `GET /shops/activity` body is
unchanged. The list holds exactly the notes that series counts (live,
top-level, the `21GiftsShop` hashtag token, a set `shop_account_id`), each
note id once, including a shop whose account never created a charge. JSON:

```json
{
  "windowDays": 30,
  "today": "YYYY-MM-DD",
  "shops": [
    {
      "noteId": "uuid",
      "name": "Shop",
      "npub": "npub1… or null",
      "accountId": "uuid",
      "username": "till or null",
      "activeDays": 0,
      "lastChargeDay": "YYYY-MM-DD or null"
    }
  ]
}
```

`activeDays` counts the UTC days of the same 30-day window ending on
`today` (inclusive) on which the currently assigned account created at
least one `pos_charge`, any status: the days on which that note counts
in `shopCount` of `GET /shops/activity`. Over the window, the
`activeDays` of all rows add up to the `shopCount` of all days. `lastChargeDay` is
the UTC day of that account's latest `pos_charge` of any status over all
time, not limited to the window, or null when it never created one.
`name` is the public shop name ([docs/shop-identity.md](docs/shop-identity.md):
the pin label when non-blank, else the first non-blank description line
cut at 80 characters, else `Shop`). `npub` is the shop identity's npub, or
null when the note has no identity. `username` is the till account's
username, or null. Order: `lastChargeDay` ascending with null first, then
`name`, then `noteId`. A throw of one of those reads → **503**
`{ "error": "Shop activity is unavailable" }` and log
`shops.activity.list.failed` with no account, note, or charge ids.

### `GET /shops`

Public directory of public shops
([docs/shop-identity.md](docs/shop-identity.md) S3). A row is returned when
`publicShop` accepts the note and `shop_identity` already holds a key
for that note. Identities that are no longer public are omitted. Newest
note first (`createdAt` descending, then `id` descending). No session; a
bearer is ignored. `place` is null when the note has no coordinates.
`address` is null unless street, house number, postal code, city and
country are all non-blank. `name` is the pin label when that label is
non-blank, otherwise the first non-blank description line (at most 80
characters), otherwise `Shop`.

### `GET /shops/:npub`

Public lookup of a shop by its NOSTR identity
([docs/shop-identity.md](docs/shop-identity.md) S3). No session; a missing
or invalid bearer gets the same answer. Registered after `/shops/activity`,
so `activity` keeps its own handler. The route takes any single path segment
and validates it inside the handler.

| Request                                  | Response                                                                                                |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| npub of a public shop                    | **200** `{ "shop": Shop }`                                                                              |
| 64 lowercase hex of a known shop pubkey  | **301** to `/shops/{npub}` (relative `Location`)                                                        |
| npub of a known shop that is not public  | **410** `{ "error": "Shop is no longer listed", "npub": "npub1…" }`                                     |
| anything else, including an unknown npub | **404** `{ "error": "Not found" }`                                                                      |
| store failure                            | **503** `{ "error": "Shops are unavailable" }`, log `shops.detail.failed`                               |
| NIP-05 entry still stale after a re-read | **503** `{ "error": "Shops are unavailable" }`, log `shops.detail.failed` with `reason: "nip05_stale"`  |
| note still changing after the photo read | **503** `{ "error": "Shops are unavailable" }`, log `shops.detail.failed` with `reason: "note_changed"` |

`Cache-Control: public, max-age=60` on 200, 301, 404 and 410;
`Cache-Control: no-store` on 503. The 410 body carries no name.

`Shop` is
`{ "npub", "messageId", "name", "description", "place": { "lat", "lng", "label", "address": { "street", "houseNumber", "postalCode", "city", "country" } } | null, "photos": [{ "url", "width", "height" }], "payUsername", "nip05", "createdAt" }`.
`name` is the public shop name, `description` the note text without the
`#21GiftsShop` token. `place` is null when the note has no finite
coordinates. When `place` is present, `lat` and `lng` are as in
`GET /messages/places` and `address` is null unless every structured part
is non-blank. `photos` are the
note's photos in note order (at most 10), from one read of the whole set
(`MessageStore.getPhotoSet`), never photo 0 of one set with the extras of
another: photo 0 is
`/messages/:id/photo.<ext>` and extra still n ≥ 1 is
`/messages/:id/photo/<n>.<ext>`, absolute from the public API base or the
path alone when no public origin is set. `n` is the index the still is
stored under, so a still that the set leaves out (an unrecognized type)
drops only its own entry and never shifts the URLs after it; an
unrecognized photo 0 leaves the list with the extras alone. `width` and `height` come from the
image header only (JPEG `SOF`, PNG `IHDR`, WebP `VP8`/`VP8L`/`VP8X`), swapped
for a JPEG with EXIF orientation 5 to 8, and are `null` when the header
cannot be read. `payUsername` is the till account's username when it has a
username and a receiving address (a verified wallet with the LNURL server
configured), otherwise `null`. `nip05` is the
shop's `local@domain` from `/.well-known/nostr.json`, or `null` when
`PUBLIC_BASE_URL` gives no NIP-05 domain. It is read from the NIP-05
directory that `/.well-known/nostr.json` and the shop kind 0 share, cached in
process for 60 s per store set. Its entry must carry the name of the note
this request read; on the first missing entry or other name the request asks
once for a forced refresh of the directory (at most one computation per 10 s
per store set) and checks again, and when it still does not match (renamed
or no longer public in between) the route reads the note again (a note
no longer public is then 410); a mismatch on the last round answers the 503 with
`reason: "nip05_stale"`. After
the photo set the route reads the note again; when its text, pin, till
account id or `deletedAt` differ from the note the answer is built from (a
rename, text or pin change while the photos were read), it goes round once
more with that re-read, and when the note still differs on that last round it
answers the 503 with `reason: "note_changed"`, so a 200 never pairs the old
name with photos set after the change. A request reads the note at most three
times, asks for at most one forced NIP-05 directory refresh and reads the
photo set at most twice
([docs/shop-identity.md](docs/shop-identity.md) S3). `createdAt` is the note's
ISO-8601 creation time.

A **public shop** is a live top-level note with the `#21GiftsShop` token and
a till account (`shop_account_id`). A pin and a structured address are
optional. A **listed shop** is a public shop whose pin and description are
complete (`shopPlaceProblem` and `shopTextProblem` both null); only that
shop is sent to the OpenCryptoPay map. A write that makes a
note a public shop for the first time (`POST /messages`,
`PATCH /messages/:id/text`, `PATCH /messages/:id/place`,
`PATCH /messages/:id/shop-account`, `PUT /me/about`,
`POST /debug/messages/:id/restore`) creates its key after the commit with the
shop KEK (`NOSTR_NSEC_KEK`; a memory boot uses a random process-ephemeral key); a failure logs `shop.nostr_key.failed` and never
fails the request. The worker backfills keys that are missing. The key
belongs to the note forever. Every store write that changes the text, pin,
till account, hide state or photos of a note with a key queues the
OpenCryptoPay outbox in the same transaction; the senders run in the
background ([docs/shop-identity.md](docs/shop-identity.md) S5).

### `GET /view/:viewKey`

Public capability URL for a read-only profile card. No auth. Not a session:
the key cannot write, cannot mint a session, and is not accepted as
`Authorization: Bearer`.

Param not matching `/^[0-9a-f]{64}$/` or an unknown key → **Response** `404`:

```json
{ "error": "Not found" }
```

**Response** `200` (the same visible profile as `GET /members/:accountId`,
plus `hasPasskey` for the activation banner; omits `linkingKey`, `viewKey`,
and owner settings; the badge is live `role`):

```json
{
  "id": "account-id",
  "name": null,
  "username": null,
  "location": null,
  "role": "basis",
  "lightningAddress": null,
  "lightningAddressVerified": false,
  "createdAt": 0,
  "hasPasskey": false,
  "aboutMe": null,
  "aboutMeHasPhoto": false,
  "aboutMessageId": null,
  "postCount": 0,
  "replyCount": 0,
  "shopCount": 0,
  "creditCount": 0,
  "fundingReviewedAt": null,
  "fundingReviewedByName": null,
  "profileMessage": null
}
```

`lightningAddress` is the wallet address `<username>@<host of PUBLIC_BASE_URL>`
and `lightningAddressVerified` is `true` when the account has a verified wallet
and the LNURL server is configured; otherwise they are `null` and `false`. A
stored external address is ignored.

`hasPasskey` is `true` when the account has at least one passkey credential,
otherwise `false`. Clients use it to show an activation banner only while the
profile is still unclaimed. `aboutMe` is the profile-note text when it is a
real bio, else `null` (missing or soft-hidden (`deletedAt` set); auto
name-copy is not a bio, including after a display-name rename when the note
text still equals the stored profile-note `name` (Ada→Grace with text `Ada`
stays `null`)). `aboutMeHasPhoto` is true when the live profile note has a
stored photo; bytes are `GET /view/:viewKey/about/photo`. Store throw on the
profile-note read, the post, reply, shop, or credit count, the funding lookup,
or the reviewer account lookup → **503** `{ "error": "Messages are unavailable" }`
(`view.get.failed`). `profileMessage` is the same public note as
`GET /members/:accountId`, or `null`. `hearted` on that note is false.
The moderator `trust` object is not included.

### `GET /view/:viewKey/posts`

### `GET /view/:viewKey/shops`

### `GET /view/:viewKey/credits`

### `GET /view/:viewKey/replies`

Public. Same 404 as `GET /view/:viewKey`. Success is the same `{ messages }`
as the matching `GET /members/:accountId` list. `hearted` is false. 503
`{ "error": "Messages are unavailable" }` when the store throws
(`view.posts.failed`, `view.shops.failed`, `view.credits.failed`, or
`view.replies.failed`).

### `GET /view/:viewKey/activity`

Public. Same 404 as `GET /view/:viewKey` for a bad or unknown key. Success is
the same JSON as `GET /me/activity` for the account behind the key. 503
`{ "error": "Gift stats are unavailable" }` when the gift store throws.

### `POST /me/name`

Set or replace the account display name. Body:

```json
{ "name": "Ada" }
```

Missing/invalid bearer → **Response** `401` `{ "error": "Unauthorized" }`.

Body is not JSON with a `name` string → **Response** `400`:

```json
{ "error": "Expected a JSON body with a \"name\" string" }
```

Name is empty after trim, longer than 80 characters, or contains a C0
control / DEL character (`charCode < 32` or `=== 127`) → **Response** `400`:

```json
{ "error": "Name must be 1–80 characters" }
```

Success → **Response** `200` with the updated account (same shape as
`GET /me`). The stored value is trimmed. Names are not unique. The name
is written without changing username. When username is still blank, a
follow-up write stores `usernameFromDisplayName` if that handle is free.
Collision or a uniqueness race leaves username null (setup stays
`username`) and still returns 200; the display-name write is not rolled
back. `POST /me/name` does not 409 for a taken handle (`POST /me/username`
does). When the wallet is verified, the first persisted non-empty name also creates exactly one top-level profile
forum note and claims `profileMessageId` via `claimProfileMessageId`
(set only while the pointer still matches the missing/hidden read; not
on owner JSON). Without a verified wallet the name is stored and no
profile note is inserted (verifying the wallet later lets the worker
backfill create it). Rename
does not create a second note and does not change the note text.

### `POST /me/username`

Set the unique LUD-16 / NIP-05 local-part. Body:

```json
{ "username": "ada" }
```

Charset is lowercase `a-z0-9-_.`, 1–32 characters, leading letter or
digit. A trailing `.` or two dots in a row (`..`) is rejected. Routes that
look an account up by a normalised username
(`GET /.well-known/lnurlp/:username`, `GET /pay/:username`, `@` mentions
and the username lookups in `/messages`) apply the same rule, so a stored
username of that shape is not matched until it is renamed; existing
accounts are not migrated. `a.b_c-d` is valid. Cannot skip (no
`POST /me/setup/skip` step for username; skip body is only
`"name" | "lightning-address"`). Same handle on the same account is
idempotent **200**. Once the wallet is verified, a request with a valid session, body and handle is 409, including the same handle; a missing session is still 401 and an invalid body or handle still 400.

Daily roster rows name the account, not an address, so a username change
does not touch the roster; the payout address follows the new username.

Missing/invalid bearer → **Response** `401` `{ "error": "Unauthorized" }`.

Body is not JSON with a `username` string → **Response** `400`:

```json
{ "error": "Expected a JSON body with a \"username\" string" }
```

`normalizeUsername` fails (invalid charset / length / leading character /
`_` alone / trailing `.` / `..`) → **Response** `400`:

```json
{ "error": "Username must be 1–32 characters of a-z, 0-9, hyphen, underscore, or dot" }
```

Wallet already verified → **Response** `409`:

```json
{ "error": "Username is fixed once the wallet is connected" }
```

Another account owns the handle, including a unique-index race
(`setUsername` returns `{ ok: false, reason: 'taken' }`) → **Response** `409`:

```json
{ "error": "Username is already in use" }
```

Success → **Response** `200` with the owner JSON (same shape as
`GET /me`) via `serializeOwnerAccountWithPosts`. Logs
`account.username.set`.

### `POST /me/location`

Set, change, or clear the account free-text location. Body:

```json
{ "location": "Berlin" }
```

Missing/invalid bearer → **Response** `401` `{ "error": "Unauthorized" }`.

Body is not JSON with a `location` string → **Response** `400`:

```json
{ "error": "Expected a JSON body with a \"location\" string" }
```

Location is longer than 80 characters after trim, or contains a C0
control / DEL character (`charCode < 32` or `=== 127`) → **Response** `400`:

```json
{ "error": "Location must be at most 80 characters" }
```

Success → **Response** `200` with the updated account (same shape as
`GET /me`). Empty or whitespace-only input stores `null` (clears). The
stored non-empty value is trimmed. Location is not unique, not a setup
step, and not a posting requirement. It is public on member and view
cards. Does not create or update a profile forum note.

### `PUT /me/about`

Set or clear About me on the profile forum note. Body:

```json
{ "text": "I build on Bitcoin", "photo": { "contentType": "image/jpeg", "data": "<base64>" } }
```

`text` is required. `photo` is optional: omitted leaves a stored photo;
JSON `null` clears it and clears the stored capture time;
`{ contentType, data, takenAt? }` is decoded with
`decodeForumPhoto` (same JPEG/PNG/WebP under 1 MiB as `POST /messages`).
Optional `takenAt` follows the same civil-time rule as `POST /messages`
(invalid or missing is stored null and does not 400).

Missing/invalid bearer → **Response** `401` `{ "error": "Unauthorized" }`.

Body is not JSON with a `text` string → **Response** `400`:

```json
{ "error": "Expected a JSON body with a \"text\" string" }
```

`text` is a string but `photo` is present and neither `null` nor
`{ contentType, data, takenAt? }`, or decode fails → **Response** `400`:

```json
{ "error": "Photo must be a JPEG, PNG, or WebP under 1 MiB" }
```

Text longer than 8000 characters after trim (or containing a disallowed
control character) → **Response** `400`:

```json
{ "error": "About me must be at most 8000 characters" }
```

Display name is blank → **Response** `409`:

```json
{ "error": "missing_requirements", "missing": ["name"] }
```

Text empty after trim, `photo` omitted or `null`, and no live profile
note (missing or soft-hidden) → **Response** `400`; no note is created
and nothing is notified:

```json
{ "error": "Write something about yourself" }
```

A verified wallet is not required. Empty `text` on a live note clears
the bio (`aboutMe` becomes `null`). When the note keeps no photo, extra
still, or video after the write, its text is set back to the auto name-copy (the
stored note `name`, or the display name when that is blank), never to
empty text, so it is omitted from `GET /messages` like any name-copy
note. A live note that keeps a photo, an extra still, or a video stores the
empty text.
Empty text **with** a decoded photo creates a photo-only live note. A non-empty write with no live note (missing or soft-hidden)
creates a new live note even without a verified wallet and claims
`profileMessageId` via `claimProfileMessageId` only while the pointer
still matches the missing/hidden read (not on owner JSON); a lost claim
deletes the insert and adopts a live winner. A won inline create calls
`notifyForumPost` after the writes (best-effort; no-op when the actor is
the official platform account; enqueue failure still 200). Updating an
already-live note does not notify. The hidden row
stays hidden. A published sats=0 note is unsigned (`resetSignedEvent`)
so kind:1 can be rewritten.
Store throw → **503** `{ "error": "Messages are unavailable" }`
(`account.about.failed`).

When the live profile note already has a complete pin and the new text
fails `shopTextProblem`, the response is **400**
`{ "error": "Shop description must be 20 to 1000 characters and longer than the shop name" }`.
The note text stays, and a photo in the same request is not written.
When `updateText` finds that note missing or hidden, the response is
**404** `{ "error": "Not found" }`.

Success → **Response** `200` with the account (same shape as `GET /me`).
About me is the profile-note text when it is a real bio, else null (auto
name-copy is not a bio, including after a display-name rename when the
note text still equals the stored profile-note `name` (Ada→Grace with
text `Ada` stays `null`)). `aboutMeHasPhoto` is true when the live note
has a stored photo. After that successful save, an exactly `verified`
non-platform account with a live top-level photo or video (including this note)
is welcome-pinged. An
account without a receiving address (no verified wallet, or the LNURL
server off), or one that already has the welcome gift (once per account, as
for `POST /messages`), is not pinged. Omitted spend ping skips. A ping
failure still returns **200**.

### `GET /me/about/photo`

Bearer. Raw profile-note photo bytes (`forumPhotoResponse`: jpeg/png/webp
`Content-Type`, one-day public cache, CORS `*`, inline filename).

Missing/invalid bearer → **Response** `401` `{ "error": "Unauthorized" }`.

No live profile note or no photo → **Response** `404`
`{ "error": "Photo not found" }`.

Store throw → **Response** `503` `{ "error": "Messages are unavailable" }`
(`account.about.photo.failed`).

### `GET /pictures/me` and `PUT /pictures/me`

The round profile photo. Not the wide image and not the About me note
photo. A missing photo leaves kind:0 `picture` at
`https://21.gifts/apple-touch-icon.png`. These routes never read or write
the other slot.

`GET /pictures/me` is Bearer. Raw bytes (`forumPhotoResponse`).
Missing or invalid bearer → **401** `{ "error": "Unauthorized" }`.
Nothing stored → **404** `{ "error": "Profile photo not found" }`.

`PUT /pictures/me` body is `{ "photo": null }` to clear, or
`{ "photo": { "contentType", "data" } }` for a JPEG, PNG, or WebP under
1 MiB with a readable size. A portrait is allowed. Success → **204**
with an empty body. It does not change the wide image or the About me
note.

Missing or invalid bearer → **401** `{ "error": "Unauthorized" }`.
Body is not JSON with a `photo` field, or `photo` is not `null` and not
`{ contentType, data }` → **400**
`{ "error": "Expected a JSON body with a \"photo\" field" }`.
Bytes that are not a decodable still → **400**
`{ "error": "Profile photo must be a JPEG, PNG, or WebP" }`.
When `Time-Zone` names an IANA zone that is Sunday on the server clock,
the PUT is **403** `{ "error": "SUNDAY_REST" }` before auth. A missing,
blank, or invalid zone does not refuse. GET is not refused.

### `GET /pictures/:file`

Public. `:file` is `{accountId}.jpg`, `.png`, or `.webp`. Returns the
stored profile photo when the extension matches the stored MIME. No auth.
Used as the Nostr kind:0 `picture` URL. Anything else → **404**
`{ "error": "Not found" }`.

### `GET /banners/me` and `PUT /banners/me`

The wide image. Not the profile photo and not the About me note photo.
A missing wide image leaves kind:0 `banner` at `https://21.gifts/og.png`
(1200×630). These routes never read or write the other slot.

`GET /banners/me` is Bearer. Raw bytes (`forumPhotoResponse`).
Missing or invalid bearer → **401** `{ "error": "Unauthorized" }`.
Nothing stored → **404** `{ "error": "Wide image not found" }`.

`PUT /banners/me` body is `{ "photo": null }` to clear, or
`{ "photo": { "contentType", "data" } }` for a JPEG, PNG, or WebP under
1 MiB that is at least 640 px wide and at least 1.5 times as wide as it
is tall. A portrait is rejected. Success → **204** with an empty body.
It does not change the profile photo or the About me note.

Missing or invalid bearer → **401** `{ "error": "Unauthorized" }`.
Body is not JSON with a `photo` field, or `photo` is not `null` and not
`{ contentType, data }` → **400**
`{ "error": "Expected a JSON body with a \"photo\" field" }`.
Bytes that are not a decodable wide image → **400**
`{ "error": "Wide image must be at least 640 px wide and at least 1.5 times as wide as it is tall" }`.
When `Time-Zone` names an IANA zone that is Sunday on the server clock,
the PUT is **403** `{ "error": "SUNDAY_REST" }` before auth. A missing,
blank, or invalid zone does not refuse. GET is not refused.

### `GET /banners/:file`

Public. `:file` is `{accountId}.jpg`, `.png`, or `.webp`. Returns the
stored wide image when the extension matches the stored MIME. No auth.
Used as the Nostr kind:0 `banner` URL. Anything else → **404**
`{ "error": "Not found" }`.

### `GET /view/:viewKey/about/photo`

Public. Same bytes as `GET /me/about/photo` for the account behind the
view key. Invalid or unknown key → **404** `{ "error": "Not found" }`.
No live note or no photo → **404** `{ "error": "Photo not found" }`.
Store throw → **503** `{ "error": "Messages are unavailable" }`
(`view.photo.failed`).

### `POST /me/forum-laws-dismissed`

Mark the welcome-forum living-room laws hint as dismissed. No body.

Missing/invalid bearer → **Response** `401` `{ "error": "Unauthorized" }`.

Success → **Response** `200` with the updated account (same shape as
`GET /me`), with `forumLawsDismissed: true`. Already-dismissed accounts return
the same shape without a second write (idempotent). There is no un-dismiss.

### `POST /me/wallet-intro-seen`

Mark the in-app wallet intro as seen. No body. Same responses as
`POST /me/forum-laws-dismissed`.

Missing/invalid bearer → **Response** `401` `{ "error": "Unauthorized" }`.

Success → **Response** `200` with the updated account (same shape as
`GET /me`), with `walletIntroSeen: true`. Already-seen accounts return the
same shape without a second write (idempotent). There is no reset, and a later
write to the account does not clear it. Logs `account.wallet_intro.seen`
`{ accountId }` on the first write only.

### `POST /me/notification-level`

Set the owner fan-out filter. Bearer session required (same as
`POST /me/forum-laws-dismissed`). Body:

```json
{ "level": "active" }
```

`level` must be `all`, `active`, `mentions`, or `none`.

`all` keeps every living-room event. `mentions` keeps only events personal
to the owner: a reply or zap on the owner's own note, or an `@username`
mark of the owner (`forum_mention`). `active` keeps everything `mentions`
keeps, plus events whose related top-level note has sats (a zap also counts
when it has an amount). `none` keeps none of the living-room stream,
including the dedicated `@username` channel. Fan-out and
`GET /notifications` apply the same rule.

Missing/invalid bearer → **Response** `401` `{ "error": "Unauthorized" }`.

Body is missing, not JSON, or `level` is not one of those strings
→ **Response** `400`:

```json
{ "error": "Expected a JSON body with a level of all, active, mentions, or none" }
```

Success → **Response** `200` with the updated account (same owner JSON as
`GET /me`), including `notificationLevel`. The same level again is still
**200** (idempotent). Logs `account.notification_level.set` with
`accountId` and `level`.

### `POST /me/amount-unit`

Set the owner amount-entry unit. Bearer session required (same as
`POST /me/notification-level`). Body:

```json
{ "unit": "fiat" }
```

`unit` must be `btc` or `fiat`. Default for a new account, and for a stored
value that is neither, is `btc`. This route does not change invoices.
Payment amounts stay whole sats.

Missing/invalid bearer → **Response** `401` `{ "error": "Unauthorized" }`.

Body is missing, not JSON, or `unit` is not one of those two strings
→ **Response** `400`:

```json
{ "error": "Expected a JSON body with a unit of btc or fiat" }
```

Success → **Response** `200` with the updated account (same owner JSON as
`GET /me`), including `amountUnit`. The same unit again is still **200**.
Public member cards and `GET /view/:viewKey` omit `amountUnit`. Logs
`account.amount_unit.set` with `accountId` and `unit`.

### `POST /me/heart-sats`

Set the whole-sat amount one heart payment sends. Bearer session required
(same as `POST /me/notification-level`). Body:

```json
{ "sats": 21 }
```

`sats` must be a JSON whole number from `1` through `10000000` (the
whole-sat form of `GIFT_INVOICE_MAX_MSAT`). Missing, fractional, string, zero,
negative, and oversized values are **400**. A new account, or a stored value that is missing or invalid,
reads as `1`. The route does not change an invoice already being paid, and
`POST /messages/:id/invoice` does not require the request to match the stored
value.

Missing/invalid bearer → **Response** `401` `{ "error": "Unauthorized" }`.

Invalid body → **Response** `400`:

```json
{ "error": "Expected a JSON body with a positive \"sats\" integer" }
```

Success → **Response** `200` with the updated account (same owner JSON as
`GET /me`), including `heartSats`. The same value again is still **200**.
Public member cards and `GET /view/:viewKey` omit `heartSats`. Logs
`account.heart_sats.set` with `accountId` and `sats`.

### `POST /me/locale`

Set the owner UI language. Bearer session required. Body:

```json
{ "locale": "de", "onlyIfUnset": true }
```

`locale` must be `en`, `de`, `es`, or `fil`. `onlyIfUnset` is optional and defaults to false. When true, the write happens only while the stored locale is null; a stored value is returned unchanged. When false, the stored value is replaced. New accounts start with null. This route does not backfill existing rows.

Missing/invalid bearer → **Response** `401` `{ "error": "Unauthorized" }`.

Body is missing, not JSON, `locale` is not one of those four strings, or `onlyIfUnset` is present and not a boolean → **Response** `400`:

```json
{ "error": "Expected a JSON body with a locale of en, de, es, or fil" }
```

Success → **Response** `200` with the owner account, including `locale`. `onlyIfUnset` on an already stored locale returns that stored locale and logs `wrote: false`. Public member cards and `GET /view/:viewKey` omit `locale`. Logs `account.locale.set` with `accountId`, `locale`, `onlyIfUnset`, and `wrote`.

### `POST /me/fiat`

Set the owner fiat currency. Bearer session required. Body:

```json
{ "fiat": "CHF", "onlyIfUnset": true }
```

`fiat` must be `CHF`, `EUR`, `USD`, or `PHP`. `onlyIfUnset` is optional and defaults to false. When true, the write happens only while the stored fiat is null. When false, the stored value is replaced. New accounts start with null. This route does not backfill existing rows.

Missing/invalid bearer → **Response** `401` `{ "error": "Unauthorized" }`.

Body is missing, not JSON, `fiat` is not one of those four strings, or `onlyIfUnset` is present and not a boolean → **Response** `400`:

```json
{ "error": "Expected a JSON body with a fiat of CHF, EUR, USD, or PHP" }
```

Success → **Response** `200` with the owner account, including `fiat`. Public member cards and `GET /view/:viewKey` omit `fiat`. Logs `account.fiat.set` with `accountId`, `fiat`, `onlyIfUnset`, and `wrote`.

### `POST /me/rules-agreement`

Record that the signed-in account agreed to the living-room rules. No body
is required; any JSON body is ignored.

Missing/invalid bearer → **Response** `401`:

```json
{ "error": "Unauthorized" }
```

Success → **Response** `200` with the account (same shape as `GET /me`). The
first successful POST sets `rulesAgreedAt` to the server clock (epoch ms).
Later POSTs return the original timestamp unchanged (idempotent; no 409).
New accounts start with `rulesAgreedAt: null`. Name changes and wallet
verification do not clear the timestamp.

### `GET /lightning-address`

Public LUD-16 metadata resolve for a future guest Donate flow. This route
returns cached well-known LNURL-pay metadata only; it never fetches a BOLT11
invoice (`pr`) and never pays. For a member's wallet address
(`<username>@<host of PUBLIC_BASE_URL>`) the callback in that metadata is
served by the api (`/lnurlp/:username/invoice`) and forwarded to the
self-hosted LNURL server, so the api sees the requested amount and the
invoice of a guest payment, but it never pays the invoice or holds the funds.
For any other domain the provider's callback is returned unchanged and the
api is not involved in the payment.

Query parameter:

| Param     | Required | Meaning                               |
| --------- | -------- | ------------------------------------- |
| `address` | yes      | Lightning Address (`name@domain.tld`) |

The value is normalised with the LUD-16 shape check
`normalizeLightningAddress` (trim; length ≤ 255; `local@domain.tld`).

Missing, empty, not LUD-16, or length `> 255` → **Response** `400`:

```json
{ "error": "Not a valid Lightning Address (expected name@domain)" }
```

Well-known fetch / JSON / schema failure, non-HTTPS callback, or network
error → **Response** `502`:

```json
{ "error": "Lightning Address could not be resolved" }
```

Success → **Response** `200`:

```json
{
  "address": "name@domain.tld",
  "callback": "https://…",
  "minSendable": 1000,
  "maxSendable": 100000000000,
  "commentAllowed": 255
}
```

| Field            | Type   | Meaning                                             |
| ---------------- | ------ | --------------------------------------------------- |
| `address`        | string | Normalised query value                              |
| `callback`       | string | LNURL-pay callback URL (`https:` only)              |
| `minSendable`    | number | Minimum sendable amount, millisatoshis              |
| `maxSendable`    | number | Maximum sendable amount, millisatoshis              |
| `commentAllowed` | number | Optional; omitted when the provider did not send it |

**Cache**: successful resolves are stored in process memory for **5 minutes**
(`LN_ADDRESS_CACHE_TTL_MS`). A cache hit does not call the provider. Process
restart clears the cache. There is no durable (Postgres) cache yet. No auth.
No new environment variables for this route; the process still boots with
zero extra config when `DATABASE_URL` and the operator key login are unset.

### Operator access to `/debug`

Every `/debug` route except the two login routes below declares an operator
level: `read` (every `GET`, and so `HEAD`), `write`, or `admin` (the seven
routes `PATCH /debug/accounts/:id`, `POST /debug/accounts/:id/session`,
`POST /debug/accounts/merge`, `DELETE /debug/sessions`,
`POST /debug/invoices/settle`, `POST /debug/push-broadcast`, and
`POST /debug/shop-keys`). A higher level includes the lower ones. The same
`read` check opens the operator reads of `GET /funding/goal`,
`GET /funding/payout-days`, `GET /funding/applications`,
`GET /funding/applications/:accountId`, `GET /funding/daily-roster`,
`GET /funding/daily-roster/links`, `GET /funding/withdrawals`,
`GET /trust/proposals`, `GET /members/:accountId/activity`,
`GET /messages/hidden`, and `GET /messages/:id/edits`.

The only operator credential is a key token from the operator login with SSH
keys, sent as `Authorization: Bearer`. It grants the level it was issued with
(`read`, `write`, or `admin`) for 15 minutes. On every request the api checks
that the token is stored and not expired, and that its operator is still listed
in the loaded allowed-signers files with the same key, at the token's level or
higher, and not past `valid-before`.

No loaded key login → **503** `{ "error": "Debug is not configured" }` on every
operator-gated route. A valid key token below the declared
level → **403** `{ "error": "Forbidden" }`. A missing bearer and any other bearer, including an
unknown or expired key token → **401** `{ "error": "Unauthorized" }`.

Configuration (read once at boot; the api boots without it):

| Variable                    | Meaning                                                                                                                                          |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `DEBUG_ALLOWED_SIGNERS_DIR` | Directory with `read.allowed_signers`, `write.allowed_signers`, and `admin.allowed_signers` (OpenSSH allowed-signers format), mounted read-only. |
| `DEBUG_SIGNING_NAMESPACE`   | `21gifts-debug-dev`, `21gifts-debug-stg`, or `21gifts-debug-prd`; the only namespace this api accepts.                                           |

Only `ssh-ed25519` lines are loaded; every other line is dropped and logged
(`debug.auth.signers.line_dropped`). Accepted options are `namespaces` and
`valid-before` (`YYYYMMDD`, `YYYYMMDDHHMM`, or `YYYYMMDDHHMMSS`; read as
OpenSSH reads it: a trailing `Z` is UTC, no `Z` is the host's local time; an
out-of-range component drops the line). A line whose `namespaces` pattern list (OpenSSH syntax,
`*`, `?`, and `!` negation) does not match this api's namespace belongs to
another environment: it grants nothing here and is not handed to
`ssh-keygen`. A key listed in more than one file gets the highest level among
the lines that apply to this namespace. Example line:

```
daniel-mac-agent namespaces="21gifts-debug-prd" ssh-ed25519 AAAA…
```

A missing directory or namespace, a namespace outside the three, or a file
that cannot be read turns the key login off: both login routes answer
**503** `{ "error": "Operator login is not configured" }` and every
operator-gated route answers **503** `{ "error": "Debug is not configured" }`.

### `GET /debug/auth/challenge`

No authentication. Deletes expired challenges and tokens, then stores and
returns a new challenge (32 random bytes, base64url) valid **60 seconds** and
single use. With `DATABASE_URL` set, challenges live in the Postgres table
`operator_challenge`, so a restart or a second api instance does not break a
login; a memory boot keeps them in process memory, where a restart drops them.
Both login routes answer with `Cache-Control: no-store`.

```json
{ "challenge": "<43 base64url characters>", "expiresAt": "2026-11-14T12:01:00.000Z" }
```

More than 30 requests per client address and minute → **429**
`{ "error": "Too many requests" }`. Key login off → **503**.

### `POST /debug/auth`

No authentication besides the signed challenge. Body (at most 4096 bytes,
else **413** `{ "error": "Request body is too large" }`):

```json
{ "challenge": "<from GET /debug/auth/challenge>", "signature": "-----BEGIN SSH SIGNATURE-----\n…" }
```

`signature` is the output of
`printf '%s' "$challenge" | ssh-keygen -Y sign -n 21gifts-debug-<env> -f <key>`
and at most 2048 bytes. A body that is not such JSON → **400**
`{ "error": "Invalid login" }`. More than 10 requests per client address and
minute → **429**. Key login off → **503**.

The api deletes expired challenges and tokens, then consumes the challenge
atomically; an unknown, expired, or used challenge is refused before any
process starts. A signature key other than `ssh-ed25519` is refused. The api
runs `ssh-keygen -Y find-principals` and then `ssh-keygen -Y verify` with this
api's namespace and the principal `find-principals` named, both with a fixed
argument list, the signature in a fresh private temp directory, and a
5-second limit; only exit code 0 passes. The level is the highest level that
principal and key hold now. Every refusal → **401**
`{ "error": "Unauthorized" }`.

Success → **200**:

```json
{
  "token": "op_<43 base64url characters>",
  "operator": "daniel-mac-agent",
  "level": "read",
  "keyFingerprint": "SHA256:…",
  "expiresAt": "2026-11-14T12:15:00.000Z"
}
```

The token is valid **15 minutes**. Only its SHA-256 hex is stored
(`operator_token`, with operator name, key fingerprint, level, and expiry).
Every attempt logs `debug.auth.login.ok` or `debug.auth.login.refused` with
the reason, the operator name when known, and the key fingerprint; a request
refused before the signature check logs `debug.auth.login.refused` with reason
`not_configured`, `rate_limited`, `body_too_large`, or `invalid_body`. The
token, the signature, and the challenge are never logged. Requests made with the token
are stored in `api_log` with `authKind` `debug` and `operator` set.

### `GET /debug/db`

Operator read of every ordinary table in schema `public`. Authenticated with
`Authorization: Bearer` with an operator key token.
Alternatively, a live member session whose role is at least
`software_developer` may use this same GET route, but sees only
`wallet_balance_snapshot`, `wallet_payment`, `wallet_transfer`,
`wallet_token_transaction`, and `fond_deposit_address` (the Fond's on-chain
deposit address); its table list contains only those five and any
other table is 404. The route passes this allowlist into the store, so catalog
discovery, row counts, and page catalog checks for that session never inspect
another table. Lower roles are 401. An admin session never opens writes or another debug route.
SSH key login not loaded and no live session at least
`software_developer` → **Response** `503`
`{ "error": "Debug is not configured" }`. A bearer that is neither a valid
operator key token nor such a session, including a lower-role session and a session
`HEAD`, → **Response** `401` `{ "error": "Unauthorized" }`. Token matches but this
process has no SQL client → **Response** `503`
`{ "error": "Database is not configured" }`. No `table` returns
`{ tables: [{ name, rowCount }] }`. `table` returns 200 rows and
`nextCursor` when another page exists. Follow `nextCursor` until it is
absent. `bytea` cells, including `nostr_nsec_ciphertext`, `viewer_mnemonic_ciphertext`,
`recovery_share_ciphertext`, and `held_share_box.ciphertext`, are octet lengths.
Text in `token`, `challenge`, `nonce`, `view_key`, `endpoint`, `p256dh`,
`auth`, `delivered_endpoints`, `skip_endpoints`, `session_token`, and `v2_quote_key` is the string `"redacted"`. A primary key
that is one of those columns is paged by `ctid`, so the cursor is not the
secret. A cursor that does not match the key is **Response** `400`
`{ "error": "Invalid cursor" }`. An unknown table is **Response** `404`
`{ "error": "Not found" }`. A store failure is **Response** `503`
`{ "error": "Database is unavailable" }`.

#### Wallet and interaction tables

`GET /debug/db` lists `wallet_balance_snapshot`, `wallet_payment`,
`wallet_transfer`, `wallet_token_transaction`, `wallet_transfer_sync`, and
`member_event` like every other table for an operator; an admin session sees
only the four wallet-history tables and `fond_deposit_address`. `?table=<name>` pages their
rows. The first two are also filled by the legacy supplementary
`POST /me/wallet/report`; `wallet_transfer` and viewer balance snapshots come
directly from Spark operators; `member_event` is filled by `POST /me/events`
(`docs/schema/wallet.sql`, `docs/schema/member_event.sql`). No column is
redacted. An account merge moves these rows to the surviving account, with the
two `wallet_payment` exceptions under `POST /me/wallet/report` (Storage).

`wallet_transfer` is the server-verified ledger of every Bitcoin value
movement the operator poll observes and `wallet_token_transaction` is the
server-verified token ledger of explicit non-secret facts the poll observes.
Each observed current-state change is stored; polling cannot observe a status
transition that begins and ends between polls, while append-only `db_change`
keeps every change that was observed. The poll as the way these events reach
the api is a defect against the
[hard rule](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based).
Spark transfer responses have no fee field and no Lightning/on-chain
destination. The supplementary `wallet_payment` report adds app-side fee,
destination, invoice, memo, and method details. The viewer ledgers and
`wallet_payment` together, not either source alone, are the complete non-secret
record of the value-movement facts those two sources observe or report.

- `wallet_balance_snapshot`: one row per accepted report. `id`, `account_id`
  (reporting member), nullable `wallet_pubkey` (set for an operator-viewer
  sync and current app reports, null on legacy app reports), `balance_sats` (wallet balance at sync), `synced_at`
  (sync time the app reported), `received_at` (server time of the report).
  `GET /wallets/stats` reads the last snapshot per account, wallet key, and UTC day.
- `wallet_payment`: one row per member and wallet payment id, key
  `(account_id, payment_id)`. `direction` (`in` / `out`, seen from
  `account_id`), `status` (`pending` / `completed` / `failed`), `amount_sats`,
  `fee_sats`, `paid_at` (payment time the app reported), `method` (reported,
  lower-cased,
  e.g. `lightning`, `spark`, `onchain`), `payment_hash`, `invoice` (BOLT11 or
  Spark invoice), `destination`, `description`, `lnurl_comment` (each `null`
  when not reported or screened out), `category`, `counterparty_account_id`
  (the other member, platform account, or shop account when the category
  resolved one), `first_seen_at` (report that first stored the row),
  `updated_at` (last change of a stored value), `last_observed_at` (last
  accepted report that carried the payment).
- `wallet_transfer`: one row per `(account_id, wallet_pubkey, transfer_id)`, read directly
  through the deployment viewer. It stores the wallet key read, owner-relative
  direction, normalized Spark transfer type and status, sats, every attributed
  counterparty key (plus the sorted representative key and its resolved
  current/previous-wallet account cache), optional Spark invoice,
  operator creation/update times, and first/last server observation times.
  Operator update times are ordered only when both observations have one;
  in ordinary observation upserts, `last_seen_at` is never an ordering substitute.
  An incoming operator time is
  accepted over a row without one. An observation without an operator time
  neither clears a stored operator time nor changes a final status back to
  `pending`. An observation writes the row only when a stored fact changes
  (every column except `last_seen_at`, compared with `IS DISTINCT FROM` after
  those two rules); a re-read of an unchanged transfer writes nothing and
  leaves no `db_change` row. `last_seen_at` is therefore the seen time of the
  last observation that changed the row (never moved backwards), not of the
  last re-read.
  Rows are retained; account merge moves them to the survivor like
  `wallet_payment`. If both accounts have this composite key, the survivor row
  keeps the earliest `first_seen_at` and greatest `last_seen_at`; mutable state
  comes from the newer operator update time when both rows have one, with equal
  times keeping the survivor; when only one row has an operator update time,
  that row supplies the mutable state. Only when both times are null, a
  completed outgoing `transfer` wins over a row without that shape. When both
  rows have that shape, the row the shop-payment check would count wins if only
  one qualifies: it has a creation time and a counterparty key resolving to a
  different account with a live top-level `#21GiftsShop` note. If both or
  neither qualify, a final state (`completed`, `cancelled`, `expired`, or
  `returned`) wins over `pending`, then the later `last_seen_at` wins, with a
  tie keeping the survivor. Thus a stored operator update time is never
  replaced with null.
  The source duplicate is then deleted.
- `wallet_token_transaction`: one row per
  `(account_id, wallet_pubkey, transaction_hash)`. It stores only the token
  identifier, owner-relative direction and decimal amount, counterparty keys,
  input count and resolved-input count, Spark invoice attachment strings,
  normalized type and status, client creation/expiry times, and first/last
  observation times. Raw SDK rows, signatures, secret keys, commitments,
  and revocation secrets are never stored in this table or `db_change`.
  Its current row changes only when the incoming server observation is not older
  than `last_seen_at` and changes a stored fact (every column except
  `last_seen_at`, compared with `IS DISTINCT FROM` after the resolution rule
  below); otherwise the observation is ignored. A re-read of an unchanged token
  transaction writes nothing and leaves no `db_change` row, so `last_seen_at`,
  the seen-time watermark, is the seen time of the last change, not of the last
  re-read. Known, accepted limit: a late-written observation whose seen time
  lies between the last change and a later unchanged re-read is not older than
  the watermark, so it can be written; it appears in `db_change`, and the next
  poll corrects it. A later observation with fewer resolved inputs may update
  its other facts and `last_seen_at`, but cannot replace direction, amount,
  counterparties, or the better resolution counts. Pre-migration rows have null counts; an incomplete
  observation cannot replace their projection, while a fully resolved one can.
  A transfer is outgoing only when an input's previous output belongs to this
  wallet; its amount and counterparties are the outputs to other owners.
  Otherwise it is incoming, its amount is the sum of this wallet's outputs,
  and its counterparties are the previous-output owners. Mint and create rows
  use the public issuer key as counterparty. Account-merge duplicates keep the
  earliest first observation and the non-projection facts of the later-changed
  row (greater `last_seen_at`), but choose direction, amount, counterparties,
  and resolution counts from the better-resolved row (latest change
  (`last_seen_at`) breaks an equal-quality tie).
- `wallet_transfer_sync`: the durable per-account/per-wallet time of the last
  complete history pass. An account-merge duplicate keeps the maximum time.
  It drives the daily full reread and is operational
  state, not a payment-history surface for member sessions.
- `welcome_invoice_reservation`: one active or expired welcome-exception lease
  per account. Account merge refuses without writes while both sides have a live
  lease; otherwise it keeps the later expiry when both sides have a row. Issue
  failure or an expired proof deletes the matching lease.
- `member_event`: one row per distinct event; a resent event adds none, unless
  its first row was stored before ids were derived from the event
  (`POST /me/events`). `id` (derived from the event), `account_id`, `name` (one
  of `MEMBER_EVENT_NAMES`), `at` (client time), `path` (no query or fragment),
  `props` (flat JSON object of scalars), `received_at` (server time of the
  batch).

`category`, first match wins (full rules under `POST /me/wallet/report`): `gift`
for an invoice the api issued for a forum or conversation note or an indexed zap
receipt (`platform` when the other side is the platform account); `shop` for a
point-of-sale charge; then, for another account of this deployment found by
own-host Lightning address or Spark key, `platform` (platform account), `shop`
(live `#21GiftsShop` note), or `member`; otherwise `onchain`,
`outside_lightning`, or `unknown`. An `unknown` row without counterparty is
filled from the other side of the same transfer (same `payment_id`, opposite
`direction`, another account), see Pairing by transfer id under
`POST /me/wallet/report`.

A payment between two members is reported by both wallets: the payer's row has
`direction` `out`, the payee's row has `direction` `in`, and their `payment_id`
values can differ, so `GET /debug/db` returns two rows for one payment. When the
apps reported it, the two rows share `payment_hash` (Lightning) or `invoice`
(Spark invoice). A total over all members must keep one row per payment, for
example by deduplicating on `payment_hash` or `invoice`; summing every row counts
such a payment twice. In `GET /wallets/usage`, a completed `out` row and a
completed `in` row on two different accounts form one payment when they share
the same `payment_id`, the same `lower(payment_hash)` with both hashes non-null,
or the same `invoice` with both invoices non-null and non-empty. Each row must
have exactly one such partner among completed rows paid at most one day before
the read window start; an ambiguous match stays unpaired. A row whose matching
side is older than that candidate window counts on its own, and a payment is
counted only when its earliest row is in the window. A row at or after the start
of the UTC day after `now()` is excluded before pairing, so it cannot pair with
an in-window row, make it ambiguous, or add its amount, fee, category, or
account to the group. The pair's key is
`'pair:' || <out row account_id> || ':' || <out row payment_id>`. Every other
completed row keeps `'row:' || account_id::text || ':' || payment_id`. An
internal Spark transfer has the same `payment_id` on both rows; pairing fills a
side reported without details with a category and the other account as
counterparty and leaves the other row as stored. `GET /debug/db` still returns
both rows, but `GET /wallets/usage` counts the pair once under the pairing rule
above.

### `GET /debug/accounts`

Operator listing of every stored account. Authenticated with
`Authorization: Bearer` with an operator key token of level `read` or higher (a lower key token → `403`). This is not an end-user
session. Session tokens are never returned.

SSH key login not loaded → **Response** `503`:

```json
{ "error": "Debug is not configured" }
```

Missing or non-matching bearer → **Response** `401`:

```json
{ "error": "Unauthorized" }
```

Success → **Response** `200`:

```json
{
  "accounts": [
    {
      "id": "<uuid>",
      "linkingKey": "<hex>",
      "role": "basis",
      "name": null,
      "username": null,
      "location": null,
      "lightningAddress": null,
      "lightningAddressVerified": false,
      "forumLawsDismissed": false,
      "createdAt": 0,
      "rulesAgreedAt": null,
      "isPlatform": false,
      "sessionRefused": false,
      "viewKey": "<64-hex>",
      "nameSkippedAt": null,
      "lightningAddressSkippedAt": null,
      "profileMessageId": null,
      "notificationLevel": "all",
      "amountUnit": "btc",
      "locale": null,
      "fiat": null,
      "walletRequired": false,
      "walletBackupSeenAt": null,
      "walletIntroSeen": false,
      "sparkPubkey": null,
      "sparkPubkeyVerifiedAt": null,
      "nostrPubkey": "<64-hex>",
      "nostrNsecCiphertext": "<envelope-hex>",
      "nostrKekId": 1,
      "nostrKeyCustody": "custodial",
      "nostrKeyCreatedAt": 0
    }
  ]
}
```

The listing uses `serializeDebugAccount` (public fields plus `isPlatform`,
`sessionRefused`, `viewKey`, `locale`, `fiat`, `walletRequired`,
`walletBackupSeenAt`, `walletIntroSeen`, `sparkPubkey`, `sparkPubkeyVerifiedAt`,
and Nostr debug fields). `locale` and `fiat` are null until stored. `sparkPubkey` /
`sparkPubkeyVerifiedAt` are null until claimed / verified. The Software
Developer badge is the live `role`; there is no separate staff label. Member `GET /me`
does not include `isPlatform` or `sessionRefused` (it exposes
`sparkWalletVerified` instead of the raw timestamp). Public member cards omit
`locale`, `fiat`, and the wallet key fields.

Accounts are ordered by `createdAt` ascending, then `id`. An empty store
returns `"accounts": []`.

Environment:

| Variable                                               | Meaning                                                                                |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                         | When set, auth state is stored in Postgres; when unset, in-memory only.                |
| `DEBUG_ALLOWED_SIGNERS_DIR`, `DEBUG_SIGNING_NAMESPACE` | SSH key login whose key tokens open this route. Not loaded → 503; process still boots. |

### `GET /debug/accounts/:id`

Operator detail of one account via `serializeDebugAccountDetail`: the account
columns except the retained legacy `lightning_address` and
`lightning_address_verified` and the derived `spark_address` (it follows from
`sparkPubkey`), plus nested `passkeys`, `sessions`, and matching
`passkeyChallenges`. `lightningAddress` is the receiving address (verified
wallet) when the LNURL server is configured. Session tokens are plaintext. nsec is
envelope hex, never decrypted. Unknown or non-UUID id → **Response** `404`.
Same operator gate as `GET /debug/accounts` (a key token of level `read` or higher).

### `GET /debug/accounts/:id/held-shares`

Operator read of who holds social recovery shares for whom
(docs/social-recovery.md, The owner label). Same operator gate as
`GET /debug/accounts/:id` (a key token of level `read` or higher). Unknown or
non-UUID id → **Response** `404` `{ "error": "Not found" }`.

Success → **Response** `200`
`{ "accountId", "holds": [ … ], "heldBy": [ … ], "unlabeledElsewhere" }`.
`holds` are the boxes this account keeps for others, labelled or not;
`heldBy` the boxes other accounts keep labelled with this account. Each entry
is `{ "boxId", "holderAccountId", "ownerAccountId", "createdAt" }`, oldest
first; `ownerAccountId` is `null` for a box without a label, `createdAt` ISO 8601. Never a ciphertext. `unlabeledElsewhere` counts other holders' boxes
without a label, any of which may hold a share of this account. Logs
`debug.accounts.held_shares.shown` `{ accountId, holds, heldBy }` (counts,
never a box id).

### `GET /debug/accounts/:id/wallet`

Operator read of one account's wallet, read-only: the newest snapshot for its
current verified wallet key, falling back to the newest legacy null-key app
report only when that key has no row and never selecting a previous wallet key
(`balanceSats`, ISO-8601 `syncedAt` and `receivedAt`, and floored,
non-negative `ageSeconds`), or `null` when neither source exists, plus
that account's stored payments newest first (`paidAt`, then payment id), at
most `limit` rows (default 50, decimal integer 1..500). `nextCursor` is an
opaque cursor when another row exists and is omitted on the last page. Every
`WalletPaymentRecord` field is JSON, with dates as ISO strings. Unknown or
non-UUID id → **Response** `404`; malformed limit or cursor → **Response**
`400`. An operator key token of any level reads this route. A store
failure → **Response** `503` `{ "error": "Wallet data is unavailable" }`.

### `POST /debug/accounts`

Operator provision of accounts by display name, with no passkey, no wallet,
and `rulesAgreedAt` null. An operator key token of level
`write` or higher (a lower key token → `403`). A provisioned
member has no verified wallet, so it can read but cannot receive or post until
it sets one up.

**Request** JSON `{ "accounts": [ { "name": string, "username"?: string } ] }`
(1–100 rows; name 1–80 after trim; unknown row keys, including
`lightningAddress`, are refused). Invalid body, an unknown key, C0/DEL in a
name, or a username that `normalizeUsername` rejects → **Response** `400`
`{ "error": "Expected a JSON body with an \"accounts\" array" }` (no row is
written). A created row that cannot be read back → **Response** `500`
`{ "error": "Could not save the account" }`.

With `username`: an existing account with that username (`lower(trim)`) gets
only its `name` updated (other columns stay; `created` is `false`); otherwise a
new `basis` row with that username and a fresh `viewKey` is created (`created`
is `true`). Without `username`: every row creates a new `basis` row with a
username derived from the name (`provisionUsername`).

Success → **Response** `200`:

```json
{
  "accounts": [
    {
      "name": "Ada",
      "username": "ada",
      "viewKey": "<64 lowercase hex>",
      "created": true
    }
  ]
}
```

`GET /debug/accounts` and `GET /debug/accounts/:id` also include `viewKey`
and `username`.

### `PATCH /debug/accounts/:id`

Operator assignment of the account's forum display role, username, the
official platform flag (`isPlatform`), and/or
session refusal (`sessionRefused`). Authenticated with
`Authorization: Bearer` with an operator key token of level `admin` or higher (a lower key token → `403`). Body is one or more of `role`, `username`, `platform`, and
`sessionRefused`; any other key (including `lightningAddress`) is refused.
`username` must be alone; send `role`, `platform`, or `sessionRefused` in a
second call:

```json
{ "username": "tondo-fond-lost" }
```

`role` must be one of `basis`, `verified`, `director`, `moderator`, `fond`, `software_developer`, `initiator`, or `founder`. This route is the only writer of `director`.
`platform` is a
boolean; `true` clears any other platform flag (at most one `isPlatform`
account) and, when a conversation store is wired, points every
`member_platform` thread at this account except a thread whose member is
already this account. `sessionRefused` is a boolean; `true` makes passkey
finish and this route's session mint return 403 with the wrong-account
copy (`GET /me` too). A receiving address cannot be set here: a member
receives only on their verified in-app wallet. `verified` as a **role** is a
human-identity badge (a moderator physically met the person); it
is not a verified wallet. New passkey accounts stay `basis` until
staff confirm them via `POST /trust/verify` or an operator overrides `role`
here. This route does **not** write trust edges;
use `POST /debug/trust-edges` to backfill stored grants without changing
`role`.

SSH key login not loaded → **Response** `503`:

```json
{ "error": "Debug is not configured" }
```

Missing or non-matching bearer → **Response** `401`:

```json
{ "error": "Unauthorized" }
```

Body is not JSON with a known `role`, `username`, `platform` boolean, and/or
`sessionRefused` boolean, has another key, or combines `username` with any
other key → **Response** `400`:

```json
{
  "error": "Expected a JSON body with a \"role\" string, \"username\" string, platform boolean, and/or sessionRefused boolean"
}
```

An invalid `username` → **Response** `400`:

```json
{
  "error": "Username must be 1–32 characters of a-z, 0-9, hyphen, underscore, or dot"
}
```

A `username` owned by another account → **Response** `409`:

```json
{ "error": "Username is already in use" }
```

A `username` on the official platform account → **Response** `409`:

```json
{ "error": "The platform account cannot be renamed" }
```

Unknown account id → **Response** `404`:

```json
{ "error": "Not found" }
```

Success → **Response** `200` with the updated account JSON (same
`serializeDebugAccount` shape as `GET /debug/accounts`, including
`isPlatform`, `sessionRefused`, `viewKey`, `walletRequired`,
`walletBackupSeenAt`, `walletIntroSeen`, `sparkPubkey`, `sparkPubkeyVerifiedAt`,
and Nostr debug fields). Role changes log `debug.accounts.role_set`
with the account id and new role. Platform changes log
`debug.accounts.platform_set` with the account id and the new flag.
Session-refusal changes log `debug.accounts.session_refused_set` with the
account id and the new flag. A `username` is validated and normalised by
`normalizeUsername` and written through `AuthStore.renameUsername`, including
for a wallet-verified account; an invalid handle is 400 and another account's
handle is 409. The rename is the call's single atomic store write. The platform
account cannot be renamed (409). The 21.gifts
Lightning address (`<username>@<host>`) and Nostr NIP-05 names follow the new
handle, and links using the old handle stop resolving; nothing else is
migrated. Renames log `debug.accounts.username_renamed` with the account id and
new handle.

### `POST /debug/accounts/:id/session`

Operator mint of a member bearer for the given account id. Authenticated
with `Authorization: Bearer` carrying an operator key token of level `admin` or higher (a lower key token → `403`). Response `{ "token": "<hex>" }`.
Unknown account id → **404** `{ "error": "Not found" }`. An account with
`sessionRefused` is **403**
`{ "error": "You signed in with the wrong account. Please try again with the correct account." }`
with no minted bearer and no `debug.accounts.session_minted` log. Same
503/401 gate as the other debug account routes. Not a member login path;
for e2e and operator debugging.

### `POST /debug/accounts/merge`

Operator merge of one account into another. Authenticated with
`Authorization: Bearer` with an operator key token of level `admin` or higher (a lower key token → `403`). Not a member route.
Body is `{ "from": "<uuid>", "into": "<uuid>", "verify": "from" | "into" }`.
`verify` defaults to `"into"`. Success is **200**
`{ "into": "<uuid>", "deleted": "<uuid>", "messages": <count> }`.
`deleted` is the source id. `messages` counts message rows that belonged
to `from` before they moved, including soft-deleted rows.

The account named by `into` remains. The account named by `from` is
deleted at the end of the same transaction. A failure, including a
unique-index collision that this route does not already clear, rolls
every write back. Nothing is half-moved.

The survivor keeps the login the operator chose. Name, username,
location, and the in-app wallet key are not copied from the source, and
neither is the wallet verification. Gifts are stored against the recipient handle (the local part of the
receiving address) and are not moved. Nostr keys, the view key, and the linking key stay on the
survivor. `sessionRefused` stays the survivor's: closing an account
does not lock the account that remains. Notification level and amount
unit stay the survivor's. Locale and fiat are copied from the source
only when the survivor's value is empty.

Three stamps record the person, not the replacement login.
`created_at` becomes the earlier of the two times. `rules_agreed_at`
becomes the earlier agreement; one agreement is enough, and neither
agreement leaves the column empty. `wallet_required` becomes true when
either account already has it, so the recovery-phrase prompt is not
opened again. `wallet_backup_seen_at` becomes the earlier seen time.
`forum_laws_dismissed` becomes true when either account dismissed the
laws. `wallet_intro_seen` becomes true when either account saw the wallet
intro. The role stays the survivor's and is never lowered. A basis
survivor becomes verified when a verify edge is still present after
the move. The profile note stays the survivor's when the survivor has
one. It becomes the source profile note only when the survivor has
none.

`verify` chooses which verification remains. `"into"` keeps the
survivor's verify edge and deletes the source's. `"from"` deletes the
survivor's verify edge and moves the source's onto the survivor.
Moderator confirmations and appointments keep the survivor's row when
both accounts have that kind, and otherwise move. Proposals and
rejections move even when they repeat.

Passkeys of both accounts are kept, so both phones can sign in.
Sessions of the source are deleted. The source's social recovery rows are
deleted, not moved: its `recovery_share` rows, its `pending_recovery` row,
its `previous_wallet` rows, and its `recovery` passkey challenges. They
belong to the source's wallets, which go with the source row, and a share's
additional data is the source id. The source's `held_share_box` rows are
deleted too: each is sealed to the source id and the source's words, so the
survivor could never open them. Every box labelled with the source as its
owner keeps its holder and bytes, and its `owner_account_id` is set to NULL
instead of moved: it holds a share of the source's words, and the survivor
keeps its own wallet. Messages, invoice rows, edit
history, contacts, push subscriptions, and the other foreign keys to
`account(id)` are moved. Those foreign keys are read from the catalog
inside the transaction, so a later table is moved too. A conversation
that exists only between these two accounts is deleted. Two
conversations with the same other person are folded into one, and the
messages are kept. Where a second row would break a unique key, the
survivor's row stays and the source's row is dropped: the same image
slot, the same notification, a second address check, and a second open
till charge. When both accounts have a free
first post, the source note moves but is no longer marked free, so the
survivor keeps one free first post. Two funding grants are refused
before any of those writes.

The transaction takes advisory locks for both account ids in sorted order,
then every affected message advisory lock in sorted order, and only then row
locks. Gift and heart invoice issuance follows the same order (payer account,
then message) and re-checks that the session account still exists before it
persists a successful invoice. Thus an invoice mint cannot add a stale payer id
while a merge deletes that account.

Before either identity moves, every affected legacy full-share repayment
is converted to a canonical repayment part. Its units are reconstructed
from the original loan schedule (sats for a BTC loan and exact original
cents for a fiat loan); its stored `due_sats` remains the part's sats.
The conversion and the later recipient move hold the same per-message advisory
lock as repayment settlement. Existing `part_index` values never change: they
are invoice identity. If source and survivor would retain the same message,
day, and `part_index`, the merge is refused before any write.

Under those locks and before any write, the merge is refused when both
identities gave to the same repayable credit and that credit has any settled
legacy repayment or repayment part. It is also refused whenever a successfully
issued historical `repay:` or `repayp:` invoice has either identity as its
current author or embedded recipient and lacks its exact settlement. A legacy
`repay:` invoice whose row was converted by an earlier account merge is settled
by that one canonical part: message, current recipient, day, reconstructed
full-share units, stored sats, and the deterministic next `partIndex` must all
match. The legacy row is still deleted, and the canonical part is counted once.
This historical-invoice refusal applies to single- and dual-giver credits
regardless of expiry or payment-hash claim. `message_invoice` does not persist
the LNURL provider pubkey used at issuance, so moving its author could make a
valid late receipt fail provider validation against the survivor's current wallet.
It is also refused while a successful, unpaid, unexpired `repay:` or `repayp:`
invoice embeds either identity on any affected source-funded credit. A
payment-hash claim counts as paid here only when the invoice's exact settlement
exists for its current recipient: message, recipient, and day for legacy, or
the converted identity above, plus `partIndex`, units, and sats for a canonical
part invoice. A claim without that exact settlement refuses the merge even after
the invoice expires. Therefore no part recipient move can run while that claim
is pending, and an equal-sized sibling
part is never evidence for it. The survivor need not have given to that credit:
the open reservation cannot be repointed after the source identity is merged.

An invalid body is **400**
`{ "error": "Expected a JSON body with \"from\" and \"into\"" }`
before the database is required. The same id is **409**
`{ "error": "Cannot merge an account into itself" }`. A missing
account is **404** `{ "error": "Not found" }`. The platform account
is **409** `{ "error": "Cannot merge the platform account" }`. Two
funding grants are **409**
`{ "error": "Both accounts have a funding grant" }`. A source account
and survivor that both have an unexpired welcome-invoice lease are **409**
`{ "error": "Welcome invoice already open" }` before any write; the merge can
be retried after one lease expires or its invoice is released. A source account
with a shop payment that is neither `paid` nor closed is **409**
`{ "error": "A payment is already open" }` and nothing changes, because
that payment's BOLT11 still pays the source account's wallet, which the
merge does not carry over; the merge can be repeated after the final
settlement read, 10 minutes after the BOLT11 expired. A source with an
unexpired pending till charge while the survivor has an `open` shop
payment and no unexpired pending till charge of its own is the same
**409** and nothing changes, so a till charge never lands next to another
payment's open amount. Both refusals are checked under the locks of both
account rows, before any write. Due pending charges on either account are
marked expired before the collision read. When the survivor still has an
unexpired pending till charge, the source's unexpired pending charge is deleted
(below) and the merge goes on. A due pending charge is not a collision and is not deleted.
If an affected legacy repayment's exact original schedule units cannot be
reconstructed, the merge is **409**
`{ "error": "Repayment history is unavailable" }` and changes nothing.
The same **409** and no changes apply to the settled dual-giver collision, an
unsettled historical invoice involving either identity, an immutable part-key
collision, and
the still-payable repayment invoice described above. For a credit funded by
only one identity, expiry alone is not enough: the invoice must first gain its
exact settlement row. Accounts with a settled dual-giver credit remain separate.
The source's paid and closed shop payments move like every other row. Every
charge row of both accounts is locked first in id order (`SELECT id …
WHERE account_id = $1 OR account_id = $2 ORDER BY id FOR UPDATE`), the
source's shop payment rows are locked the same way, due pending charges are
marked expired, the still-unexpired collision is read, and then their
`pos_charge_invoice` rows and the charges are deleted by those ids; a concurrent
`recordInvoice` for such a charge waits on the lock and then fails, which
the invoice routes log as `pos.invoice.record_failed`, and a later one
records nothing (`not_open`). A database that
cannot run the merge, and any thrown write, is **503**
`{ "error": "Merge is unavailable" }`. The operator gate applies at level
`admin`: an `admin` key token; a lower key token → `403`. Success logs
`debug.accounts.merged` with the two ids and the message count.
Failure logs `debug.accounts.merge_failed` with the two ids and the
SQLSTATE when the driver reported one. The text of a message, a
token, an nsec, and a view key are not logged.

### `POST /debug/shop-proofs/:id/retry`

Operator retry of a shop payment proof that is `stuck`
([Shop payment in USDT and USDC](#shop-payment-in-usdt-and-usdc)).
Mounted only when `LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolve;
otherwise Hono's default 404. Authenticated with `Authorization: Bearer`
with an operator key token of level `write` or higher (a lower key token → `403`). No body.

The proof moves from `stuck` back to unresolved, `give_up_at` is set 24 h
ahead, and `shop.proof.retried` is logged. A `hex` proof without a log
index gets `next_receipt_at` now, so the receipts duty reads and sends its
transaction again and the submits duty submits it once the receipt filled
the log index; any other proof gets `next_submit_at` now and the watcher
submits it again. It runs under the payment's `shop_payment` row and its
proof rows.

**Response** `200`: `{ "id": "<uuid>", "result": null }`.

SSH key login not loaded → **Response** `503`
`{ "error": "Debug is not configured" }`. Bearer mismatch →
**Response** `401` `{ "error": "Unauthorized" }`. `:id` not a UUID, or no
such proof → **Response** `404` `{ "error": "Not found" }`. A proof that is
not `stuck` → **Response** `409` `{ "error": "The proof is not stuck" }`.

### `GET /debug/trust-edges`

Operator listing of every stored trust edge (`serializeTrustEdge`), newest
`createdAt` then `id` descending. Success body is
`{ "edges": [ serializeTrustEdge, ... ] }`. Unexpected store throw → **503**
`{ "error": "Trust chain is unavailable" }` logged as `debug.trust_edges.failed`.
Same operator gate as the other debug routes (a key token of level `read` or higher).

### `GET /debug/dump`

Operator catalog of every allowlisted table as camelCase JSON (cap 200 per
table). Success body is `{ "tables": { "<table>": [ ... ] } }` with one array
per allowlisted name (cap 200): `account`, `passkey_credential`,
`passkey_challenge`, `auth_session`, `api_log`,
`contact`, `pos_charge`, `conversation`, `conversation_message`, `conversation_read`,
`message`, `message_extra_photo`, `shop_identity`, `message_invoice`,
`nostr_zap_ingest`, `nostr_zap_receipt`, `nostr_zap_payment`, `nostr_zapper`,
`nostr_blocked_pubkey`, `notification`, `push_subscription`, `push_outbox`,
`trust_edge`, `gift`, `btc_usd_daily`, `usd_fiat_daily`, `db_change`. Media bytes stay off JSON. `nostrNsecCiphertext` of an
`account` row is envelope hex. A `shop_identity` row has the key metadata
and the outbox state but never its encrypted secret. `btc_usd_daily`,
`usd_fiat_daily`, and `db_change` dump stored rows when those list ports are
wired (in-memory boots dump `[]` for `db_change`). `db_change` holds every
real change once: an INSERT into `api_log`, `diagnostic_event`, or
`wallet_balance_snapshot` and an UPDATE of operational columns only are not
copied (CONTRIBUTING.md, Durable writes). `api_log` dumps when an
audit store is wired (the newest 200; the full history is `GET /debug/api-log`
following `before` and `beforeId` while `hasMore` is true). Same operator
gate as the other debug routes (a key token of level `read` or
higher). Unexpected store throw → **503**
`{ "error": "Dump is unavailable" }`.

### `GET /debug/dump/:table`

Same catalog for one allowlisted table. Response `{ "table", "rows" }`.
Unknown table → **Response** `404` unless the path segment is one of
`account`, `passkey_credential`, `passkey_challenge`, `auth_session`,
`api_log`, `contact`, `pos_charge`, `conversation`,
`conversation_message`, `conversation_read`, `message`, `message_extra_photo`,
`shop_identity`, `message_invoice`, `nostr_zap_ingest`, `nostr_zap_receipt`, `nostr_zap_payment`,
`nostr_zapper`, `nostr_blocked_pubkey`, `notification`, `push_subscription`,
`push_outbox`, `trust_edge`, `gift`, `btc_usd_daily`, `usd_fiat_daily`,
`db_change`. Same operator gate (a key token of level `read` or higher). Unexpected store throw → **503**
`{ "error": "Dump is unavailable" }`.

### `POST /debug/trust-edges`

Operator backfill of a stored trust edge. Authenticated with
`Authorization: Bearer` with an operator key token of level `write` or higher (a lower key token → `403`; same 503/401 gate as the
other debug routes). Does **not** change `account.role`.

**Request**:

```json
{
  "subjectId": "<uuid>",
  "actorId": "<uuid>",
  "kind": "verify"
}
```

`kind` is one of `verify`, `moderator_propose`, `moderator_confirm`,
`moderator_appoint`, `moderator_reject`. Propose and reject may repeat;
**409** duplicate only for live-unique kinds (`verify`,
`moderator_confirm`, `moderator_appoint`) or `subjectId === actorId`.

Bad body → **400** `{ "error": "Expected a JSON body with \"subjectId\", \"actorId\", and \"kind\" strings" }`.
Missing subject or actor (or a non-UUID id) → **404** `{ "error": "Not found" }`.
Duplicate live-unique `(subjectId, kind)` or `subjectId === actorId` → **409**
`{ "error": "Conflict" }`.
Unexpected store throw → **503** `{ "error": "Trust chain is unavailable" }`
logged as `debug.trust_edges.failed`.
Success logs `debug.trust_edges.inserted` `{ subjectId, actorId, kind }`.

**Response** `200`:

```json
{
  "id": "<uuid>",
  "subjectId": "<uuid>",
  "actorId": "<uuid>",
  "kind": "verify",
  "createdAt": "2026-09-12T00:00:00.000Z"
}
```

`createdAt` is ISO-8601.

### `DELETE /debug/trust-edges`

Operator delete of a stored trust edge. Authenticated with
`Authorization: Bearer` with an operator key token of level `write` or higher (a lower key token → `403`; same 503/401 gate as the
other debug routes). Does **not** change `account.role`. Deletes the
latest stored row of that `(subjectId, kind)` (`createdAt` desc, then
`id` desc).

**Request**:

```json
{
  "subjectId": "<uuid>",
  "kind": "moderator_confirm"
}
```

`kind` is one of `verify`, `moderator_propose`, `moderator_confirm`,
`moderator_appoint`, `moderator_reject`.

Bad body → **400** `{ "error": "Expected a JSON body with \"subjectId\" and \"kind\" strings" }`.
Non-UUID `subjectId` or no matching row → **404** `{ "error": "Not found" }`.
Unexpected store throw → **503** `{ "error": "Trust chain is unavailable" }`
logged as `debug.trust_edges.delete_failed`.
Success logs `debug.trust_edges.deleted` `{ subjectId, kind }`.

**Response** `200` is the deleted edge, same JSON as `POST /debug/trust-edges`.

### `GET /debug/api-log`

Operator listing of HTTP audit rows (`api_log`). Authenticated with
`Authorization: Bearer` with an operator key token of
any level. This is not an end-user
session. Rows are newest-first (`createdAt` descending, then `id`). Each
response is one keyset page of at most **200** logs. `hasMore` is true only
when another page exists. Follow `before` (the last log's `createdAt`) and
`beforeId` (its `id`) while `hasMore` is true to read every matching row,
including every row for one account. Omit `accountId` for every account;
when present it is trimmed and must be a UUID (passed lowercased) or the
response is **400** `{ "error": "Invalid account" }`. `before` and
`beforeId` are both absent or both present; a lone one, a `before` that is
not a finite `Date.parse` time, or a `beforeId` that is not a UUID is
**400** `{ "error": "Invalid cursor" }`. `GET /debug/dump` of `api_log` is
the newest 200; the full history is this endpoint. The log never stores
OPTIONS, `/healthz`, the query string, request bodies, or the Authorization
header. Paths pass through `requestLogPath` (`/view/<segment>` →
`/view/:viewKey`, `/me/held-shares/<segment>` → `/me/held-shares/:id`). The response is sent without waiting for the insert.
Write failure on the request path logs `api_log.write.failed` and does not
replace the response.

SSH key login not loaded → **Response** `503`:

```json
{ "error": "Debug is not configured" }
```

Missing or non-matching bearer → **Response** `401`:

```json
{ "error": "Unauthorized" }
```

Present `accountId` that is not a UUID → **Response** `400`:

```json
{ "error": "Invalid account" }
```

`before` without `beforeId`, `beforeId` without `before`, a non-date `before`,
or a `beforeId` that is not a UUID → **Response** `400`:

```json
{ "error": "Invalid cursor" }
```

Store failure → **Response** `503`:

```json
{ "error": "Log is unavailable" }
```

Success → **Response** `200`:

```json
{
  "logs": [
    {
      "id": "<uuid>",
      "createdAt": "2026-09-19T15:16:52.530Z",
      "method": "POST",
      "path": "/conversations/<uuid>",
      "status": 200,
      "ms": 8,
      "accountId": "<uuid>",
      "authKind": "session",
      "operator": null,
      "clientIp": null,
      "clientCountry": null,
      "cfRay": null,
      "userAgent": null,
      "acceptLanguage": null,
      "origin": null
    }
  ],
  "hasMore": false
}
```

`authKind` is `session`, `debug`, or `none` (older rows may hold `spend`; a Bearer equal to `SPEND_API_TOKEN` is now `none`). `accountId` is the
session account when `authKind` is `session`; otherwise JSON `null`.
`operator` is the operator name when the request carried a key token of the
operator login with SSH keys (`authKind` `debug`); every other request has JSON `null`.
`clientIp`, `clientCountry`, `cfRay`, `userAgent`, `acceptLanguage`, and
`origin` are always present and are JSON `null` when that header is missing
or fails validation. `clientIp` is the checked client address:
`CF-Connecting-IP` when it is an IPv4 or IPv6 address and the transport peer is
a trusted proxy (`TRUSTED_PROXY_CIDRS`), otherwise the address of a peer that is
no trusted proxy, whatever the header says. It is JSON `null` when a trusted
proxy names no valid client or the peer is unknown. `clientCountry` is `CF-IPCountry`, uppercased, when it
is two letters or digits. `cfRay` is `CF-Ray` when it is 16 hex digits, a
hyphen, and three letters. `userAgent` and `acceptLanguage` are those
headers with controls removed and at most 200 characters. `origin` is an
`https` origin, or `http://localhost` or `http://127.0.0.1`, with an
optional port. An empty log returns `"logs": []` and `"hasMore": false`. When `DATABASE_URL` is unset the default
in-memory store starts empty; when set, rows come from Postgres `api_log`.

Environment:

| Variable                                               | Meaning                                                                                |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                         | When set, audit rows are stored in Postgres; when unset, in-memory only.               |
| `DEBUG_ALLOWED_SIGNERS_DIR`, `DEBUG_SIGNING_NAMESPACE` | SSH key login whose key tokens open this route. Not loaded → 503; process still boots. |

### `POST /diagnostics`

Public ingest of one client diagnostic. No session and no debug bearer.
The body is a JSON object. Any key other than the ones below is rejected.
Required `event` matches `client.` plus 1–60 characters from `a-z`, digits,
and `.`. Optional fields are omitted when absent and rejected when present
but invalid:

- `name` — 1–40 letters (`A-Z` / `a-z`).
- `message` — 1–120 characters from letters, digits, `.`, `_`, `:`, space,
  and `-`. A slash is rejected.
- `prfPresent` — boolean. This is presence only, never the PRF bytes.
- `challengeId` — 64 lowercase hex digits.
- `accountId` — UUID.
- `stage` — `register`, `authenticate`, `seed`, `login`, or `unhandled`.
- `status` — integer from 100 through 599.
- `path` — string. `requestLogPath` rewrites a `/view/<segment>` prefix to
  `/view/:viewKey` and a `/me/held-shares/<segment>` prefix to
  `/me/held-shares/:id`. The result is rejected when it contains `?` or 32 or
  more lowercase hex digits (`0-9`, `a-f`) in a row. Uppercase letters are
  not treated as hex.

A valid body is stored as a `client` row and the response is **204** with an
empty body. Rows are kept with no TTL and no DELETE. The stored fields never
include PRF output, the recovery phrase, a session token, a view key, nsec,
Authorization, Cookie, a WebAuthn challenge, attestation, or signatures.
`User-Agent` is not a body field. The server may store it as `userAgent`
after stripping controls and truncating to 200 characters. An empty result
is omitted. The server also stores `clientIp`, `clientCountry`, `cfRay`,
`acceptLanguage`, and `origin` when those request headers validate, using
the same rules as `api_log`. Those names are not body keys. Absent values
are omitted.

Invalid JSON or a field outside the allowlist → **Response** `400`:

```json
{ "error": "Invalid diagnostics" }
```

There is no per-IP limit: reports arrive through the app's same-origin
proxy, so every member would share the proxy's address. More than 600
accepted reports globally in 60 seconds → **Response** `429`:

```json
{ "error": "Too many diagnostics" }
```

The refused report is not stored. At most one `diagnostics.rate_limited`
server row is written per window. A failed insert does not consume a slot.

Insert failure → **Response** `500`:

```json
{ "error": "Log is unavailable" }
```

When `DATABASE_URL` is set, rows are stored in Postgres `diagnostic_event`.
When unset, the process uses an in-memory store.

### `GET /debug/diagnostics`

Operator listing of diagnostic rows (`diagnostic_event`). Authenticated with
`Authorization: Bearer` with an operator key token of level `read` or higher (a lower key token → `403`). This is not an end-user
session. Rows are newest-first (`createdAt` descending, then `id`), capped
at **200**. `source` is `server` or `client`. `fields` holds allowlisted
scalars only. The same values excluded from `POST /diagnostics` are never
stored. Rows are kept with no TTL and no DELETE.

A `server` row holds the fields as the code passed them, including the
recipient `address` of `spend.ping.ok`, `spend.ping.skipped`,
`spend.ping.failed`, the `invoice.*` events of the gift invoice issue,
`lightning_address.resolved`, and `lightning_address.resolve_failed`. The
JSON line the process prints for the same event does not carry the address.
There `address` is replaced by `addressRef`: the first 12 lower-case hex
characters of HMAC-SHA256 over the lower-cased address, keyed with the
trimmed `SPEND_API_TOKEN` (it authenticates no request; it also keys the public payment ids and cursors of `GET /fond/payments`). While `SPEND_API_TOKEN` is unset or blank the line
prints `"address": "[address]"` and no `addressRef`. In every other string
field of the printed line, an email-shaped part (`local@domain.tld`, the `@` literal or written `%40`) is
replaced by `[address]`. The request client fields are printed unchanged.

SSH key login not loaded → **Response** `503`:

```json
{ "error": "Debug is not configured" }
```

Missing or non-matching bearer → **Response** `401`:

```json
{ "error": "Unauthorized" }
```

Store failure → **Response** `503`:

```json
{ "error": "Log is unavailable" }
```

Success → **Response** `200`:

```json
{
  "logs": [
    {
      "id": "<uuid>",
      "createdAt": "2026-09-28T12:22:00.000Z",
      "source": "client",
      "event": "client.passkey.register.begin",
      "fields": { "stage": "register" }
    }
  ]
}
```

An empty log returns `"logs": []`. When `DATABASE_URL` is unset the default
in-memory store starts empty; when set, rows come from Postgres
`diagnostic_event`.

Environment:

| Variable                                               | Meaning                                                                                |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                         | When set, diagnostic rows are stored in Postgres; when unset, in-memory only.          |
| `DEBUG_ALLOWED_SIGNERS_DIR`, `DEBUG_SIGNING_NAMESPACE` | SSH key login whose key tokens open this route. Not loaded → 503; process still boots. |

### `GET /debug/contacts`

Operator listing of private in-app contact messages. Authenticated with
`Authorization: Bearer` with an operator key token of level `read` or higher (a lower key token → `403`). This is not an end-user
session. Contacts are never listed on a member-facing route.

SSH key login not loaded → **Response** `503`:

```json
{ "error": "Debug is not configured" }
```

Missing or non-matching bearer → **Response** `401`:

```json
{ "error": "Unauthorized" }
```

Store failure → **Response** `503`:

```json
{ "error": "Contact is unavailable" }
```

Success → **Response** `200`:

```json
{
  "contacts": [
    {
      "id": "<uuid>",
      "accountId": "<uuid>",
      "name": "Ada",
      "text": "Hello",
      "createdAt": "2026-08-29T12:00:00.000Z"
    }
  ]
}
```

Contacts are newest-first (`createdAt` descending, then `id`), capped at
**200**. An empty mailbox returns `"contacts": []`. When `DATABASE_URL` is
unset the default in-memory store starts empty; when set, rows come from
Postgres `contact`.

Environment:

| Variable                                               | Meaning                                                                                |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                         | When set, contacts are stored in Postgres; when unset, in-memory only.                 |
| `DEBUG_ALLOWED_SIGNERS_DIR`, `DEBUG_SIGNING_NAMESPACE` | SSH key login whose key tokens open this route. Not loaded → 503; process still boots. |

### `GET /debug/invoices`

Operator listing of all `message_invoice` attempts (forum
`POST /messages/:id/invoice` and conversation `POST /conversations/:id/invoice`).
Authenticated with `Authorization: Bearer` carrying an operator key token of level `read` or higher (a lower key token → `403`). This is not
an end-user session.

SSH key login not loaded → **Response** `503`:

```json
{ "error": "Debug is not configured" }
```

Missing or non-matching bearer → **Response** `401`:

```json
{ "error": "Unauthorized" }
```

Store failure → **Response** `503`:

```json
{ "error": "Messages are unavailable" }
```

Success → **Response** `200`:

```json
{
  "invoices": [
    {
      "id": "<uuid>",
      "createdAt": "2026-08-30T12:00:00.000Z",
      "messageId": "<uuid>",
      "payerAccountId": "<uuid>",
      "authorAccountId": "<uuid>",
      "amountSats": 21,
      "lightningAddress": "ada@21.gifts",
      "zapRequest": { "kind": 9734 },
      "result": "ok",
      "httpStatus": 200,
      "pr": "lnbc21n1...",
      "paymentHash": "<64-hex>",
      "description": null,
      "descriptionHash": "<64-hex>",
      "isNip57Invoice": true,
      "lnurlResponse": { "pr": "lnbc21n1...", "status": "OK" },
      "conversationId": null,
      "conversationMessageId": null,
      "fiatPinned": false,
      "fiatSpotChecked": false,
      "amountUsd": null,
      "amountChf": null,
      "amountEur": null,
      "amountPhp": null
    }
  ]
}
```

`lnurlResponse` is the raw LNURL callback JSON object, or `null` when none
was stored. Rows are newest-first, capped at **200**. Never includes nsec.
`serializeInvoice` includes `conversationId` and `conversationMessageId`
(`null` on forum invoices), plus `fiatPinned`, `fiatSpotChecked`, and
`amountUsd`, `amountChf`, `amountEur`, and `amountPhp` (`null` when unset).
`fiatSpotChecked` is `true` only when `message_invoice.fiat_spot_checked` is
true (the server checked or priced the pinned amounts at mint) and `false`
for NULL and false, so an operator sees why `POST /debug/invoices/settle`
answers `A gift to this credit needs a checked amount`. A forum attempt can carry
shown amounts with `fiatPinned: false` only when `POST /messages/:id/invoice`
refused it before or by the spot check, with 400 or 503 (`bad_body` for
invalid text, above the spot, or without the currency of a collecting fiat
credit, or `spot_unavailable`); such a row has `pr` null and never settles. A
row refused later keeps the checked amounts with `fiatPinned: true` and also
never settles: only `ok` rows do. On a gift sent without amounts to
a fiat credit that is still collecting, `fiatPinned: true` amounts are the
server's spot value of the sats, not amounts the payer was shown.
`result` is one of `ok`, `noZap`, `not_zap`, `unreachable`, `no_event`,
`no_author`, `no_key`,
`sign_failed`, `rate_limited`, `bad_body`, `not_found`, `self_heart`,
`self_reply`, `credit_closed`, `heart_unavailable`, `spot_unavailable`, and
`replaced_bill_unpaid`. The last is no attempt: it records that an expired
repayment invoice for a wallet its giver has replaced is known to be unpaid
(see `POST /messages/:id/repayment`), with the payment hash of that invoice and
`pr` null. `isNip57Invoice` is
true only when `descriptionHash` equals SHA-256 of the zap-request JSON string
(serialised with NIP-01 field order `id, pubkey, created_at, kind, tags,
content, sig`) sent as LNURL `nostr=`. Failure rows have `pr` null and
`isNip57Invoice` false, except `not_zap` which stores the rejected BOLT11
(`pr` set, `isNip57Invoice` false). When `DATABASE_URL` is unset the in-memory
store starts empty.

Environment:

| Variable                                               | Meaning                                                                                |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                         | When set, attempts are stored in Postgres `message_invoice`.                           |
| `DEBUG_ALLOWED_SIGNERS_DIR`, `DEBUG_SIGNING_NAMESPACE` | SSH key login whose key tokens open this route. Not loaded → 503; process still boots. |

### `POST /debug/invoices/settle`

Operator-only manual settlement for a successful member-created forum invoice
whose LNURL provider never published its NIP-57 receipt. It does not attribute
or entitle an external payer. The request body is:

```json
{
  "paymentHash": "<64-hex>",
  "note": "Wallet history checked by operator",
  "preimage": "<optional 64-hex>"
}
```

`paymentHash` and `note` are required strings. `note` is trimmed and must be
1–8000 characters without C0/DEL controls. `preimage` must be absent or a
string; when present it must be 32-byte hex whose SHA-256 equals
`paymentHash`. The optional proof reflects production wallet behaviour:
wallet-internal payments can display a “preimage” that does not hash to the
invoice. In that case the matching operator credential plus the durable operator
note is the settlement authority.

Success → **Response** `200` (never includes the note or preimage):

```json
{
  "receiptId": "<64-hex synthetic event id>",
  "messageId": "<uuid>",
  "amountSats": 210000,
  "resumed": false
}
```

Under the advisory message lock and one transaction, a normal credit persists
the payment-hash claim, message receipt credit, and indexed synthetic kind:9735
ingest atomically. Its ingest contains `manual=debug-settle` and the note (plus
`preimage` only when it was supplied and verified). A failed normal-credit
write leaves none of those rows visible, so a retry is fresh and returns
`resumed: false`. Only a pre-existing legacy partial state in which the
synthetic receipt was already credited but its ingest is absent is resumed;
that repair does not credit again and returns `resumed: true`. On a fiat
credit that is still collecting, the resumed ingest row is the giver's amount,
so the resume is held to the same rule as a fresh settle: it writes the row
only with an invoice pinned with amounts the server checked at mint
(`fiat_spot_checked` true) in the credit currency, never with an unchecked pin
or the settle-time spot, and otherwise answers the same 409 and writes no
claim, payer, or ingest row.

For a `repay:<day>:<accountId>` invoice, the locked transaction stores the
claim with a legacy full-share `message_repayment`; for a
`repayp:<day>:<accountId>:<partIndex>:<units>:<shareUnits>` invoice, it stores
the claim with the exact canonical `message_repayment_part`. Neither credits
the ask, and a repayment-row conflict leaves no new claim. Their indexed
synthetic ingest is written subsequently and remains retryable. On a member
note a non-repayment settlement then fans out `notifyZap` and inserts the payer
gift-reply from the original zap request. On the official platform profile
note it skips
`notifyZap` and treats the zap comment as a compose post/reply (`sats` 0)
gated by `forum.post` only (operator settle does not pass `postLimiter`
or `replyLimiter`; limiter denial applies to worker ingest that shares the
`POST /messages` limiters: the top-level budget when the created note is
top-level, including an `inReplyTo:` target reset to top-level, and the reply
budget when it is a reply; a payer at least `software_developer` (`software_developer`, `initiator`, `founder`) is
exempt). Missing `forum.post` fields dequeue the receipt without creating a row.
A created top-level post fans out `notifyForumPost` and `spendPing` only
when `eligibleToday` (same gate as `POST /messages`; ineligible logs
`spend.ping.skipped` / `not_eligible`), a reply fans out `notifyForumReply`.

Once a settlement commits, the durable payment-hash claim prevents a later
real receipt or message deletion from allowing another credit; for a repayment
it also survives a subsequent ingest-write failure. A failed fresh normal
credit leaves neither a claim nor credited sats. A later real receipt after a
committed settle is persisted as `rejected` / `settled`. A payment hash already
owned by another receipt or represented by any indexed ingest cannot be
settled manually. Payer lookup runs before settlement. If it throws, the failure
is logged and settlement continues without payer data: payer fields are omitted
from the notification and the gift-reply is skipped. Note-author lookup runs
**before** `claimZapPayment`;
a throw there fails the settle with no claim, receipt, or ingest.

Failures:

- malformed JSON/body field types → `400 { "error": "Invalid body" }`
- malformed payment hash or supplied preimage → `400 { "error": "Invalid payment hash or preimage" }`
- invalid note → `400 { "error": "Invalid note" }`
- supplied preimage/hash mismatch → `400 { "error": "Preimage does not match payment hash" }`
- no usable successful invoice → `404 { "error": "Invoice not found" }`
- conversation invoice → `409 { "error": "Conversation invoices cannot be settled" }`
- missing/hidden target message → `404 { "error": "Message not found" }`
- already indexed/settled payment → `409 { "error": "Already settled" }`
- a normal credit to a fiat credit that is still collecting, fresh or resumed,
  held to the receipt rule of that credit. The operator settles after the receipt window,
  so the payment was made some time before the settle and its time is not
  known; no stored spot, however fresh, prices it. An unpinned invoice
  (`fiatPinned: false`, e.g. minted before the mint rule) →
  `409 { "error": "A gift to this credit needs a checked amount" }`; a pinned
  invoice without the credit currency →
  `409 { "error": "A gift to this credit needs an amount in its currency" }`
  (the same text as the 400 of `POST /messages/:id/invoice`);
  a pinned invoice whose amounts the server never checked
  (`fiat_spot_checked` not `true`, e.g. minted before the release that added
  the column; `GET /debug/invoices` shows `fiatPinned` and `fiatSpotChecked`) →
  `409 { "error": "A gift to this credit needs a checked amount" }`.
  None of them stores, credits, or claims anything, so the settle can be repeated
  once the credit stopped collecting. A refused resume keeps its already
  credited receipt without payer or ingest row.
- store failure, including the direct ingest write, or a thrown note-author lookup → `503 { "error": "Messages are unavailable" }`

SSH key login not loaded returns 503; a missing or bad Bearer returns 401.
Repayment ingest writes are outside their locked settlement boundary and are
retryable; a normal credit's ingest is inside its atomic boundary. Post-credit
effects run afterward, and their failures are logged and suppressed. The claim
remains the payment's tombstone.

### `GET /debug/zap-ingests`

Operator listing of kind:9735 ingest decisions (`indexed` or `rejected`).
Authenticated with `Authorization: Bearer` carrying an operator key token of level `read` or higher (a lower key token → `403`). This is not
an end-user session.

SSH key login not loaded → **Response** `503`:

```json
{ "error": "Debug is not configured" }
```

Missing or non-matching bearer → **Response** `401`:

```json
{ "error": "Unauthorized" }
```

Store failure → **Response** `503`:

```json
{ "error": "Messages are unavailable" }
```

Success → **Response** `200`:

```json
{
  "ingests": [
    {
      "id": "<uuid>",
      "createdAt": "2026-08-30T12:00:00.000Z",
      "receiptId": "<64-hex>",
      "noteEventId": "<64-hex>",
      "messageId": "<uuid>",
      "outcome": "indexed",
      "reason": null,
      "amountSats": 21,
      "receiptPubkey": "<64-hex>",
      "receipt": { "id": "<64-hex>", "kind": 9735 }
    }
  ]
}
```

Rows are newest-first, capped at **200**. Never includes nsec. When
`DATABASE_URL` is unset the in-memory store starts empty.

Environment:

| Variable                                               | Meaning                                                                                |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                         | When set, ingest rows are stored in Postgres `nostr_zap_ingest`.                       |
| `DEBUG_ALLOWED_SIGNERS_DIR`, `DEBUG_SIGNING_NAMESPACE` | SSH key login whose key tokens open this route. Not loaded → 503; process still boots. |

### `GET /debug/messages`

Operator listing of every persisted forum row (top-level **and** replies,
live **and** soft-hidden). Authenticated with `Authorization: Bearer`
with an operator key token of level `read` or higher (a lower key token → `403`). Public hide does not apply. Cap 200, newest-first.
JSON `{ "messages": [ … ] }` via `serializeDebugMessage`, including
`nostrEvent`, `claimedUntil`, `contentFp`, photo MIME/byte lengths,
stored `goalSats` (JSON `null` when unset), `goalRepayable: true` only when
the stored column is true (omitted when null; never false), `goalFundedAt` as
an ISO-8601 string only when `goal_funded_at` is set (omitted otherwise),
`goalClosedAt` as
an ISO-8601 string only when `goal_closed_at` is set (omitted otherwise),
`goalTermDays` only when the stored column is not null (omitted when null),
`goalCurrency`,
`goalAmount`, and the four `goalAmount*` snapshots when `goalCurrency` is
stored (omitted on a legacy row; a snapshot may be null), and always-present
`placeLat`, `placeLng`, `placeLabel`, `placeStreet`, `placeHouseNumber`,
`placePostalCode`, `placeCity`, `placeCountry`, and `shopAccountId`
(JSON `null` when unset). Never
includes nsec or photo/video payloads.

SSH key login not loaded → **Response** `503`:

```json
{ "error": "Debug is not configured" }
```

Missing or non-matching bearer → **Response** `401`:

```json
{ "error": "Unauthorized" }
```

Store throw → **Response** `503`:

```json
{ "error": "Messages are unavailable" }
```

### `GET /debug/messages/:id`

Operator single-note fetch. Soft-hidden rows are **200** with `deletedAt` /
`deletedBy` / `text`. Unknown or non-UUID id → **Response** `404`:

```json
{ "error": "Not found" }
```

Same operator gate as `GET /debug/messages`. Body is the debug object
(not wrapped), including `nostrEvent`, `claimedUntil`, `contentFp`, photo
MIME/byte lengths, stored `goalSats` (JSON `null` when unset),
`goalRepayable: true` only when the stored column is true (omitted when null;
never false), `goalFundedAt` as an ISO-8601 string only when `goal_funded_at`
is set (omitted otherwise), `goalClosedAt` as an ISO-8601 string only when `goal_closed_at`
is set (omitted otherwise), `goalTermDays` only when the stored column is not
null (omitted when null), `goalCurrency`, `goalAmount`, and the four `goalAmount*`
snapshots when `goalCurrency` is stored (omitted on a legacy row; a snapshot
may be null), and always-present `placeLat`, `placeLng`, `placeLabel`,
`placeStreet`, `placeHouseNumber`, `placePostalCode`, `placeCity`,
`placeCountry`, and `shopAccountId` (JSON `null` when unset). Never
includes nsec or photo/video payloads.

Store throw → **Response** `503`:

```json
{ "error": "Messages are unavailable" }
```

### `GET /debug/messages/:id/photo`

Operator JPEG/PNG/WebP bytes, **including** soft-hidden notes. Same
`Content-Type` / `Content-Disposition` / CORS as public
`GET /messages/:id/photo`. Missing row, no photo, or non-UUID id →
**Response** `404`:

```json
{ "error": "Photo not found" }
```

Same operator gate as `GET /debug/messages`.

Store throw → **Response** `503`:

```json
{ "error": "Messages are unavailable" }
```

### `GET /debug/messages/:id/photo/1.jpg`

Operator extra still (indices 1–9), including `.jpeg` / `.png` / `.webp`.
Same operator gate as `GET /debug/messages/:id/photo`. Soft-hidden
rows with an extra still are **200**. Missing extra, missing row,
non-UUID id, or a file that does not match
`^([1-9])\.(jpg|jpeg|png|webp)$` → **Response** `404`:

```json
{ "error": "Photo not found" }
```

### `PUT /debug/messages/:id/video`

Operator restore of missing forum-video bytes for an **existing**
`hasVideo` row. Authenticated with `Authorization: Bearer` carrying an operator key token of level `write` or higher (a lower key token → `403`). This is not an end-user session. The raw body is
`decodeForumVideo`'d and written under `MEDIA_DIR`; the handler does
not insert a message row or change columns.

SSH key login not loaded → **Response** `503`:

```json
{ "error": "Debug is not configured" }
```

Missing or non-matching bearer → **Response** `401` (checked before the
body is read):

```json
{ "error": "Unauthorized" }
```

Non-UUID or unknown id → **Response** `404`:

```json
{ "error": "Not found" }
```

Row has no video, or stored MIME missing → **Response** `409`:

```json
{ "error": "Message has no video" }
```

Decoded type extension does not match the stored MIME → **Response**
`409`:

```json
{ "error": "Video type does not match" }
```

Empty, oversize, or unrecognized bytes → **Response** `400`:

```json
{ "error": "Expected a video body" }
```

Store or disk write throws → **Response** `503`:

```json
{ "error": "Messages are unavailable" }
```

Success → **Response** `204` with an empty body. Public
`GET /messages/:id/video.mp4` (or `.mov` / `.webm` matching the stored
type) can then serve the file.

Environment:

| Variable                                               | Meaning                                                                                |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| `DEBUG_ALLOWED_SIGNERS_DIR`, `DEBUG_SIGNING_NAMESPACE` | SSH key login whose key tokens open this route. Not loaded → 503; process still boots. |
| `MEDIA_DIR`                                            | Directory the bytes are written to. Required at boot.                                  |

### `POST /debug/messages/:id/restore`

Operator unhide of a soft-hidden forum note. Authenticated with
`Authorization: Bearer` with an operator key token of level `write` or higher (a lower key token → `403`). This is not an end-user
session and not a moderator UNHIDE. Calls `markUndeleted`: the
inverse of `markDeleted`'s cascade (clears `deletedAt` / `deletedBy` on
the hidden target and stamp-matched **direct** children; already-live
target is a no-op for children). Does not recreate the row via
`POST /messages`, does not `DELETE FROM message`, and does not unlink
media, invoices, zap receipts, Nostr, text, or photo. It also removes a
pubkey block whose `message_id` is this restored id. Restoring a different row
hidden by that block's external-author cascade makes that row visible again but
does not remove the block; the pubkey stays blocked and its new gift-replies
and inbound replies keep being rejected. Restoring the original
block-triggering row removes the block but does not automatically unhide rows
hidden by its cascade. Those rows are restored individually.

An operator key token of level `write` or higher; a lower key
token → **403** `{ "error": "Forbidden" }`.

SSH key login not loaded → **Response** `503`:

```json
{ "error": "Debug is not configured" }
```

Missing or non-matching bearer → **Response** `401`:

```json
{ "error": "Unauthorized" }
```

Non-UUID or unknown id → **Response** `404`:

```json
{ "error": "Not found" }
```

Store throw → **Response** `503`:

```json
{ "error": "Messages are unavailable" }
```

Success (hidden or already-live existing id) → **Response** `204` with an
empty body. Public `GET /messages/:id` can then serve the note. Logs
`debug.messages.restored` with `{ messageId }` only (never text, never
`deletedBy`). Store throw logs `debug.messages.restore_failed`. Used by
`gifts-debug restore`.

### `GET /debug/external-pubkeys`

Operator inspection of external Nostr identities. Authenticated with
`Authorization: Bearer` with an operator key token of level `read` or higher (a lower key token → `403`), using the same not-configured
**503** and missing/mismatched bearer **401** semantics as the other debug
routes. This is the only HTTP response that intentionally exposes these
external pubkeys.

Returns **200** `{ "zappers": [ … ], "blocked": [ … ] }`. `zappers` rows are
`{ pubkey, receiptEventId, createdAt }`; `blocked` rows are
`{ pubkey, blockedAt, blockedBy, messageId }`. Each list is independently
newest-first and capped at 200; equal timestamps are ordered by `pubkey`
descending in both the in-memory and Postgres stores. Store failure returns **503**
`{ "error": "External pubkeys are unavailable" }`. The operator helper is
`gifts-debug external-pubkeys [--raw]`.

### `GET /push/vapid-public`

Bearer session. Returns the VAPID **public** key the browser needs for
`pushManager.subscribe`. Missing VAPID env → **503** after session check
(the process still boots). No cookies.

No/invalid session → **Response** `401`:

```json
{ "error": "Unauthorized" }
```

VAPID not configured → **Response** `503`:

```json
{ "error": "Push is not configured" }
```

Success → **Response** `200`:

```json
{ "publicKey": "<url-safe-base64>" }
```

### `POST /me/push-subscriptions`

Bearer session. Upserts a browser PushSubscription for the account
(`endpoint` unique; rebinds if another account held it) and binds it to the
bearer session of this request (a re-POST from another session rebinds it).
Notifications reach the endpoint only while that session is valid. Once the
session expires, is removed, or its account is refused sessions, the push
worker deletes the subscription instead of sending to it.

No/invalid session → **401** `{ "error": "Unauthorized" }`.
VAPID not configured → **503** `{ "error": "Push is not configured" }`.
Invalid body (`endpoint` not an https URL, or missing `keys.p256dh` /
`keys.auth`) → **400** `{ "error": "Invalid subscription" }`.

Success → **Response** `200`:

```json
{ "endpoint": "https://push.example/device", "createdAt": "2026-08-30T12:00:00.000Z" }
```

### `DELETE /me/push-subscriptions`

Bearer session. Body `{ "endpoint": "https://…" }`. Removes that device
for this account only.

No/invalid session → **401**. VAPID not configured → **503**. Missing or
blank `endpoint` → **400** `{ "error": "Invalid subscription" }`. Unknown
endpoint for this account → **404** `{ "error": "Not found" }`.

Success → **Response** `200`:

```json
{ "ok": true }
```

### `POST /me/wallet/report`

Bearer required. The app sends this after each successful wallet sync while
the member is signed in, at least after login, after a payment, and every few
minutes while the app is open. The first report after install sends the
whole payment history in pages of at most 200; later reports send only
payments the api has not acknowledged yet.

**Request** (`Content-Type: application/json`, at most 1 MiB):

```json
{
  "balanceSats": 12345,
  "syncedAt": "2026-10-07T08:00:00.000Z",
  "payments": [
    {
      "id": "sdk-payment-id",
      "direction": "out",
      "status": "completed",
      "amountSats": 21,
      "feeSats": 0,
      "timestamp": 1791360000,
      "method": "lightning",
      "paymentHash": "<64 hex>",
      "invoice": "lnbc… | spark1…",
      "destination": "alice@21.gifts | domain | Spark address | on-chain address | txid",
      "description": "memo",
      "lnurlComment": "comment"
    }
  ]
}
```

- `balanceSats` (required) and every sat amount: safe integer, `0` to
  `2100000000000000` (21 million BTC).
- `syncedAt` and `timestamp`: ISO-8601 instant string (date, time, and `Z` or a
  numeric offset; a date alone, a locale string, or an impossible calendar
  value such as February 30 is refused, not rolled over), or a number (below `1e11` it is
  epoch seconds, otherwise epoch milliseconds); not before 2009-01-03 and not
  more than 5 minutes in the future.
- `payments` is optional (missing = `[]`), at most 200 entries.
- Per payment, required: `id` (1–256 characters, not secret-shaped), `direction` (`in` / `out`),
  `status` (`pending` / `completed` / `failed`), `amountSats`, `timestamp`,
  `method` (lower-cased, then one word of `[a-z][a-z0-9_]{0,31}`, e.g. `lightning`,
  `spark`, `onchain`, `token`).
  `feeSats` missing or `null` is `0`. A payment that fails a required rule is
  skipped and not acknowledged; the rest of the report is stored.
- Optional detail fields: `paymentHash` (64 hex), `invoice` (≤ 4096),
  `destination` (≤ 512), `description` (≤ 640), `lnurlComment` (≤ 640). A
  value that is missing, too long, holds control characters, or has the shape
  of secret material (a token starting with `nsec1…` or an extended private
  key prefix, or a run of at least 12 consecutive recovery-phrase-shaped words
  in any BIP-39 language (3–9 non-CJK letters, or 1–8 CJK or Hangul characters)
  anywhere in the value) is stored as `null`.
- Every other field is ignored and never stored or logged. A `preimage` is not
  read even when the app sends one; the app does not send it.
- The payment id and every detail field are also screened inside encoded
  tokens: every memo of a Spark address or invoice (each protobuf field on its
  own, repeated and nested fields included at any depth, read leniently so a
  malformed field cannot hide earlier ones; pathological nesting counts as
  secret), every description tag of a BOLT11, the payload
  of any bech32 or bech32m token (read as printable ASCII and as UTF-8), and any WIF private key (Base58Check). A detail field that holds secret
  material there is stored as `null`, and a payment with such an id is skipped,
  so an encoded invoice cannot carry a recovery phrase into storage.
- Screened text is NFC-normalised (so the decomposed form of the official
  wordlists counts) and also read percent-decoded (runs of `%XX` as UTF-8, `+`
  as a space), as in LNURL query strings.
- Limit of the shape screening: it finds key tokens and recovery-phrase word
  runs, also inside canonical encodings (Spark and BOLT11 memos, bech32 and bech32m
  payloads). It is a safety net against accidental exposure (a phrase typed or
  pasted into a memo), not against a client that deliberately obfuscates a
  secret (base64, XOR, protobuf groups, or unusual token boundaries); the
  allow-list and the client contract cover that. A raw 32-byte value (hex or base64) looks exactly like the payment
  hashes, transaction ids, payment ids and NIP-57 zap requests (64-hex keys and
  ids) this route collects, so it is not screened by shape. Such values are
  kept out by the allow-list (secret-named fields are never read) and by the
  app, which never sends a preimage, seed, PRF output or key.

The api stores one row in `wallet_balance_snapshot` per report, associated
with the account's current verified wallet key (or null only when no wallet is
verified), and upserts
each payment into `wallet_payment` by `(account, id)`. Re-sending a payment
is harmless: status, amounts, method, time, category, and counterparty are
overwritten (so `pending` becomes `completed`), detail fields keep their
stored value when the new report has none, `first_seen_at` (the observation
time of the report that first stored the payment) never changes,
and `updated_at` changes only when a stored value changes. A report observed
before the latest accepted report of that payment (a slower concurrent request,
or a stale second device) does not overwrite it; every accepted report advances
the watermark `last_observed_at`, also when it changes nothing.

**Category** (computed on every insert and update, first match wins; the
reporting account itself never counts as the counterparty):

1. a forum or conversation invoice the api issued (by payment hash, trying the
   field, then the BOLT11, then the `zap:` memo of a Spark invoice) → `gift`, or
   `platform` when the other side is the platform account;
2. a zap receipt the api indexed → `gift` / `platform` the same way;
3. a point-of-sale charge (recorded BOLT11 hash, or the `pos:` memo of a Spark
   invoice) → `shop`;
4. a member of this deployment, by own-host Lightning address
   `<username>@<host of PUBLIC_BASE_URL>`, by the identity key of a Spark
   address or invoice, or by a raw Spark public key → `platform` for the
   platform account, `shop` for a member with a live `#21GiftsShop` note,
   otherwise `member`;
5. otherwise `onchain` (`method` `onchain` / `bitcoin`), `outside_lightning`
   (`method` `lightning` / `bolt11` / `lnurl`, a foreign Lightning address, or
   an `ln…` invoice), or `unknown`.

`counterpartyAccountId` is set whenever one of steps 1–4 resolves an account.
A later report never turns a resolved category (steps 1–4) back into a
fallback one (step 5): a re-send with fewer details keeps the stored category
and counterparty.

**Pairing by transfer id.** A wallet can report an internal Spark transfer
without any detail (`invoice`, `description`, `paymentHash`, and `destination`
all null), for example the sender's side of a reaction. Both wallets report the
same transfer under the same payment id, so after every stored payment the api
pairs the two sides: when exactly two rows hold that payment id, of opposite
`direction` on two different accounts, and one of them is `unknown` without a
counterparty while the other is not `unknown`, the unresolved row takes:

- `counterpartyAccountId`: the account of the other row;
- `category`: `platform` when that account is the platform account; else
  `gift` when the other row is a `gift`; else `shop` when the other row is a
  shop's own point-of-sale receipt (`shop` without a counterparty); else the
  account named as in step 4 (`shop` for a live `#21GiftsShop` note,
  otherwise `member`).

This works in either order: a categorized row arriving after the unresolved
one fills the earlier row. A row whose own fields resolved a category or a
counterparty is never changed by pairing, and a payment id held by more than
two rows or by two rows of the same direction is not paired. A paired row moves
`updated_at` (never backwards) but not `last_observed_at`. Like any resolved
category, a later re-send without details keeps it.

**Storage.** `wallet_balance_snapshot` and `wallet_payment` (`docs/schema/wallet.sql`), migrated at boot when `DATABASE_URL` is set and covered by `db_change`; in memory otherwise. A balance snapshot is stored once, in its own table: its INSERT is not copied into `db_change` (an UPDATE or DELETE of a snapshot is). A re-send that only advances `last_observed_at` is logged like every other change of a `wallet_payment` row. Every SQL boot runs the pairing once over all stored rows (rows stored before pairing existed) and logs `wallet_payment.pairs_repaired` with `{ repaired }`, the number of changed rows; a second boot changes nothing. A merge deletes a source payment row whose id the surviving account already has and reconciles duplicate viewer rows to the earliest first observation and greatest last observation. Mutable transfer state comes from the newer operator update time when both rows have one (equal times keep the survivor), or from the only row with an operator update time. Only when both times are null, a completed outgoing `transfer` wins over a row without that shape; when both have that shape, the row counted as a shop payment wins if only one qualifies, based on a present creation time and a counterparty key resolving to another account with a live top-level `#21GiftsShop` note. If both or neither qualify, a final state wins over `pending`, then later `last_seen_at` wins, with a tie keeping the survivor. Thus a stored operator update time is never replaced with null. Token projection fields come from the better-resolved duplicate; the merge keeps the maximum duplicate full-sync time, clears a counterparty that is one of the two merged accounts, then moves the rest.

The app report is supplementary and is not the source of truth for complete
wallet history. At boot the api loads one deployment viewer from
`spark_viewer_key`. If absent, it generates a BIP-39 12-word mnemonic while a
fixed Postgres advisory lock is held, derives the 66-hex viewer identity key,
and stores only an AES-GCM envelope in `viewer_mnemonic_ciphertext` under
`NOSTR_NSEC_KEK`, with its KEK id (`NOSTR_NSEC_KEK_ID`, default 1) in
`viewer_kek_id`. KEK rotation replaces a row under another id with a fresh
mnemonic at boot, so `GET /me` then returns the new viewer identity and the
app grants it. Until then the wallet worker reads that wallet through the
retired viewer it granted (`spark_viewer_retired_key`), and previous wallets,
which cannot grant the new viewer, through theirs; see KEK ids and KEK rotation
above. The
mnemonic is never stored in plaintext, logged, or returned; the public identity
is returned by `GET /me`. `db_change` stores only the SHA-256 of
`viewer_mnemonic_ciphertext`, and `GET /debug/db` exposes only its byte length.
A database-free boot creates an ephemeral viewer.
The viewer is read-only and cannot move funds; Spark private mode remains on.

With a database, `wallet-transfer-worker` starts immediately and self-schedules
every 60 seconds without overlapping ticks. This pass as the way a wallet event
reaches the api is a defect against the
[hard rule](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based).
It reads every verified current
wallet and every `previous_wallet`, four wallets at a time, with a 15-second
SDK-call timeout and per-wallet exponential backoff. A current account key is
an owner only when `spark_pubkey_verified_at` is non-null; otherwise resolution
falls through to `previous_wallet` ordered by replacement time and account id.
A first sync pages the
entire transfer history; later syncs overlap the newest creation time by one
hour and use a cursor strictly before the oldest pending row. At least once per
UTC day per wallet it rereads the full history, repairing late-indexed rows and
newly resolvable counterparties. Every real transfer type is requested
explicitly. Raw-page length controls termination: a short page or negative
offset ends the scan, while a repeated offset fails that wallet into backoff.
Direction and amount come from the authoritative non-empty sender/receiver
edges and the leaves attributed to those edges; participant `amountSats` is
never an attribution fallback, and deprecated single-party fields are used
only when both participant lists are empty. Every outgoing recipient reached
by an attributed leaf is retained; a self-transfer retains the wallet's own
key. Outgoing is `completed` only when every reached receiver edge is status 6,
is `cancelled` when any reached receiver is status 7, preserves aggregate
`expired` / `returned`, and otherwise remains `pending`. Incoming is completed
only when every own receiver edge is completed, and receiver cancellation is
stored as `cancelled`. The worker also pages
`getTokenTransactions` from newest to oldest on every tick, stopping
incremental passes after their one-hour/pending-or-unresolved overlap and performing the
complete reread once per UTC day. It stores only the explicit non-secret token
facts listed above. A finalized or cancelled row whose resolved-input count is
smaller than its input count stays in that overlap; an undated one forces a
full token reread. Transfer direction is outgoing only when the wallet owns a
spent previous output resolved by its outpoint or public spent-output id;
revocation secrets are never copied. Incoming and outgoing amounts and
counterparties follow the `wallet_token_transaction` rules above, and invoice
attachment strings are stored in `spark_invoices`. Each primary token page is
stored first; an unresolved input therefore remains incoming. Input-owner
enrichment then advances one bounded lookup step for every unresolved primary
page under its own timeout and keeps
bounded process-local cursor/owner progress across ticks. The cache contains
only allow-listed transaction facts and the outpoints/output ids required for
the lookup, never raw SDK rows or revocation/withdrawal secrets. A cursor is
consumed only after a successful response returns a new non-empty cursor. A
lookup failure evicts that page's progress so the next tick starts a fresh
lookup. A caller timeout retains the cache and its in-flight promise, so a late
result is returned as the next primary page's transactions before that finished
entry is removed; a refreshed page with new unknown input ids reuses and
reopens the lookup. At most 128 unfinished resolutions exist. Capacity never
evicts one: excess pages queue for admission, stay unresolved, and keep the
full-sync watermark open until a slot is served and freed. An enrichment failure
or timeout never prevents token upserts,
catch-up, or the balance snapshot. A daily full-sync watermark is written only
when no page in that full pass still has unresolved inputs. It normalizes
SDK enums into `wallet_transfer`, resolves counterparties against verified current and previous wallet
keys, and writes an owned balance snapshot. Private wallets that have not yet
granted the viewer simply return no transfers. Changed wallets log only
`wallet_transfer.synced { accountId, inserted, updated }`; errors log only
`wallet_transfer.failed { accountId, reason }`. No address, wallet key,
invoice, mnemonic, or amount is logged.

**Read on a paid notice.** A signed, usable `spark_payment_received` notice on
`POST /webhooks/lnurl` asks the worker to read the receiving wallet
(`data.user_pubkey`) at once, so `GET /pos` shows a payment without waiting
for the next pass. Only a key that is a listed current or previous wallet is
read. At most one extra read runs per wallet; a notice while it runs queues
one more read after it, and further notices add nothing. At most four extra
reads run at once; a notice beyond that is dropped and the wallet is read on
the next pass. That a dropped notice waits for the pass is a defect against the
[hard rule](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based).
The read is the same sync as a pass and logs the same events;
it never changes the webhook's answer, authentication, or push. The SQL boot
starts the worker before it builds the app and serves, so every notice can ask
for the read. The notice is not a source of payment data: paid status and
amounts come only from the observed record.

`eligibleToday` additionally requires, from deployment and with no start-day
configuration, `wallet_transfer` rows for that member with direction `out`, type
`transfer`, status `completed`, and at least one external recipient that
resolves to the till account of a live top-level `#21GiftsShop` note. Their
updated time (creation time fallback) must be the payout UTC day or the day
before, and each transfer counts once even when several external recipients
resolve to shops. For a daily payout the summed `amount_sats` must be at least
half the daily grant, rounded up in whole sats from the stored BTC-USD spot
(`FxSpotStore.latest()`, never an external fetch); a missing or unusable spot,
or a roster that decides a skip, fails closed. Moderator stipends keep the
1-sat minimum in the same two-day window. This condition applies to posts,
zap-paid notes, spend pings, Fond gift invoices, operator replay, and
moderator stipends. The one-time welcome gift is exempt
only when server-owned facts show an exactly `verified` non-platform account with no stored
welcome, comment exactly `Welcome`, neither `messageId` nor `groupMessageId`,
and a normalized exact USD `1.00`, and `amountMsat` is at most the server's
`usdToMsat("1.00", spot)` conversion plus the fixed 10% spot-drift tolerance.
The conversion is the same whole-satoshi, half-up conversion used by Fond.
Without a usable current spot, the exception fails closed and the shop-payment
condition is required. The public body has no payout-kind override;
the internal `serverPayoutKind` cannot weaken these checks. Before using the
exception, the API atomically reserves the account's entitlement in the durable,
`db_change`-audited `welcome_invoice_reservation` table. A second active request
is **409** `{ "error": "Welcome invoice already open" }`, even when the account
has a qualifying shop payment; a reservation-store failure is **503** and never
falls through to ordinary eligibility. Issue failure or unpaid expiry releases the row. A
roster `Welcome` with a message id or another amount
is not the exception. A failed decision reports `no_shop_payment`. On every tick,
while the qualifying shop-payment sum in D-1..D meets the daily minimum, the
member is eligible, today's media exists, and no daily payout is recorded today, the worker claims the account/UTC-day key
synchronously before its first asynchronous read and calls `pingTodayMedia`
until a delivery is accepted. Two wallets therefore cannot send the same ping
concurrently. Failed deliveries enter a separate catch-up backoff and
never delay wallet observation, its balance snapshot, or full-sync watermark;
failed and skipped deliveries release the claim (skips retry without error
backoff). Only an accepted account/day remains remembered in the process.
Spend still pays at most once daily. This catch-up finds the qualifying
payment on the timed pass and does not log the find as a defect of the event
path; that is a defect against the
[hard rule](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based).

**Response** `200` `{ "acknowledgedIds": ["sdk-payment-id"] }` — every stored
payment id, once each (a later duplicate in the same report wins).

Errors: `401` `{ "error": "Unauthorized" }`; `429` `{ "error": "Too many requests" }`
after 60 reports from one account in 60 seconds; `413`
`{ "error": "Request body is too large" }`; `400`
`{ "error": "Invalid wallet report" }` (bad JSON, bad balance or sync time,
`payments` not an array or longer than 200); `503`
`{ "error": "Wallet data is unavailable" }` when a lookup or write fails
(logs `wallet_report.write.failed` with `{ accountId }` only).

### `POST /me/wallet/counterparties`

Bearer required. Request `{ "payments": [{ "id", "direction" }] }` has 1–32 entries. Direction is `in` or `out`. Each id is trimmed, as in the wallet report, and must then be 1–256 characters. Extra fields are ignored. Duplicate ids are compared after that trim and the first entry is kept. The returned id is the trimmed value. The body limit is 16384 bytes and the per-account rate limit is 60 per minute.

The caller must have reported the same payment id and direction as completed (`wallet_payment`). The name comes only from the server-observed record: a `completed` `wallet_transfer` row of type `transfer` of the caller's account with that id as `transfer_id` and the same direction, read through the Spark viewer key. Rows of the other Spark operator types (`preimage_swap`, `cooperative_exit`, `utxo_swap`, the swap types and `unrecognized`) never name anyone. Its other side is resolved from `counterparty_pubkey` at read time, the same way as the shop rule: the account with that verified `spark_pubkey`, otherwise the newest `previous_wallet` owner of that key. A transfer whose counterparty keys are not one single key, an unresolved key, and the caller's own account are omitted. Reports of other accounts are never read. A payment the viewer has not observed yet, or that is not `completed` in the observed record, returns no name; the app may ask again later. Multiple accounts are ambiguous and omitted. Missing accounts, platform accounts and accounts without a username or with a blank one are omitted. Response: `200 { "counterparties": [{ "id", "accountId", "username" }] }`.

Errors: `401` `{ "error": "Unauthorized" }`; `429` `{ "error": "Too many requests" }`;
`413` `{ "error": "Request body is too large" }`; `400`
`{ "error": "Invalid counterparty lookup" }` (invalid JSON or request); `503`
`{ "error": "Counterparty lookup is unavailable" }` on store failure (logs
`wallet_counterparties.lookup.failed` with `{ accountId }` only).

### `POST /me/events`

Bearer required. First-party interaction log, stored only in this api's
database. The app batches events (flush about every 10 seconds and when the
page is hidden). Events before login are not collected.

**Request** (at most 64 KiB): `{ "events": [{ "name", "at", "path", "props" }] }`,
at most 50 events.

- `name`: one of `screen_view`, `post_created`, `reply_created`, `gift_sent`,
  `payment_sent`, `payment_failed`, `payment_received_seen`, `pos_charge_created`,
  `pos_charge_paid_seen`, `search`, `shop_opened`, `profile_opened`, `login`,
  `logout`, `signup_completed`, `wallet_open_failed`, `wallet_opened`, `wallet_tour_shown`, `wallet_tour_step`, `wallet_tour_done`, `wallet_move_opened`, `wallet_move_step`, `wallet_move_copied`, `wallet_move_closed`, `wallet_move_done`, `recovery_done`. `logout` is sent while the session is still
  valid, before the app ends it. `recovery_done` is sent once after a social
  recovery sign-in ([docs/social-recovery.md](docs/social-recovery.md)), with
  no props.
- `at`: same instant rules as `syncedAt` above.
- `path`: optional; cut at the first `?` or `#`; must start with `/`, at most
  256 characters; a path that holds secret material anywhere (as written and with
  runs of `%XX` escapes decoded as UTF-8, a malformed escape not hiding the rest;
  a key token or a recovery-phrase run across segments) drops the event.
- `props`: optional flat object, at most 20 keys; key `[A-Za-z][A-Za-z0-9_]{0,39}`;
  value `null`, boolean, finite number, or string up to 200 characters. Keys
  naming secret material or a credential (seed, mnemonic, phrase, preimage,
  private key, secret, PRF, nsec, password, token, authorization, bearer,
  cookie, credential, session, …) and secret-shaped string values are dropped;
  other invalid keys are dropped too.
  The path and string props are also screened inside encoded tokens, as for the
  wallet report. The same limit as for the wallet report applies: a raw 32-byte value under a
  neutral key is not recognisable by shape (event and payment ids look the
  same); the app never puts secret material into events.

An event that fails a rule is dropped and counted; the rest are stored in
`member_event` with the account and the server receive time.

The same event is stored once. The app sends a batch again when it got no
answer, although the first request may have been stored. The row id is a UUID
derived from the account id and the validated event (`name`, `at` in
milliseconds, `path`, and `props` in any key order), and a row whose id is
already stored is skipped, also when the event is twice in one batch. The
first stored row stays as it is, with its receive time. Events that differ in
any of these fields are all stored. Rows stored before this rule have random
ids; duplicates among them stay, and such an event gets one more row when it
is sent again.

Decision (2026-12-30): events of one account that agree in all of these fields,
down to the millisecond, count as one event, even when they come from two
separate actions, for example in two open tabs. The app sends no event id, so
the api cannot tell them from a resend.

**Storage.** `member_event` (`docs/schema/member_event.sql`), migrated at boot when `DATABASE_URL` is set and covered by `db_change`; in memory otherwise.

**Response** `200` `{ "accepted": 3, "dropped": 1 }`. `accepted` counts the
valid events of the request, also those that were already stored, so it is not
the number of new rows. A resent batch gets the same counts when validation
gives the same result; an `at` just beyond the future limit can be dropped
first and accepted later.

Errors: `401` `{ "error": "Unauthorized" }`; `429` `{ "error": "Too many requests" }`
after 30 batches from one account in 60 seconds; `413`
`{ "error": "Request body is too large" }`; `400` `{ "error": "Invalid events" }`
(bad JSON, `events` not an array, more than 50); `503`
`{ "error": "Log is unavailable" }` when the insert fails.

### `POST /debug/push-ping`

Operator enqueue of a test notification. Authenticated with
`Authorization: Bearer` with an operator key token of level `write` or higher (a lower key token → `403`) (not an end-user session).
JSON body `{ "accountId": "<uuid>" }`. Enqueues at most one outbox row
when the account has a stored subscription.

SSH key login not loaded → **503** `{ "error": "Debug is not configured" }`.
Missing or non-matching bearer → **401** `{ "error": "Unauthorized" }`.
VAPID not configured → **503** `{ "error": "Push is not configured" }`.
Missing `accountId` → **400** `{ "error": "Expected a JSON body with an \"accountId\" string" }`.
Unknown account → **404** `{ "error": "Not found" }`.

Success → **Response** `200`:

```json
{ "enqueued": 1 }
```

`enqueued` is `0` when the account has no subscription.

### `POST /debug/push-broadcast`

Operator Web Push broadcast. Authenticated with `Authorization: Bearer`
with an operator key token of level `admin` or higher (a lower key token → `403`) (not an end-user session). JSON body (no other keys):

```json
{
  "title": "Update",
  "body": "Please log in again.",
  "link": "/welcome",
  "usernames": ["alpha", "bravo"],
  "dryRun": false
}
```

- `title`: 1-64 characters after trim, no C0 control character or DEL.
- `body`: 1-240 characters after trim, no C0 control character other than a
  newline, and no DEL.
- `link` (optional, default `/welcome`): a same-site path of at most 200
  characters: one leading `/`, not `//`, no backslash or whitespace.
- `usernames` (optional): 1-200 usernames. Without it the broadcast targets
  every account with a live push subscription.
- `dryRun` (optional): `true` counts the recipients and queues nothing.

Accounts whose notification level is `none` are not queued (`optedOut`).
A push subscription is live while the session that registered it still
authenticates its account, the same rule the push worker sends by. Listed
accounts without a live subscription are not queued (`noSubscription`), and a
dry run counts only live subscriptions. After every session has ended, a
broadcast reaches no one until members sign in again. Each recipient gets one `push_outbox` row whose
`message_id` is the broadcast id; the push worker delivers it with the same
batch, lease, and retry rules as every other notification. The worker looks
into the outbox by timer, every 2 s, which is a defect against the
[hard rule](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based).
The payload is
`{ "type": "zap", "title", "body", "url": link, "tag": "broadcast:<id>" }`.

SSH key login not loaded → **503** `{ "error": "Debug is not configured" }`.
Missing or non-matching bearer → **401** `{ "error": "Unauthorized" }`.
Invalid body → **400** `{ "error": "Expected a JSON body with \"title\" …" }`.
A listed username without an account → **404**
`{ "error": "No account with that username", "usernames": ["…"] }` (the text
of `GET /accounts/by-username/:username`, plus every unknown username);
nothing is queued.
VAPID not configured and not a dry run → **503** `{ "error": "Push is not configured" }`.

Dry run → **Response** `200`:

```json
{ "dryRun": true, "recipients": 2 }
```

Send → **Response** `202`:

```json
{
  "id": "0b6c3f4e-2a1d-4c5b-9e8f-7a6b5c4d3e2f",
  "targeted": 3,
  "queued": 2,
  "optedOut": 1,
  "noSubscription": 0
}
```

### `GET /debug/push-broadcast/:id`

Operator delivery report of one broadcast, read from its `push_outbox` rows:
the rows whose `message_id` is the broadcast id and whose payload tag is
`broadcast:<id>`. Rows of a forum or conversation message with the same id
are not counted. An operator key token of level `read` or higher;
503 only when the SSH key login is not loaded, 401 for any other bearer. An id that
is not a UUID, or that no broadcast row carries (also a broadcast that queued
nothing, or one whose rows the retention removed) → **404**
`{ "error": "Not found" }`.

**Response** `200`:

```json
{
  "id": "0b6c3f4e-2a1d-4c5b-9e8f-7a6b5c4d3e2f",
  "queued": 2,
  "pending": 0,
  "delivered": 1,
  "dropped": 0,
  "failed": 1
}
```

`pending` rows are not finished yet (first try or retry). `delivered` rows
are finished and reached at least one subscription, also when another
subscription of that account failed for good. `dropped` rows were sent to
none because the subscription was removed or gone before the send. `failed`
rows gave up after the retry limit (8 attempts) without reaching any
subscription. Lengths count characters (code points).

### `POST /debug/passkey-renew/reopen`

Operator reopen of the blocking passkey-renew dialog. Authenticated with
`Authorization: Bearer` with an operator key token of level `write` or higher (a lower key token → `403`) (not an end-user session).
JSON body `{ "accountId": "<uuid>" }`. Deletes that account's failed
`passkey_renew_attempt` rows, acknowledged or not. Succeeded and cancelled
rows stay. The account row is unchanged. While `walletRequired` is not true,
`passkeyRenewFailed` and `passkeyRenewClosed` are then both false, so the
next signed-in app open starts again at the explanation.

SSH key login not loaded → **503** `{ "error": "Debug is not configured" }`.
Missing or non-matching bearer → **401** `{ "error": "Unauthorized" }`.
Missing, non-string, or non-UUID `accountId` → **400** `{ "error": "Invalid account" }`.
Unknown account → **404** `{ "error": "Not found" }`.
`walletRequired` true → **409** `{ "error": "Account already has a seed" }` and no delete.
The delete is an ordinary `DELETE` on `passkey_renew_attempt`. The existing
`trg_db_change` row trigger records it. This route does not write `db_change` itself.

Success → **Response** `200`:

```json
{ "deleted": 1 }
```

`deleted` is `0` when the account had no failed row.

### `GET /debug/logins`

Operator read of the login switch (see Login controls). Authenticated with `Authorization: Bearer` carrying an operator key token of level `read` or higher (not an
end-user session); a lower key token → **403** `{ "error": "Forbidden" }`.

SSH key login not loaded → **503** `{ "error": "Debug is not configured" }`.
Missing or non-matching bearer → **401** `{ "error": "Unauthorized" }`.

Success → **Response** `200`:

```json
{
  "open": false,
  "source": "stored",
  "defaultOpen": true,
  "allowlist": [
    { "accountId": "00000000-0000-4000-8000-000000000001", "createdAt": "2026-06-01T12:00:00.000Z" }
  ]
}
```

`source` is `stored` once `PUT /debug/logins` ran and `default` before that
(then `open` equals `defaultOpen` from `LOGINS_OPEN_DEFAULT`). `allowlist` is
oldest first; `createdAt` is ISO 8601.

### `PUT /debug/logins`

Operator set of the login switch. Authenticated with `Authorization: Bearer` carrying an operator key token of level `write` or higher (not an
end-user session); a lower key token → **403** `{ "error": "Forbidden" }`.
JSON body `{ "open": <boolean> }` with no other keys. Stores the value in
`app_setting` (`logins_open`), which wins over `LOGINS_OPEN_DEFAULT` from
then on. Existing sessions are not touched. Logs `debug.logins.set`.

SSH key login not loaded → **503** `{ "error": "Debug is not configured" }`.
Missing or non-matching bearer → **401** `{ "error": "Unauthorized" }`.
Bad JSON, a non-boolean `open`, or another key → **400**
`{ "error": "Expected a JSON body with an \"open\" boolean" }`.

Success → **Response** `200`: the same JSON as `GET /debug/logins`.

### `GET /debug/welcome-sweep`

Operator dry-run of the 15-minute welcome sweep. Authenticated with
`Authorization: Bearer` with an operator key token of level `read` or higher (a lower key token → `403`) (not an end-user session).
Lists every account the sweep would welcome-ping now: non-platform, role exactly
`verified`, a verified wallet with the LNURL server on, a live top-level photo or video
(About me included), and not welcomed before (a `Welcome` reply authored by
the platform or the configured Fond account, a `welcome` gift paid to its
legacy external address, or a `21gifts welcome` gift under its username at or
after its wallet verification). Reads only:
pings nobody and stores nothing. Logs `debug.welcome_sweep.listed` with the
count. The sweep does not yet meet point 6 of the
[hard rule](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based);
see `PUT /debug/welcome-sweep`.

**Response** `200`:

```json
{
  "enabled": false,
  "spendPing": true,
  "wouldPing": [{ "accountId": "<uuid>", "username": "ada", "messageId": "<uuid>" }]
}
```

`enabled` is the sweep switch. `spendPing` is false when `PAYOUT_SIGNER` is
unset or blank, in which case the sweep pings nobody even when on.
The wallet address is not returned.

SSH key login not loaded → **503** `{ "error": "Debug is not configured" }`.
Missing or non-matching bearer → **401** `{ "error": "Unauthorized" }`.
A store read that throws → **503** `{ "error": "Messages are unavailable" }`.

### `PUT /debug/welcome-sweep`

Operator set of the welcome sweep switch. Authenticated with
`Authorization: Bearer` with an operator key token of level `write` or higher (a lower key token → `403`). JSON body
`{ "enabled": <boolean> }` with no other keys. The switch lives in process
memory: every boot starts with it off, so the sweep pings nobody until an
operator turns it on again. The sweep reads the switch again right before each
ping, so turning it off stops a running sweep before its next ping. One
account whose check fails is skipped; the sweep goes on with the next.
Single-account welcome pings (a new post, an
About-me save, a verification) are not affected. Logs
`debug.welcome_sweep.set`. The sweep is a periodic catch-up next to those
direct pings and does not yet meet point 6 of the
[hard rule](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based):
it does not log an account it finds as a defect of the event path.

SSH key login not loaded → **503** `{ "error": "Debug is not configured" }`.
Missing or non-matching bearer → **401** `{ "error": "Unauthorized" }`.
Bad JSON, a non-boolean `enabled`, or another key → **400**
`{ "error": "Expected a JSON body with an \"enabled\" boolean" }`.

Success → **Response** `200` `{ "enabled": <boolean> }`.

### `POST /debug/logins/allowlist`

Operator add of one account to the login allowlist. Authenticated with `Authorization: Bearer` carrying an operator key token of level `write` or higher (not an
end-user session); a lower key token → **403** `{ "error": "Forbidden" }`.
JSON body `{ "accountId": "<uuid>" }` with no other keys (any case, stored
lower case). Logs `debug.logins.allowlist.add`.

SSH key login not loaded → **503** `{ "error": "Debug is not configured" }`.
Missing or non-matching bearer → **401** `{ "error": "Unauthorized" }`.
Bad JSON, a missing or non-UUID `accountId`, or another key → **400**
`{ "error": "Expected a JSON body with an \"accountId\" uuid" }`.
Unknown account → **404** `{ "error": "Not found" }`.

Success → **Response** `200`: `{ "added": true, ...GET /debug/logins }`.
`added` is `false` when the account was already listed (its first
`createdAt` stays). Deleting the account removes its row.

### `DELETE /debug/logins/allowlist/:accountId`

Operator removal of one account from the login allowlist. Authenticated with `Authorization: Bearer` carrying an operator key token of level `write` or higher (not an
end-user session); a lower key token → **403** `{ "error": "Forbidden" }`.
Does not end the account's sessions. Logs `debug.logins.allowlist.remove`.

SSH key login not loaded → **503** `{ "error": "Debug is not configured" }`.
Missing or non-matching bearer → **401** `{ "error": "Unauthorized" }`.
`:accountId` not a UUID → **404** `{ "error": "Not found" }`.

Success → **Response** `200`: `{ "removed": true, ...GET /debug/logins }`.
`removed` is `false` when the account was not listed.

### `DELETE /debug/sessions`

Operator end of every member session. Authenticated with `Authorization: Bearer` carrying an operator key token of level `admin` or higher (not an
end-user session); a lower key token → **403** `{ "error": "Forbidden" }`.
Deletes every `auth_session` row in one statement. Every bearer that held one
answers 401 on its next request. The existing `trg_db_change` row trigger
records each deleted row with the token hashed. Logs `debug.sessions.deleted`
with the count.

SSH key login not loaded → **503** `{ "error": "Debug is not configured" }`.
Missing or non-matching bearer → **401** `{ "error": "Unauthorized" }`.

Success → **Response** `200`:

```json
{ "deleted": 12 }
```

`deleted` is `0` when no session existed.

### `GET /gifts`

Public list of outbound gifts for one UTC calendar day. Query `day=YYYY-MM-DD`.
No auth. The body never includes invoices, fees, or wallet identifiers.

Missing, blank, or impossible `day` (`2026-02-31`) → **400**
`{ "error": "Expected a UTC day (YYYY-MM-DD)" }`.

When `DATABASE_URL` is unset the in-memory gift store is empty — **200** with
zeros (`totalUsd` / `totalChf` / `totalEur` / `totalPhp` `"0.00"`), `gifts: []`,
and `fx` with USD-only `quotes` (no Coinbase / Frankfurter). When gifts exist
for that day, the stored payment-time USD/CHF/EUR/PHP is what is returned.
A SQL NULL snapshot is JSON `null` and does not fetch a close. The read does
not price an omitted field from a BTC-USD close. An empty matching set is
200 without Coinbase or Frankfurter. A query failure is **503**. A missing
stored amount is never 503. Each currency is summed from its own stored string.
A missing USD does not discard a stored CHF, EUR, or PHP. One null does not
null the day's other currencies. A currency every listed gift lacks stays null.

**Response** `200` (empty day):

```json
{
  "day": "2026-06-01",
  "giftCount": 0,
  "totalSats": 0,
  "totalBtc": "0.00000000",
  "totalUsd": "0.00",
  "totalChf": "0.00",
  "totalEur": "0.00",
  "totalPhp": "0.00",
  "gifts": [],
  "fx": {
    "quote": "BTC-USD",
    "dayBasis": "utc",
    "source": "coinbase-exchange-daily-close",
    "quotes": [{ "code": "USD", "pair": "BTC-USD", "source": "coinbase-exchange-daily-close" }]
  }
}
```

**Response** `200` (one gift whose stored amounts are those strings):

```json
{
  "day": "2026-06-01",
  "giftCount": 1,
  "totalSats": 1000,
  "totalBtc": "0.00001000",
  "totalUsd": "1.00",
  "totalChf": "0.80",
  "totalEur": "0.90",
  "totalPhp": "50.00",
  "gifts": [
    {
      "paidAt": "2026-06-01T12:00:00.000Z",
      "amountSats": 1000,
      "amountBtc": "0.00001000",
      "amountUsd": "1.00",
      "amountChf": "0.80",
      "amountEur": "0.90",
      "amountPhp": "50.00",
      "recipient": "alice"
    }
  ],
  "fx": {
    "quote": "BTC-USD",
    "dayBasis": "utc",
    "source": "coinbase-exchange-daily-close",
    "quotes": [{ "code": "USD", "pair": "BTC-USD", "source": "coinbase-exchange-daily-close" }]
  }
}
```

`fx.quotes` on this route stays USD-only. The fiat book is not the amount.

| Field       | Type                                                                                         | Meaning                                                                                                                   |
| ----------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `day`       | string                                                                                       | UTC `YYYY-MM-DD` of the query                                                                                             |
| `giftCount` | number                                                                                       | Number of gifts that UTC day                                                                                              |
| `totalSats` | number                                                                                       | Sum of gift amounts (sats; fees excluded)                                                                                 |
| `totalBtc`  | string                                                                                       | `totalSats` as BTC with eight decimals                                                                                    |
| `totalUsd`  | string or null                                                                               | Sum of stored USD strings (`"1.00"`); `"0.00"` when the day is empty; `null` only when every listed gift lacks stored USD |
| `totalChf`  | string or null                                                                               | Sum of stored CHF strings; `"0.00"` when the day is empty; `null` only when every listed gift lacks stored CHF            |
| `totalEur`  | string or null                                                                               | Sum of stored EUR strings; `"0.00"` when the day is empty; `null` only when every listed gift lacks stored EUR            |
| `totalPhp`  | string or null                                                                               | Sum of stored PHP strings; `"0.00"` when the day is empty; `null` only when every listed gift lacks stored PHP            |
| `gifts`     | `{ paidAt, amountSats, amountBtc, amountUsd, amountChf, amountEur, amountPhp, recipient }[]` | Ordered by `paidAt` ascending, then `recipient`                                                                           |
| `fx`        | `{ quote, dayBasis, source, quotes }`                                                        | Always present; `quote` is BTC-USD; `quotes` is USD only                                                                  |

`gifts[]` item:

| Field        | Type           | Meaning                                         |
| ------------ | -------------- | ----------------------------------------------- |
| `paidAt`     | string         | ISO-8601 instant (`toISOString`, UTC `Z`)       |
| `amountSats` | number         | Gift amount in sats                             |
| `amountBtc`  | string         | Same amount as BTC with eight decimals          |
| `amountUsd`  | string or null | Stored payment-time USD (`"1.00"`), or `null`   |
| `amountChf`  | string or null | Stored payment-time CHF, or `null` when missing |
| `amountEur`  | string or null | Stored payment-time EUR, or `null` when missing |
| `amountPhp`  | string or null | Stored payment-time PHP, or `null` when missing |
| `recipient`  | string         | Recipient handle (`recipient_wos_user`)         |

**Response** `503`: `{ "error": "Gift stats are unavailable" }` (store failure only; a missing stored amount is never 503).

### `GET /fx/spot`

Public current price of 1 BTC in USD, CHF, EUR, and PHP. No auth. It is
independent of gifts: it does not read `gift`.

A background worker fetches one Coinbase response with every pair
(`BTC_FIAT_SPOT_URL`, default
`https://api.coinbase.com/v2/exchange-rates?currency=BTC`, aborted after
10 seconds) at boot and then every 5 minutes, and stores the result in
`btc_fiat_spot` (one row; in memory when `DATABASE_URL` is unset). A write
with an earlier `asOf` than the stored quote is skipped, so several replicas
that refresh the same row cannot move it backwards; a stored `asOf` in the
future of the database clock is always replaced, so a replica with a fast clock
cannot block newer quotes. A request
only reads that stored quote and never calls the provider. A failed fetch
keeps the last good quote, so during a provider outage the route keeps serving
it with its original `asOf`. With `DATABASE_URL` set this also holds after a
restart; the in-memory store starts empty and has no quote until its first
successful fetch. The price changes the displayed value of a holding, so
refreshing it by timer, and serving it only from the store, is a defect against the
[hard rule](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based).

**Response** `200` with a quote, `Cache-Control: public, max-age=60`:

```json
{
  "asOf": "2026-10-07T12:00:00.000Z",
  "source": "coinbase-exchange-rates",
  "rates": { "USD": "62345.12", "CHF": "55000.5", "EUR": "57000", "PHP": "3500000.12" }
}
```

| Field    | Type   | Meaning                                                                               |
| -------- | ------ | ------------------------------------------------------------------------------------- |
| `asOf`   | string | ISO-8601 time the stored quote was fetched                                            |
| `source` | string | Provider tag (`coinbase-exchange-rates`)                                              |
| `rates`  | object | Fiat per 1 BTC as decimal text at provider precision; keys `USD`, `CHF`, `EUR`, `PHP` |

A currency without a usable quote (missing, not decimal text, or not
positive) is **omitted** from `rates`, never `null` or `"0"`. Every stored
refresh replaces the whole quote (an older one is skipped, see above), so all
present rates share one `asOf`.

**Response** `200` without a quote (never fetched, or the store failed;
`fx.spot.read_failed` is logged), `Cache-Control: no-store`:

```json
{ "asOf": null, "source": null, "rates": {} }
```

The app treats `asOf: null` (equivalently an empty `rates`) as "no rate".
This route has no error status. The response shape is stable.

### `GET /gifts/stats`

Public aggregated outbound gift statistics. No auth. The body never includes
invoices, fees, or wallet identifiers.

When `DATABASE_URL` is unset the in-memory gift and FX stores are empty —
**200** with zeros, empty series, `totalBtc` `"0.00000000"`, `totalUsd` /
`totalChf` / `totalEur` / `totalPhp` `"0.00"`, and `fx` with USD-only
`quotes` (no Coinbase / Frankfurter call). When it is set, the process
queries the `gift` table (`paid_at`, `amount_sats`, `recipient_wos_user`,
and the stored payment-time fiat columns) and returns that stored
USD/CHF/EUR/PHP (not recomputed from the day's close). A SQL NULL snapshot
is JSON `null` and does not fetch a close. The read does not price an omitted
field from `btc_usd_daily` or `usd_fiat_daily`. Each currency is summed from
its own stored string. A missing USD does not discard a stored CHF, EUR, or
PHP. One null does not null the day, the other currencies, or a later
cumulative. A day where every row lacks that currency is null. Gap days in
`spendOverTime` are zero `giftCount`/sats/BTC and `"0.00"` fiat, and they do
not change a running cumulative. Gap months in `byMonth` are zero sats/BTC and
`"0.00"` fiat. An empty selection stays zeros.
A query failure is **503**. A missing stored amount is never 503.

Optional query `recipient` filters to one recipient handle (the local part
of the receiving address)
(case-insensitive). The value is trimmed first. When the trimmed value
contains `@` after the first character, the local-part before `@` is used;
otherwise the whole trimmed string is the handle. Missing or blank
(after trim) `recipient` is unfiltered.
An unknown handle is empty **200** (zeros, USD-only `fx.quotes`) without a
Coinbase or Frankfurter call. The rate books are not read.

**Response** `200`:

```json
{
  "totalSats": 0,
  "totalBtc": "0.00000000",
  "totalUsd": "0.00",
  "totalChf": "0.00",
  "totalEur": "0.00",
  "totalPhp": "0.00",
  "giftCount": 0,
  "recipientCount": 0,
  "firstPaidAt": null,
  "lastPaidAt": null,
  "spendOverTime": [],
  "byRecipient": [],
  "byMonth": [],
  "fx": {
    "quote": "BTC-USD",
    "dayBasis": "utc",
    "source": "coinbase-exchange-daily-close",
    "quotes": [{ "code": "USD", "pair": "BTC-USD", "source": "coinbase-exchange-daily-close" }]
  }
}
```

| Field            | Type                                                                                                                                             | Meaning                                                                                                                               |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `totalSats`      | number                                                                                                                                           | Sum of gift amounts (sats; fees excluded)                                                                                             |
| `totalBtc`       | string                                                                                                                                           | `totalSats` as BTC with eight decimals                                                                                                |
| `totalUsd`       | string or null                                                                                                                                   | Sum of stored USD strings (`"1234.56"`); `"0.00"` when the selection is empty; `null` only when every selected gift lacks stored USD  |
| `totalChf`       | string or null                                                                                                                                   | Sum of stored CHF strings; `"0.00"` when the selection is empty; `null` only when every selected gift lacks stored CHF                |
| `totalEur`       | string or null                                                                                                                                   | Sum of stored EUR strings; `"0.00"` when the selection is empty; `null` only when every selected gift lacks stored EUR                |
| `totalPhp`       | string or null                                                                                                                                   | Sum of stored PHP strings; `"0.00"` when the selection is empty; `null` only when every selected gift lacks stored PHP                |
| `giftCount`      | number                                                                                                                                           | Number of outbound gifts                                                                                                              |
| `recipientCount` | number                                                                                                                                           | Distinct recipient handles                                                                                                            |
| `firstPaidAt`    | string or null                                                                                                                                   | ISO-8601 of the earliest gift                                                                                                         |
| `lastPaidAt`     | string or null                                                                                                                                   | ISO-8601 of the latest gift                                                                                                           |
| `spendOverTime`  | `{ day, giftCount, sats, cumulativeSats, btc, cumulativeBtc, usd, cumulativeUsd, chf, cumulativeChf, eur, cumulativeEur, php, cumulativePhp }[]` | UTC days from first through last; `giftCount` is outbound gifts that day; gaps are zero count/sats/BTC/USD and `"0.00"` fiat          |
| `byRecipient`    | `{ recipient, giftCount, sats, btc, usd, chf, eur, php }[]`                                                                                      | Sorted by sats descending, then name; each fiat field sums stored strings and is `null` only when no gift to that recipient stored it |
| `byMonth`        | `{ month, giftCount, sats, btc, usd, chf, eur, php }[]`                                                                                          | UTC YYYY-MM from first through last; gaps are zero sats/BTC/USD and `"0.00"` fiat                                                     |
| `fx`             | `{ quote, dayBasis, source, quotes }`                                                                                                            | Always present; `quote` is BTC-USD; `quotes` is USD only                                                                              |

**Response** `503`:

```json
{ "error": "Gift stats are unavailable" }
```

503 is a store failure only. A missing stored amount is JSON
`null`, never 503.

### Fond payouts (`/fond`)

The `/fond` routes are always mounted. Each answers **404**
`{ "error": "Not found" }` unless `PAYOUT_SIGNER` is `fond` (trimmed, any
case). With `fond`, the spend ping queues each decided payout instruction
(daily, welcome, moderator stipend) as one row in `fond_payout`: at most one
`daily` or `moderator` row per UTC day, kind, and address, and one `welcome`
row per address. The single Fond account (`FOND_USERNAME`) pays
the queued rows from its own in-app wallet. This api does not pay. When
`PAYOUT_SIGNER` is unset or blank there is no payout sink: the spend ping is
not configured, pings are skipped, and the process still boots. Any other
value, including `spend`, throws `Invalid PAYOUT_SIGNER` at boot. No log line
carries an address, payment hash, BOLT11, or Spark invoice.

`GET /fond/health` and `GET /fond/summary` are public and send
`Cache-Control: no-store`. `GET /fond/health` reads today's and yesterday's
open rows: **200** `{ "status": "ok", "open" }`, or **503**
`{ "status": "overdue", "open", "overdue" }` when a row of today is older
than 15 minutes or a row of yesterday is still open; a store throw is
**503** `{ "status": "unavailable" }`. `GET /fond/summary` returns
`{ username, receivedSats, paidOutSats, feesSats, balanceSats, balanceSyncedAt, payoutsPaid, payoutsPaidUsd, onchainAddress }`
from the Fond account's completed wallet payments, its latest balance
snapshot, the paid payouts, and the on-chain deposit address set by
`PUT /fond/deposit-address` (zeros and `null` when that account is
missing or cannot sign Fond payouts; `onchainAddress` is `null` when none is
registered); a store throw or an unsafe sat total
is **503** `{ "error": "Fond summary is unavailable" }`.

`GET /fond/payments` and `GET /fond/payments/events` are public too and send
`Cache-Control: no-store`. `GET /fond/payments?before=<cursor>` returns
`{ "payments": [{ id, direction, amountSats, paidAt, counterparty, storedFiat }], "next" }`:
the Fond account's completed payments, newest first, at most 50, with `next`
as the cursor of the following page or `null`. `direction` is `in` or `out`,
`counterparty` is `{ accountId, username, name }` for a direct transfer
between a member and the Fond and `null` otherwise, and `storedFiat` is
`{ "currency": "USD", "amount" }` for a paid Fond payout and `null`
otherwise. A payment the server saw at the source before the Fond's wallet
reported it has `counterparty: null` until that report; outgoing Lightning and
on-chain payments appear only with it. The list is empty when that account is missing or cannot sign Fond
payouts. A cursor that is malformed or matches no payment is **400**
`{ "error": "Invalid cursor" }`.

`GET /fond/payments/events` is a `text/event-stream`. `event: payments`
(`data: {}`) says that the list changed. Every connection starts a comparison
of the Fond's wallet with its source; `event: compared`
(`data: { "ok": boolean }`) says that it ended, with `false` when it could not
be made. The client reads the list again after both. `event: price` carries
the price of 1 BTC as the `200` body of `GET /fx/spot` with a quote: the stored
one when the connection opens, and each quote the background worker stores
after that. Without a stored quote none is sent. `HEAD` opens no stream.
At most 1000 connections are open at a time; one more is **503**.

Both answer **503** `{ "error": "Fond payments are unavailable" }` without a
`SPEND_API_TOKEN`, which keys the public ids, and the list also on a store
throw.

`GET /fond/payouts` and `POST /fond/payouts/:id/invoice` need the Fond
account's session: no or invalid Bearer → **401** `{ "error": "Unauthorized" }`;
any other account → **403** `{ "error": "Fond only" }`. A store throw is
**503** `{ "error": "Payouts are unavailable" }`.

`GET /fond/payouts` → **200** `{ "payouts": [{ id, kind, status, utcDay, paymentHash }] }`
for today's open rows; `paymentHash` is set only while `invoiced` or
`settling`.

`POST /fond/payouts/:id/invoice` issues the recipient invoice for one row.
A non-UUID or unknown id → **404**. An `invoiced` row returns its stored
invoice again. An `owed` row of today is claimed (`issuing`); another
request's live claim → **409** `{ "error": "Invoice in progress" }` (a claim
older than two minutes is taken over). Any other row → **409**
`{ "error": "Not payable" }`. The stored USD amount is converted at the
current BTC/USD spot: no usable spot → **503** `{ "error": "Price unavailable" }`;
below one sat → **409** `{ "error": "Amount below one sat" }`; both release
the claim. Then the shared gift invoice issue runs (below). An issue refusal
below 500 marks the row `failed` and answers **409** with its `error` (and
`code` when set); a 502/503 releases the claim and keeps its status. Success
→ **200** `{ "id", "bolt11", "paymentHash", "sparkInvoice" }`; `sparkInvoice`
is a fee-free Spark invoice (memo `fond:<paymentHash>`) only when free in-app
payments are on and the recipient has a verified in-app wallet, else `null`.

**Gift invoice issue.** First, unpaid invoices whose sweep window has passed are dropped from the in-memory invoice store. Then, in this order: an invalid `amountUsd` (positive, at
most two decimals, at most 100000), an invalid UUID, or both `messageId` and
`groupMessageId` → **400** `Expected a JSON body with address and amountMsat`;
an address that is not `local@domain.tld` → **400**
`Not a valid Lightning Address (expected name@domain)`; `amountMsat` outside
`1000..10000000000` → **400**. A `messageId` whose live top-level note has
`goalClosedAt` set → **409** `credit_closed` before every later gate. A
`messageId` on a fiat credit that is still collecting (`goalRepayable`, a
typed amount in USD, CHF, EUR, or PHP, no `goal_funded_at`) is issued, but
when the payout settles the note gets its sats and no amount in any currency,
so it does not count toward the typed goal, the same in USD as in CHF, EUR,
and PHP. The payout's only amount is the decided `amountUsd`, not an amount in
the credit currency pinned at a fresh spot, and `fond_payout` stores no other
currency; a payout is no zap receipt, so it is no giver of the repayment plan.
The gift row and the gift reply keep the payout's amounts. The
address is matched only as a member's wallet-backed receiving address (see
[Receiving address](#receiving-address)): a member with a passkey but no
verified wallet → **403** `Wallet required`; no such member or no passkey →
**403** `Passkey required`. Next, a daily payout without a stored BTC-USD
quote with a USD rate → **503** `Price unavailable`, before the eligibility
check, so the Fond row stays owed and is retried. Not `eligibleToday` (grant from UTC 2026-10-01,
from `RECOVERY_SHARE_REQUIRED_FROM` a 21.gifts recovery share for the current
verified wallet, and qualifying server-verified shop payments on the booked
payout day and the day before summing to at least half the daily grant,
rounded up in whole sats; a kept `groupMessageId` (below) makes it a moderator
stipend, and a Fond row of kind `welcome` stays a welcome payout, both of which
keep the 1-sat minimum) → **403** `Funding grant required`. A failing
`groupMessageId` lookup never blocks the payout and keeps the 1-sat minimum. The
one-time welcome gift skips only the shop-payment condition, for an exactly
`verified` non-platform account that has not received its welcome gift, with
USD `1.00`, comment `Welcome`, no `messageId` or `groupMessageId`, and
`amountMsat` no more than the server's USD 1.00 spot conversion plus 10% (no
usable spot keeps the condition); it first reserves one open welcome
invoice per account (**409** `Welcome invoice already open`; reservation
store failure **503**). Comment `Welcome` for an account already welcomed
(a `Welcome` reply under one of its notes, live or hidden, authored by the
platform account or the configured Fond account, or a recorded `welcome` gift to its legacy external address or under its username
at or after its wallet verification) → **409** `Welcome gift already paid`.
With `messageId` the note must be this account's live top-level note (About
me included) with a photo or video, else **403** `Forum post required`, and a
missing platform account → **503** `Platform account is not configured`.
Without `messageId` the account needs a live top-level note other than the
profile note (**403** `Forum post required`). A `groupMessageId` is kept only
when it is this account's message in the `moderator_group` thread, the
sender earns the group payout, and a platform account exists; otherwise it
is dropped and `invoice.group_message_ignored` is logged. The api then
fetches a BOLT11 via LNURL-pay through the internal LNURL-server resolver;
failure or an amount mismatch → **502**
`Lightning Address did not issue an invoice`.

**Settlement.** The Fond paid worker watches today's and yesterday's
`invoiced` rows and expired `settling` claims. It confirms payment through
the Spark coordinator for Spark invoices and the LNURL server's LUD-21
`/verify` otherwise, then settles each row once and marks it `paid`
(`fond.payout.paid`); a failure returns it to `invoiced`
(`fond.proof.failed`). A row whose Spark transfer already paid another debt
is not settled by it (`spark.alert.transfer_claimed`, once) and stays open for
its BOLT11. The worker finds the payment by timer, every 2 s,
which is a defect against the
[hard rule](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based).
Settlement inserts one outbound `gift` row (amount
`floor(msat / 1000)` sats, the decided kind, the stored USD, the Fond
username as paying wallet; insert errors log `gifts.record_failed`). With a
top-level `messageId` it inserts a gift-reply (text = comment) and adds the
sats to that note, without notifying; with a reply `messageId` it stores a
hidden marker under the reply and adds the sats to the reply. Failures there
log `invoice.gift_reply.failed`. With a `groupMessageId` it inserts one
message in that `moderator_group` thread (`sats`, text = comment · recipient
name, `giftForMessageId` = the triggering message); failures log
`invoice.group_gift.failed`. The gift-reply and the group message are
authored by the configured Fond account (`FOND_USERNAME`; display-name
fallback that username, its id and Nostr key), and only when that account
passes the Fond role check `canSignFondPayouts` (at least `fond`, not the
platform account); an unknown Fond account, a lower-role account holding the
handle, the platform account holding it, or a failed lookup skips both
attachments and logs their failure event instead of posting as the
platform. Each write
is idempotent on a deterministic id.

### `GET /messages`

Public member forum thread. With no `Authorization` header, `mode=active`,
no hashtag, and no country, this is the public window: the first 200 active rows;
includes `accountId` whenever the stored author id is non-null, omits it
for an external row, and includes `mentions` when that flag is on and the
stored list is non-empty; 200 not 401. A present header that is not a
live session is 401 and does not use that window. A session still needs
`requireAction(account, 'forum.read')` (rules). Returns **only
top-level notes** (`parent_id IS NULL`) via `listFeed`. A profile note
is omitted only when its trimmed text equals the display name or the
name stored on the note (case-insensitive) and it has no photo, no
extra stills, and no video. A profile note with other About me text stays. Those rows stay
stored. `GET /messages/:id`, `listLatest`, and `listPostsByAccount` are
unchanged. Query `mode`
(`all` default, `active`, `unpaid`, `popular`), `limit` (1–200, default
**200**), opaque `cursor`, optional `hashtag` (name without `#`;
token match on live top-level `text`; combines with mode/limit/cursor), and
optional `country` (two upper-case letters, ISO 3166-1 alpha-2; only notes
whose pin lies in that country or territory, read from the pin's coordinates
with an offline boundary dataset and never from its label; a note without a
pin, or with a pin in the open sea, never matches; combines with the other
parameters, and the cursor pages only matches; any other value is **400**
`{ "error": "Invalid country" }`).
Response `{ messages }` plus `nextCursor`
only when the page is full. Newest first (`createdAt` descending, then
`id`) except `popular` (sats descending). Replies are never listed here —
use `GET /messages/:id/replies`. The list path does not load reply rows.
Clients must render the thread as a **messenger group** (oldest at
the top, newest at the bottom above the composer), reversing the array for
display. Each message exposes the author **name snapshotted at post time**,
`text` (may be empty when a photo or video is attached), ISO-8601
`createdAt`, `sats` (validated Lightning receipts on that note, default 0),
optional `goalSats` (positive integer on a top-level note; omitted when
unset/null/0), optional `goalRepayable: true` when the stored column is true
(omitted when null; never false), optional `goalFundedAt` as an ISO-8601
string when `goal_funded_at` is set (omitted otherwise), optional
`goalClosedAt` as an ISO-8601
string when `goal_closed_at` is set (omitted otherwise), optional
`goalTermDays` when the stored column is not null (omitted when null), and when
`goalCurrency` is stored also
`goalCurrency`, `goalAmount`, and `goalAmountUsd` / `goalAmountChf` /
`goalAmountEur` / `goalAmountPhp` (a snapshot may be null; a legacy row omits
those keys),
optional `place` (`{ lat, lng, label, address }` when a pin is stored;
`address` is the structured postal address or JSON `null`;
the key is omitted when unset), always `shopNpub` (the npub of a currently
listed shop with a key in `shop_identity`, otherwise JSON `null`),
`payable` (true when the note has a non-empty signed `eventId` and the author
has a receiving address (see [Receiving address](#receiving-address)); null or empty `eventId` is not payable),
`authorCanReceive` (true when the author has a receiving address, whether or
not the note is signed yet; false for a missing or external author and on a
soft-hidden row; a client shows that the member cannot receive yet instead of
offering a payment that can only fail),
`hasPhoto` (photo 0 exists), `photoCount` (integer 0–10 = photo 0
plus extras 1–9; always present), `photoTakenAts` (always present, length
equals `photoCount`, null when unknown, `[]` when there are no stills) and
`photoTakenAt` only when `photoCount` is 1 (equals `photoTakenAts[0]`, null
allowed), `hasVideo`, `videoContentType` (`null` when
`hasVideo` is false), live `role` (the author's current `account.role`, or
`"basis"` if the author is missing; omitted for external authors), and
`replyCount` of live attributed children (`parent_id` match, `deleted_at`
null, and `account_id` set, or `author_pubkey` set and that pubkey is a
recorded zapper (`nostr_zapper` entitlement, checked via `isZapperPubkey` /
an `EXISTS` subquery)). Visible external rows
include `"via": "nostr"`; their pubkey, `role`, and `accountId` remain omitted,
and `payable` and `authorCanReceive` are false. Rows with neither an account nor an author pubkey stay
invisible. List JSON never includes photo
or video bytes. Live list, single-note GET, and replies include
`accountId` whenever the stored author id is non-null, with or without a
session, and omit it for an external row. `mentions`
(`{ username, accountId }[]`) stay tied to that same inclusion (only when
`accountId` is included and the stored list is non-empty). Nostr event ids are never included in the JSON.

A present Authorization header that is not a live session, a signed-out
request that is not `mode=active` without a hashtag or a country, or a public cursor
outside the window → **Response** `401`. A missing header on that public
window is not 401. Missing/invalid/expired bearer on the signed-in list
→ **Response** `401`:

```json
{ "error": "Unauthorized" }
```

Unknown `mode`, `limit` outside 1–200, a bad/mismatched `cursor`, an invalid `hashtag`, or an invalid `country` → **Response** `400`:

```json
{ "error": "Invalid mode" }
```

```json
{ "error": "Invalid limit" }
```

```json
{ "error": "Invalid cursor" }
```

```json
{ "error": "Invalid hashtag" }
```

```json
{ "error": "Invalid country" }
```

`mode=active` is paid notes (`sats > 0`) plus unpaid notes whose author is at least moderator; a top-level ask with a goal and `sats = 0` is not active, including a staff ask; `unpaid` is `sats = 0`; `popular` is paid notes ordered by sats descending.

Missing rules → **Response** `409`:

```json
{ "error": "missing_requirements", "missing": ["rules"] }
```

Store failure → **Response** `503`:

```json
{ "error": "Messages are unavailable" }
```

Success → **Response** `200`:

```json
{
  "messages": [
    {
      "id": "<uuid>",
      "name": "Ada",
      "text": "Thank you!",
      "createdAt": "2026-08-28T12:00:00.000Z",
      "sats": 0,
      "amountUsd": null,
      "amountChf": null,
      "amountEur": null,
      "amountPhp": null,
      "payable": false,
      "authorCanReceive": true,
      "hasPhoto": false,
      "photoCount": 0,
      "photoTakenAts": [],
      "hasVideo": false,
      "videoContentType": null,
      "shopNpub": null,
      "role": "basis",
      "replyCount": 0
    }
  ]
}
```

The Software Developer badge is the live `role` (`software_developer`); there
is no separate staff label.

An empty thread is **200** with `"messages": []`. When `DATABASE_URL` is
unset the default in-memory store starts empty; when set, rows come from
Postgres `message`. List queries select top-level rows only
(`parent_id IS NULL`), `(photo IS NOT NULL) AS has_photo`, and a
`replyCount` of live attributed children
(`account_id IS NOT NULL OR (author_pubkey IS NOT NULL AND EXISTS
(SELECT 1 FROM nostr_zapper WHERE pubkey = lower(author_pubkey)))`),
and must not select the `photo` bytea
column.

The hot lane uses the same receipt-read URL set as full ingest
(`resolveZapRelays`: space plus the public list, including when
`NOSTR_PUBLISH_PUBLIC` is unset), but only for recent in-app invoice e-tags,
and it makes no relay query when no target remains. Receipts are published
only to the relays a zap request names, so this read set is exactly the
kind:9734 `relays` tag every zap request the api builds carries (at least the
space relay); inbound kind:1 replies and direct messages are read there too.

Both lanes query the relays by timer (the hot lane every 2 s, the ingest lane
30 s after its last pass ended) instead of keeping a subscription open; that is
a defect against the
[hard rule](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based).

The nostr worker's ingest lane, each pass, queries that receipt-read set for
kind:9735
receipts whose `e` tag matches a non-empty `event_id` from `listLatest`
or a non-null `listReplies` child of those rows (unioned with the official
platform profile note's `event_id` even after that note ages out of
`listLatest`, and with open conversation zap event ids). Empty `event_id`
rows are skipped. A receipt is
indexed when the signer pubkey matches the author's LNURL-pay
`nostrPubkey`, the bolt11 amount is at least 1 sat, the receipt id is
new, and the bolt11 payment hash is not already claimed by another
receipt id in `nostr_zap_payment` (a second receipt event for the same
payment, or an operator settle, is recorded as `rejected` / `settled`).
On a fiat credit that is still collecting (`goalRepayable`, a typed amount in
USD, CHF, EUR, or PHP, no `goal_funded_at`), the receipt is indexed only with
an amount in the credit currency that the server pinned, decided under the
note's message lock right before it is stored. A pinned invoice keeps its
amounts; without the credit currency (only an invoice pinned before
`POST /messages/:id/invoice` checked it) the receipt is `rejected` /
`credit_currency`. A pinned invoice whose amounts the server never checked
(`message_invoice.fiat_spot_checked` not `true`: a forum invoice minted before
the release that added the column, whose column is NULL, or a conversation
invoice) is `rejected` / `fiat_unchecked`: the payer chose that amount, so it
does not count toward the goal, and it is not priced again either. A receipt
without committed amounts (a zap without a 21.gifts invoice, or an `ok`
invoice minted unpinned before the mint rule) is priced like a gift that
route pins itself: its sats at the stored `FxSpotQuote`, rounded down to a
cent, all four currencies from that quote, replacing the Coinbase snapshot of
the settlement. The quote must lie near the payment, not near the pass that
stores it: its `asOf` must be less than 10 minutes (`FX_SPOT_MAX_AGE_MS`)
before or after the receipt's `created_at`, taken as the payment time and
capped at the ingest clock (the ingest clock when the frame has no numeric
`created_at`). A relay receipt carries the time its provider signed it; a
Spark receipt carries the `created_at` of its zap request, so a Spark payment
made 10 minutes or more after its zap request is not priced. A receipt stored
hours after it was paid is therefore never priced at the spot of that later
pass. Without such a quote, or without a rate for the credit currency in it,
it is `rejected` / `spot_unavailable`. A later pass reads the newest quote,
which only moves away from the payment, so once no quote within that window
was stored this refusal holds until the credit is funded or closed. A rejected
receipt stores nothing, adds no sats, and does not claim its payment hash;
like every rejection but `duplicate` it is checked again on each later ingest
of the receipt. Once a quote near its payment prices it, it is stored as a
gift of the credit. Once the credit is funded or closed, it is stored like a
gift to any other note: its sats and amounts count on the note, but it is
after `goal_funded_at`, so it is no giver of the repayment plan. That later
ingest is not guaranteed:

- A Lightning receipt the provider published is read again by each full pass
  while its note is still among the queried notes, and by a hot pass for its
  note. Once its note leaves those, no pass reads it and it is never stored.
- A Spark receipt is built and ingested only by the Spark invoice worker. The
  worker ingests it again with growing delays (2 s, doubling up to 5 minutes)
  while its invoice is within `SPARK_INVOICE_WINDOW_MS` (1 hour) of issue, and
  after that hour, up to 90 days after issue, only when the recovery pass finds
  a stored outgoing Spark transfer of the payer that names the invoice. After 24 refusals the process
  stops trying it until it restarts. It publishes the receipt to relays only
  after it was credited. While a Spark receipt stays rejected its sats reached
  the author, but the note gets no receipt and no sats, and the payer no
  repayment claim. The worker does not publish a rejected receipt, because a published 9735 would show a
  gift on Nostr that 21.gifts did not count, and whether a relay pass would
  ever read it depends on the zap request's relays and on its note still being
  queried.

So a gift without an amount in the credit currency can neither count toward
the goal nor make the plan split the typed amount by sat weight over every
giver. A receipt already stored, or a payment hash another receipt claimed,
keeps its `duplicate` / `settled` outcome.
The claim has no foreign key to `message` and survives `deleteById`.
At Postgres boot, receipts credited before the claim table existed are
backfilled so a second real receipt for the same payment cannot double-credit.
The separate external-payer backfill pages through every currently
unattributed indexed receipt newest-first in 200-row batches, stopping at a
hard ceiling of 10,000 scanned receipts per boot. It uses a strict keyset cursor
`(created_at, event_id)` that advances past every returned row, so a row attributed
by another process between two pages is neither skipped nor processed twice.
Equal ingest timestamps are ordered by receipt event id descending
in both message-store implementations. Re-running it is idempotent; reaching
the ceiling is logged, and a read or processing failure is logged without
aborting boot. The payment-hash claim backfill remains boot-critical.
Indexed receipts increment that row's `sats` (GET /messages then
returns the new total). Kind:1 EVENT frames published to relays are JSON
objects, not JSON strings.

For a payer pubkey that does not map to a 21.gifts account, external
attribution is stricter than the member path. The embedded kind:9734 must be a
valid signed event; its exact tagged JSON must match the BOLT11 description
hash; its `e` tag must match the paid note; and an optional decimal `amount`
tag must equal the invoice msat. A verified zap of at least 1 sat permanently
records the pubkey in `nostr_zapper`, including when the paid note is a reply
or cannot receive a gift-reply. Later zaps from the same pubkey skip the repeated
`recordZapper` write through a per-store process-local lowercase-pubkey memo.
Attribution is recorded before the staff block check; a blocked payer is then
durably dequeued by clearing `payer_pubkey` while retaining `zap_request_id`.
Sats stay credited, nothing is shown, a later unblock does not resurrect zaps
made while blocked. A kind:9734 request id may attribute only one receipt;
replay on another receipt creates no second gift-reply.
Replayed requests and credited receipts below the external minimum are remembered
in a per-store process-local set of at most 10,000 receipt ids, so later worker
ticks neither re-verify their embedded kind:9734 nor repeat store writes. An
eligible live top-level note receives a
deterministic external gift-reply (`accountId` null, `via: "nostr"`, comment and
sats from the zap, receipt time clamped to now, Nostr publish skipped). Profile
lookup failure falls back to a non-impersonating truncated-pubkey display name.
Resolved profile names use the same fallback when any of these holds: they contain a
C0 or DEL control character, an explicit bidirectional control character (U+061C,
U+200E, U+200F, U+202A–U+202E, U+2066–U+2069), or no letter or digit at all; they
contain a default-ignorable Unicode code point (checked on the name and on its NFKD
form too, so a compatibility character that decomposes to one is also caught), except
the ZWNJ/ZWJ joiners U+200C/U+200D and the emoji variation selectors U+FE00–U+FE0F
which stay allowed; they mix more than one of the Latin, Cyrillic and Greek
scripts; they equal a member name in a plain comparison (NFKC, trimmed,
case-insensitive); a reserved project/staff word
appears in their look-alike fold or in their by-sound transliteration of Cyrillic
letters (both folds are lossy here: unmapped letters are dropped, so a false positive
only yields the fallback); or their look-alike fold or their transliteration equals
that of a member name — this member comparison applies only when every letter of the
candidate is ASCII or mapped by the respective table. Ordinary right-to-left names and
zero-width-joiner emoji sequences are kept, and names written entirely in one
non-Latin script otherwise remain eligible.

Inbound kind:1 `#e` replies continue unchanged for account-owned pubkeys. An
unowned pubkey is persisted only after it is recorded in `nostr_zapper`, while
unblocked, and within both per-pubkey and global ingest limits. The reply REQ
has no `since`, so older replies become visible on the first ingest pass after the
first verified zap. Member ownership or external zapper entitlement plus
not-blocked status is decided before verifying the inbound kind:1 signature and
before any event-specific message-store read. A per-store in-flight event-id
guard prevents overlapping ticks from concurrently persisting the same external
reply. External profile names come only from signed kind:0 events whose content
is at most 64 KiB. After profile resolution, a fresh single-pubkey block lookup
runs inside the in-flight guard and before the ingest limiter. A block added
while profile lookup is pending therefore wins, consumes no limiter budget, and
the event id is still released by the guard's `finally`. Limiter budget is
consumed immediately before `messages.create` and released when that write
fails. External replies notify only the parent note's member author and only
when `created_at` is numeric, at most one hour old, and no more than ten minutes
in the future. Missing/non-numeric, farther-future, and older timestamps still
persist but do not notify. The notification uses the generic actor name
`Someone`, never the external reply's own display name, so a visitor-chosen name
cannot appear in a notification. All inbound reply timestamps are clamped to
the ingest clock so future-dated events cannot pin thread order; missing or
non-numeric `created_at` retains the existing ingest-time storage fallback.
Other unknown pubkeys remain on Nostr only.

Inbound direct messages (kind:4 and NIP-17 kind:1059 gift wraps `#p`-tagged to a
member or platform pubkey) are read with `since` = now minus
`INBOUND_DM_SINCE_S` (three days), because NIP-59 gift wraps date `created_at`
up to two days back; event-id dedupe is unchanged. Member↔member and
member↔platform messages are stored as before. A sender pubkey that is not a
21.gifts account is stored on the member↔Damus thread only when all of these
hold: it is not blocked (the same `nostr_blocked_pubkey` source as replies, read
at pass start and checked again per message); it is a known contact of the
recipient, meaning it is recorded in `nostr_zapper` or the recipient's
member↔Damus thread with that pubkey already holds a message the member sent;
and a per-pubkey and global sliding limit accepts it (the external reply
windows, with a budget of its own, so direct messages and forum replies do not
consume each other's budget). Anything else is skipped silently: no thread, no
message, no push, no log. The budget is released when nothing is stored after
it was taken. A kind:4 sender is the envelope author, so it is decided before
the decrypt; a gift wrap's sender is known only after the unwrap, and the
worker keeps the sender of a skipped wrap (never its text) for the query
window, so later passes decide it again without a second unwrap. A skipped
wrap is stored on a later pass once its sender becomes a known contact. A
message whose account secret is missing is not remembered and is tried again
on the next pass. The memory holds at most 10 000 entries per conversation
store; when full it takes no new ones, so the remembered ones stay hits. An
event whose `created_at` is later than now plus `EXTERNAL_REPLY_FUTURE_SKEW_MS`
(10 minutes, the clock skew allowed for external replies) is left for a later
pass: it is not decrypted, stored, or remembered, so future-dated wraps cannot
occupy that memory. The `since` bound is checked on each received event as
well: an event older than now minus `INBOUND_DM_SINCE_S` is skipped the same
way, even when a relay returns it.

Stored member↔Damus threads are brought in line with this rule once. On the
first SQL boot that carries it, `removeUnadmittedDamusThreads` removes every
`member_damus` thread whose counterpart this rule would not admit as a known
contact: the thread holds no message sent by the member, and its counterpart
pubkey is not recorded in `nostr_zapper`. It is removed with its messages, read
markers, extra photos, translations, the `conversation` push outbox rows of its
messages, and the invoice attempts that name the thread or one of its messages.
`member_damus` threads in which the member sent at least one message or whose
counterpart is an entitled external zapper, and all member↔member,
member↔platform, and Moderators-group threads, stay. Each affected member with
a push subscription gets one dismiss push for the tags `conversation:<id>` of
the removed threads, carrying the badge count after the removal; it is written
in the same transaction as the deletes. The run is recorded in `app_setting`
(`member_damus_cleanup`) in that transaction too, so later boots remove nothing
and a thread stored after the run stays; any failure, a dismiss write
included, rolls everything back and the next boot tries again. The step
runs only after the boot's external-zapper backfill completed without an error
and below its 10,000-receipt ceiling; otherwise the boot logs
`conversations.damus_cleanup.deferred`, writes no marker, and a later boot
runs it. Inside the transaction `nostr_zapper` is locked against new
entitlements and read again, so a counterpart that becomes a zapper during the
run keeps its thread. Every deleted
and inserted row is recorded in `db_change`. The boot logs one
`conversations.damus_cleanup` event with the number of removed threads and
messages. `GET /conversations` no longer lists a removed thread or counts it in
`unreadCount`. A relay can return an event of a removed thread again within
the query window; event-id dedupe no longer finds it, and the admission rule
above skips it, because its sender is not a known contact.

Known limitation: if the payer's wallet publishes no kind:9735 receipt, the
external zapper gains no website visibility. Operator manual settlement
covers member-created forum invoices only; it cannot create an external
zapper entitlement.

### `GET /messages/places`

Bearer session required. After auth, the same `forum.read` gate as
`GET /messages` (401 without a session; 409 `missing_requirements` when
rules are missing). Query `limit` is an integer 1..1000 (default **1000**);
otherwise **400** `{ "error": "Invalid limit" }`. Body
`{ "places": [{ "id", "name", "createdAt", "lat", "lng", "label", "address", "shop", "countryCode", "shopNpub", "accountId?" }] }`.
`shop` is true when the note text contains the shop tag. `countryCode` is the
ISO 3166-1 alpha-2 code of the country or territory that contains the pin,
read from its coordinates on every request (never stored, so existing pins need
no backfill), or `null` for a pin in the open sea. The app counts the shops per
`countryCode` for the Shops country filter and passes the same code to
`GET /messages?country=`. `accountId` is set for a 21gifts author and omitted for an external pin.
`shopNpub` is the npub only when the row is a currently listed shop with a
stored identity; otherwise it is JSON null.
`address` is `{ "street", "houseNumber", "postalCode", "city", "country" }` or JSON `null`.
`createdAt` is ISO-8601. Newest first (`created_at` desc, `id` desc). Only
live top-level rows with both coordinates. Replies and hidden notes are
excluded.

### `GET /messages/shops/public`

Public, read-only, no session; a bearer is ignored. Registered before
`GET /messages/:id`. Lists the shops for the 21.gifts homepage map and table:
exactly the set the OpenCryptoPay place push publishes. The store read
(`listShopPins`) takes live top-level notes with both coordinates, the shop
tag, a till account and a shop identity, newest first (`created_at` desc,
`id` desc), capped at **1000** rows. The route then keeps a row only when it
is a listed shop (`shopNpub` set) and `shopOcpPlaceInput` accepts it
(`shopPlaceProblem` and `shopTextProblem`). The cap is a bound on rows read,
applied before that gate: rows the gate drops still count toward it. Body:

```json
{ "shops": [{ "id", "name", "description", "lat", "lng", "street", "houseNumber", "postalCode", "city", "country", "countryCode", "shopNpub", "photoUrl?" }] }
```

`name` is the pin label, `description` is `shopDescription` of the note text,
the address parts are the pin's structured address, `countryCode` is
`placeCountryCode` of the coordinates (or `null`), and `photoUrl` is the public
`GET /messages/:id/photo.<ext>` URL, present only when the note has a photo.
No other field is sent: no author name, account id, creation time, author
pubkey or till account. Pins that are not shops, unlisted or incomplete shops,
replies and hidden notes are absent. **200** carries
`Cache-Control: public, max-age=60`. A store failure is **503**
`{ "error": "Messages are unavailable" }` with `Cache-Control: no-store` and
logs `messages.shops_public.failed`.

`GET /shops` stays the paged directory of every public shop (no pin or
address required, `{ npub, name, place }`, 20 per page by default) that the
shop pages and NIP-05 use; this route is the unpaged, complete-only map set
with the map's address and photo fields.

### `GET /messages/compose-target`

Bearer session required. After auth, `requireAction(account, 'forum.post')`
(rules + name + username + a verified wallet). Returns the official platform
profile note so a basis account can invoice 1 sat to 21.gifts before posting
or replying:

```json
{ "messageId": "<uuid>", "sats": 0, "firstPostFree": true }
```

`firstPostFree` is `true` when the caller has no top-level note of its own
other than its profile note (About me), live or soft-hidden. Replies and
conversation messages do not count. It does not reset. While it is `true`, a
text-only top-level `POST /messages` is stored without the 1-sat fee (see
[First post free](#first-post-free)).

Ensures that profile note exists. Unless `firstPostFree` is `true` (then the
client posts directly), the client calls `POST /messages/:id/invoice` on
`messageId`. A later indexed member/invoice zap
on that note turns the zap comment into the payer’s top-level post (`sats` 0
on the new row). An external zap on that same note still inserts a gift-reply
under it. The worker always includes that profile note’s `event_id` in the relay
query, even after the note ages out of `listLatest`. A comment `inReplyTo:<uuid>\n<body>` becomes a reply on that live
top-level parent; a missing, hidden, or nested parent falls back to a
top-level post with the remaining body. An empty comment does not create a
blank living-room post. The 1-sat compose fee is a platform payment, not a
forum gift: `GET /wallets/usage` omits a non-heart invoice on the platform
account's profile note (the note named by `account.profile_message_id`) from
its paid forum gifts and forum series. An ordinary platform-authored note is
not the profile note, so a gift on it counts. A heart on the profile note keeps
the heart rule.

Missing/invalid/expired bearer → **Response** `401`:

```json
{ "error": "Unauthorized" }
```

Missing required fields → **Response** `409`:

```json
{ "error": "missing_requirements", "missing": ["rules", "name", "username", "lightning-address"] }
```

Platform account without a receiving address →
**Response** `400`:

```json
{ "error": "This message cannot be paid yet", "code": "cannot_receive" }
```

Platform note not signed yet → **Response** `400`
`{ "error": "This message cannot be paid yet" }` (no `code`).

No platform account, missing or soft-hidden profile note, or store failure → **Response**
`503`:

```json
{ "error": "Messages are unavailable" }
```

### `POST /messages`

Post to the public member forum. Bearer session required. JSON body (not
multipart) with text and/or one photo, optional `photos` (array, max 10,
each `{ contentType, data, takenAt? }` same shape as singular `photo`), an
optional parent UUID, and optional `goalSats` (positive integer 1..10_000_000
on a top-level note only). Required `shopUsername` (JSON string or multipart field) on a top-level shop note stores that account on the same insert as the note and does not write `message_edit`. Omitted, null, blank, or `@` alone on a top-level shop note is 400 `A shop note needs a shop account` after the shop pin checks pass, and nothing is stored. The same blank value on a note that is not a shop stores nothing. A non-string is 400 `Username is not valid`. A reply, or a note that is not a shop, with a non-blank username is 400 `Only a shop note can set a shop account` before the handle is normalised or looked up. After that, a handle `normalizeUsername` rejects is 400 `Username is not valid`. An unknown username, or a stored username that is null or blank, is 404 `No account with that username`. A media replay of an existing live note does not change its shop account. Optional `takenAt` is `YYYY-MM-DDTHH:MM:SS` with an optional `±HH:MM`
offset, a real calendar date, and a year from 1990 through the current UTC
year + 1. `Z`, a fractional second, a leap second, a non-string, or a missing
value is stored null and does not return 400:

Top-level with a goal:

```json
{
  "text": "…",
  "goalSats": 21000,
  "photo": {
    "contentType": "image/jpeg",
    "data": "<base64>",
    "takenAt": "2026-09-22T11:40:00+08:00"
  }
}
```

Reply (no `goalSats`; a positive `goalSats` with `inReplyTo` is 400). `takenAt` may be omitted:

```json
{
  "text": "…",
  "inReplyTo": "<uuid>",
  "photo": { "contentType": "image/jpeg", "data": "<base64>" }
}
```

Non-empty `photos` wins over singular `photo`. Dual-send `{ photo, photos }`
uses `photos` when the array is non-empty. Eleven items → **400**
`{ "error": "At most 10 photos" }`. `{ "text": "hello" }` without
`photo`/`photos` remains valid. Photo-only posts (singular `photo` or
non-empty `photos`) are allowed (`text` may be omitted or empty when a
photo is present). At least one of (non-empty trimmed text, singular photo,
non-empty `photos`) is required. Optional `inReplyTo`
is a **top-level** parent message UUID (JSON only; sets `parentId` for a
one-level NIP-10 reply). Missing or non-UUID `inReplyTo`, a parent that
is not in the store, or a parent that is itself a reply (`parentId` not
null) → **404** `{ "error": "Not found" }`. Anyone below `verified`
posting unpaid **text-only** → **403**
`{ "error": "A post needs a Bitcoin payment" }` or `{ "error": "A reply needs a Bitcoin payment" }`
for `inReplyTo`, except the free first post below and a reply whose parent
note the caller wrote: that reply is free for every role, because a wallet
cannot pay itself. It still passes the reply limiter and the Sunday rule. A photo or video body from `basis` is **200**. Pay 1 sat to
21.gifts first (`GET /messages/compose-target`
then `POST /messages/:id/invoice` on that platform profile note). Optional
`goalSats` omitted, JSON `null`, or a missing/empty multipart field means
no goal. Multipart accepts `goalSats` as a decimal digit string. A positive
`goalSats` together with `inReplyTo` → **400** `{ "error": "A reply cannot ask for a goal" }`.
Optional `place` is `{ lat, lng, label?, address? }`. Omitted or null stores no pin
and the 200 JSON omits `place`. `address` omitted or null stores `address: null`.
Invalid place is 400 with `Place must be a latitude and longitude`,
`Place label must be at most 80 characters`, or `Place address is invalid`.
`inReplyTo` together with a non-null place is 400
`{ "error": "A reply cannot include a place" }`. Multipart fields are
`placeLat`, `placeLng`, optional `placeLabel`, and optional
`placeStreet`, `placeHouseNumber`, `placePostalCode`, `placeCity`,
`placeCountry` (always top-level). Both coordinates empty means no pin.
Any of those address fields set while both coordinates are missing is 400
`Place must be a latitude and longitude` and nothing is stored. A missing
or blank label without coordinates still stores no pin. Exactly one
coordinate set is 400 `Place must be a latitude and longitude`.
All five address fields blank means no address; any present field requires
all five (same `Place address is invalid`). A top-level note whose text has
`#21GiftsShop` and that has no pin is **400**
`{ "error": "Shop name is required" }` and nothing is stored, because the
shop name is the pin label. That check runs before the shop-account check.
A pin on that note must pass `shopPlaceProblem` then `shopTextProblem`;
otherwise **400** with that shop error and nothing is stored. A reply, and
a note that is not a shop, may still omit the pin.
An invalid multipart `goalSats` → **400** `{ "error": "Goal must be a positive whole-sat amount" }`.
A post sends either legacy `goalSats` alone, or both `goalCurrency` (`BTC`, `USD`, `CHF`, `EUR`, or `PHP`) and `goalAmount` (trimmed decimal string, comma or dot, at most eight fractional digits). Both styles together, only one of the new pair, a non-string `goalAmount`, or a string that fails that grammar → **400** `{ "error": "Send either goalSats or both goalCurrency and goalAmount" }`. A reply that sends `goalSats`, `goalCurrency`, `goalAmount`, `goalRepayable`, or `goalTermDays` → **400** `{ "error": "A reply cannot ask for a goal" }`. Optional `goalRepayable` (JSON boolean or multipart string) marks a top-level ask as repayable. Absent, JSON `null`, or a missing/empty multipart field stores SQL NULL and the 200 JSON omits the key. JSON `true` or multipart `"true"` stores `true` only when this create also stores an ask (`goalSats`, or both `goalCurrency` and `goalAmount`) and a term; the 200 JSON then includes `goalRepayable: true`. JSON `false`, any other type, or any other string → **400** `{ "error": "Ask obligation must be true" }`. `true` without an ask → **400** `{ "error": "A repayment obligation needs an ask" }`. `true` on a fiat ask (`USD`, `CHF`, `EUR`, or `PHP`) whose typed amount rounds half-up to 0 cents (below 0.005, for example `0.004`) → **400** `{ "error": "Ask amount is unavailable" }`: a fiat credit is funded only when its collected cents reach the typed cents, and a 0-cent goal is never reached, so the credit would collect forever and its repayment plan would never get a date. `0.005` rounds to `0.01` and is stored. A fiat ask that small without `goalRepayable` is still stored. Stored values are SQL NULL or TRUE, never `false`. Optional `goalTermDays` (JSON number or multipart digits) is the agreed repayment term in whole days. Absent, JSON `null`, or a missing/empty multipart field stores SQL NULL and the 200 JSON omits the key. A whole number from 1 to 3650 stores that integer only when this create also stores `goalRepayable: true` and an ask; the 200 JSON then includes `goalTermDays` as that integer. Anything else, including 0, 3651, a fraction, or a string that is not an integer → **400** `{ "error": "Ask term must be a whole number of days from 1 to 3650" }`. A term without `goalRepayable: true` → **400** `{ "error": "A repayment term needs a repayable ask" }`. `goalRepayable: true` without a term → **400** `{ "error": "A repayable ask needs a term in days" }`. Interest is not stored. `goal_funded_at` is set when the ask is first reached: for a fiat ask (`goal_currency` `USD`, `CHF`, `EUR`, or `PHP` with a `goal_amount`) when the collected amount in the ask currency (the gift-time snapshots on the note; a gift without one adds nothing, sats do not count) reaches the typed amount rounded to cents (`ROUND(goal_amount, 2)`, above 0); for a bitcoin ask, a legacy `goalSats` ask, or a fiat ask without a typed amount when collected sats reach a positive `goal_sats`. A gift's snapshot is priced by the server, or is the payer's shown amount only after `POST /messages/:id/invoice` bounded it by a fresh stored spot; a shown amount that cannot be checked mints no invoice, so it never counts. The spot check and its mark reach production in the same release: every invoice that route pins from that release on is marked `message_invoice.fiat_spot_checked = true`. The column has no backfill, so every invoice minted before that release has `fiat_spot_checked` NULL and counts as unchecked. In production none of those was checked against a spot. A non-production environment that already ran the spot check from `develop` before the column existed holds invoices that were checked but count as unchecked as well; that is accepted, because no cut-off time is right for every environment and a wrong one would mark unchecked production rows as checked. A forum invoice minted before that release may hold the payer's shown amount without a spot check, and settlement has no age limit on the invoice, so such an invoice can be paid or indexed long after the release; totals collected before the release may already contain such amounts. Committed amounts are not priced again (`docs/fiat-amounts.md`). On any ask but a repayable fiat ask that is still collecting, such an invoice that settles later still counts its shown amount. On a repayable fiat ask that is still collecting, settlement holds every gift to that rule once more, whatever path it came by: a zap without a 21.gifts invoice and an invoice minted unpinned are priced, when they settle, at a stored spot quote whose `asOf` lies less than 10 minutes before or after their payment time (the receipt's `created_at`), never at a later spot, and never by `POST /debug/invoices/settle`, which does not know the payment time; a gift that gets no amount in the ask currency (no quote near its payment, or an invoice pinned without that currency) and an invoice pinned with amounts the server never checked (`fiat_spot_checked` not `true`, which includes every invoice pinned before the release above) are not stored while the ask collects (see the zap ingest below and `POST /debug/invoices/settle`). Once the ask is funded or closed, such a gift is stored like a gift to any other note when a later ingest still reads its receipt, after `goal_funded_at`, so it is no giver. A gift paid in the app over Spark that is still refused an hour after its invoice was issued is never ingested again, so it is never stored, not even after the ask is funded or closed (see the zap ingest below). A Fond or platform payout to such an ask (`settleProvenGift`) adds its sats but no amount in any currency, so it does not count toward the typed amount. A fiat ask has no typed amount when `goal_amount` is NULL; in the in-memory store an empty or unparsable `goalAmount` is the same case. A stored `goal_funded_at` never changes. Repayment is due each UTC day starting the day after that for `goal_term_days` days, but for every credit never before 2026-11-28 UTC. 21.gifts was unreachable from 2026-11-18 through 2026-11-27, so a credit that filled on or before 2026-11-27 starts on 2026-11-28 (day 0 is 2026-11-28); every day of that plan moves by the same number of days and keeps its day number. A credit that filled on 2026-11-28 or later starts the day after it filled. `GET /messages/:id/repayment` returns that first day as `startsOn`. Each giver is repaid exactly what they paid: their sats on a bitcoin ask, or the cents of the goal currency recorded on their payments on a fiat ask. A fraction below one sat or one cent carries to a later day until it is one whole unit, so a gift of 1 sat or 1 cent comes back in full. The shares of one day add up to that day's split of the total, with the remainder on the last day. The author pays the next unpaid share at that giver's Lightning address. A fiat share is priced in bitcoin at the rate of the day it is paid. A paid zap whose invoice description is `repay:<day>:<accountId>` is stored in `message_repayment` and does not increase the ask. `GET /messages/:id/repayment` is public on a live repayable ask and lists every giver and every Lightning repayment (who, how much, which UTC day, and whether it is paid, due, or still scheduled). Dates are omitted until the credit is fully given. Sats with no 21.gifts payer are reported separately and are not repaid. The flag and term are not written into Nostr event content or the note text. A BTC `goalAmount` is the whole-sat canonical string: a dot, no exponent, no leading zeros, and no trailing fractional zeros (`10.` and `10.0` are `10`). A fiat `goalAmount` keeps the typed decimal after trim and a comma turned into a dot (`5.00` stays `5.00`, `1.0` stays `1.0`), and that string is also stored in `goal_amount_text`. A read uses `goal_amount_text` when it is a non-empty string, otherwise the numeric column. `goal_sats` is that integer for `BTC` (1..10_000_000; a missing spot quote does not reject it). For fiat, sats are half-up from the current spot rate of the typed currency (`round(typed * 1e8 / fiatPerBtc)`), and a positive amount that rounds to 0 becomes 1. Fiat needs a spot quote that prices the typed currency and a result in 1..10_000_000; otherwise **400** `{ "error": "Ask amount is unavailable" }`. If the spot read throws for a fiat ask → **503** `{ "error": "Messages are unavailable" }`. A BTC ask still stores the typed sats when the spot read throws or returns no quote. The typed currency's snapshot is the typed amount at two decimals, not a satoshi round trip. The other three currencies are frozen from that same spot quote and are null when their rate is missing. A BTC ask freezes each fiat snapshot from the spot, or leaves it null. Frozen columns `goal_currency`, `goal_amount`, and `goal_fiat_usd` / `goal_fiat_chf` / `goal_fiat_eur` / `goal_fiat_php` are null when there is no currency ask. Legacy rows keep `goal_sats` and leave the new columns null (no backfill). Public, debug, and hidden JSON include `goalRepayable: true` only when the column is true and omit the key when null (never emit `false`). Public and debug JSON omit the currency-ask keys when `goal_currency` is null. When it is set they include `goalCurrency`, `goalAmount` (the stored typed string, not the two-decimal snapshot), `goalSats`, and `goalAmountUsd` / `goalAmountChf` / `goalAmountEur` / `goalAmountPhp` (two-decimal string or null). Payment progress fiat stays the sum of the per-payment gift-day snapshots of the gifts counted on the note; a Fond or platform payout to a fiat credit that is still collecting adds none, although its gift row and gift reply keep the payout's amount (see above). A null component on a later payment does not wipe a stored total; a null stored column is assigned the next non-null snapshot and is not rebuilt. One-time and Daily are still not stored. Settlement is not moved onto Coinbase spot.
For repayment pricing, “the rate of the day it is paid” means the current
stored `FxSpotQuote` at invoice creation. The quote is read once per request.
Gift rows and their daily proportions are not read. Not-yet-invoiced units move
with the spot; an open invoice and a settled part keep their stored sats.

Every public, debug, and hidden forum message JSON that can carry
`goalRepayable: true` also carries `goalClosedAt` as an ISO-8601 string when
`goal_closed_at` is set and omits `goalClosedAt` otherwise. This applies to
lists, single messages, member feeds and profile messages, external-author
feeds, funding surfaces, and the corresponding `GET /view/:viewKey` surfaces.

The same public, debug, and hidden forum message JSON carries `goalFundedAt`
as an ISO-8601 string exactly when `message.goal_funded_at` is set on a
top-level note and omits the key otherwise; a reply never carries it (even
with a stray stamp), and a note without an ask has no stamp. The value
is the stored stamp, not a recount of the collected totals. A stored
`goal_funded_at` never moves, so a fiat credit that reached its goal under the
earlier sats rule stays funded even when its collected fiat is below the typed
amount. Clients take "funded" from this key and do not compute it. The api
only reads the existing `message.goal_funded_at` column for it (no schema
change); both stores return it on every row.

JSON type/range errors keep **400** `{ "error": "Expected a JSON body with text and/or photo" }`.
Above 10_000_000 is rejected, not clamped. Multipart video posts do not
accept `inReplyTo` (they are always top-level).

After auth, `requireAction(account, 'forum.post')` requires rules agreement,
a non-blank display name, a non-blank username, and a verified in-app
wallet (`lightning-address`; skip timestamps do not satisfy; username cannot be skipped). The api stores a **name snapshot** (trimmed account name at
post time), normalised text (possibly `""` for photo-only), optional
JPEG/PNG/WebP bytes (≤ 1 MiB; MIME from magic bytes), `parentId` (null for
top-level notes), and a timestamp. Text longer than **8000** after trim, or
with disallowed C0/DEL controls, is rejected. Newlines (`\n`, `\r`) are
allowed. The **200** body is the public message object itself (not wrapped
in `{ messages }`), including `sats`, `payable`, `authorCanReceive` (a freshly
created note is not signed yet, so `payable` is false while `authorCanReceive`
is true when the author can receive), `hasPhoto`, `photoCount`
(0–10; always present; `hasPhoto` still means photo 0 exists), `photoTakenAts`
(always; length equals `photoCount`; null when unknown; `[]` when there are no
stills) and `photoTakenAt` only when `photoCount` is 1, `hasVideo`,
`videoContentType`, and always `shopNpub` (the npub of a currently listed
shop with a key, otherwise JSON `null`). May include `goalSats` (positive integer on a top-level
note; omitted when unset). May include `goalRepayable: true` when the stored
column is true (omitted when null; never false). May include `goalFundedAt` as
an ISO-8601 string when `goal_funded_at` is set (omitted otherwise). May include `goalClosedAt` as
an ISO-8601 string when `goal_closed_at` is set (omitted otherwise). May include
`goalTermDays` when the stored column is not null (omitted when null). May include
`accountId` (21gifts author id) and `mentions`
(`{ accountId, username }[]`, only when that list is non-empty). A stored
self mark does not notify the author. Other marks fan out one
`forum_mention` per person. That is the only in-app row and the only Web
Push for that note for that person (`forum_post` / `forum_reply` exclude
them). `GET /notifications` drops and deletes a stored generic row when
the scan also has `forum_mention` for the same `replyId`. No
`replyCount`, and no photo or video bytes in the JSON. `sats` is 0 and
`payable` is false until the worker signs the note (and stays false without
an author receiving address). `role` is the posting session account's live `account.role`. Web Push and in-app rows for a **top-level** note (`notifyForumPost`, kind
`forum_post`, `url` `/messages/<id>`, `tag` `forum_post:<id>`) and for a
**reply** (`notifyForumReply`, kind `forum_reply`, `url` `/messages/<replyId>`,
`tag` `forum_reply:<replyId>`) fan out in-app to every account except the
actor and except each account marked on the created row (no-op when the actor is the official platform account), then filter recipients by each account's `notificationLevel`
(`all` / `active` / `mentions` / `none`). The excluded ids are the created row's mention account ids other than the author, deduped; an empty list omits `excludeAccountIds`. Web Push still goes only to bell subscribers
and uses the same level filter. Damus-only parents still
fan out. A self-reply skips only the actor. The same mark exclusion applies to the reply fan-out. `GET /notifications` applies the
same `notificationLevel` filter to stored rows.
The booted process always has notification and push stores (in-memory without
`DATABASE_URL`, Postgres when it is set). Photo-only empty text still
notifies. Missing `pushStore` still writes in-app rows. Notification or
push failure does not fail the **200**. Top-level notes and replies are
counted in two separate per-account budgets: a top-level note (no
`inReplyTo`) allows 1 per second, 6 per sliding hour, and 20 per UTC calendar
day; a reply allows 1 per second, 30 per sliding hour, and 100 per UTC
calendar day. A reply never spends top-level budget and a top-level note
never spends reply budget. Over-limit posters get **429**
`{ "error": "Too many messages" }` (log event `messages.rate_limited`) with
`Retry-After: 1` when the 1-second window refused and `Retry-After: 10` when
the hourly or daily cap refused. An account at least `software_developer` (`software_developer`, `initiator`, `founder`) is exempt from both budgets, and its posts are not
counted. A second **live** photo/video
POST with the same account, parent, normalised text, media bytes, and pin returns
**200** with the existing row (no extra burst slot, no second top-level push).
The same media with a different pin is **409**
`{ "error": "A live note with this media already exists" }`.
Text-only posts are unchanged (still **429** on burst). After a **new**
top-level persist, the welcome ping is sent and awaited before the daily
ping. `address` is the author's wallet-backed receiving address (no verified
wallet → no ping). With `PAYOUT_SIGNER=fond` the api queues the decided instruction for `address` in `fond_payout` for the Fond member
(see [Fond payouts](#fond-payouts-fond); awaited; `messageId` is the UUID of the new
top-level row) only when `eligibleToday` for the author's funding grant and,
from `RECOVERY_SHARE_REQUIRED_FROM`, a 21.gifts recovery share, qualifying
server-verified shop payments today and yesterday UTC summing to at least half
the daily grant rounded up, **and** the new row has media (`hasPhoto` /
`hasVideo` / `photoCount > 0`).
Otherwise no ping, log `spend.ping.skipped` / `no_shop_payment` for that
missing condition, `not_eligible` for another ineligible condition, or
`no_media` (eligible text-only). When the author is an exactly `verified`
non-platform account and any live top-level photo or video exists, including
the About-me note, the api also
pings `{ address, kind: "welcome" }` for that note (queued in `fond_payout`
with `PAYOUT_SIGNER=fond`), independent
of `eligibleToday` and independent of whether the new row itself has media.
The welcome gift replaces the daily gift on that same UTC day. A later UTC
day still queues the daily gift.
The same ping runs when the account becomes exactly `verified` and is
non-platform, and when About me is saved while welcome-eligible. Every 15 minutes, while an operator has turned it on
with `PUT /debug/welcome-sweep`, the welcome sweep welcome-pings every exactly
`verified` non-platform account that already has a live top-level photo
or video (About me or a living-room post), so the gift still goes out when the photo post and
verification happened in either order. A process starts with the sweep off,
so its run at boot pings nobody (`spend.ping.skipped` / `sweep_off`).
`GET /debug/welcome-sweep` lists the accounts it would ping without pinging.
The sweep does not yet meet point 6 of the
[hard rule](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based):
it does not log an account it finds as a defect of the event path.
The welcome gift is once per account, not once per address: an account that
already has a reply with the text `Welcome` under one of its notes authored
by the platform account or the configured Fond account (live or hidden), a recorded `welcome` gift paid to its legacy external
address (the local part of `account.lightning_address` equals the gift's
recipient handle), or a recorded `welcome` gift with description
`21gifts welcome` under its username at or after its wallet verification, is
not pinged again (`spend.ping.skipped` / `welcomed` for a single-account
ping), whichever address the gift went to, so a member whose receiving address
changed is not paid twice. Replies, every role other than exactly `verified`,
and the platform account do not welcome-ping. An eligible text-only post with
no photo or video anywhere does not welcome-ping.
Errors are logged; the POST still
returns **200**. Replies do not ping. Idempotent media replay does not ping
again. Unset or blank `PAYOUT_SIGNER` skips the ping; the
process still boots. The worker signs a
top-level kind:1 (content includes Damus-visible `#bitcoin` and `#21gifts`, and when the author's `location` is non-null also `#<locationHashtagName>` plus a `t` tag (not on the profile note);
forum `text` stays the member's words) and fans out when `NOSTR_PUBLISH=1`.

Missing/invalid/expired bearer → **Response** `401`:

```json
{ "error": "Unauthorized" }
```

Missing required fields → **Response** `409`:

```json
{ "error": "missing_requirements", "missing": ["rules", "name", "username", "lightning-address"] }
```

(`missing` is never empty; order is `rules`, then `name`, then `username`,
then `lightning-address`. A named, rules-agreed, username-set account
without a verified wallet yields `["lightning-address"]` only.)

Body is not JSON with `text` and/or `photo` → **Response** `400`:

```json
{ "error": "Expected a JSON body with text and/or photo" }
```

Text longer than 8000 after trim, or contains a disallowed control →
**Response** `400`:

```json
{ "error": "Text must be 1–8000 characters" }
```

Whitespace-only / empty text with no photo and no non-empty `photos` →
**Response** `400`:

```json
{ "error": "Text must be 1–8000 characters or include a photo" }
```

`photo` present but invalid base64, wrong magic (not JPEG/PNG/WebP), empty,
or decoded size `> 1_048_576` → **Response** `400`:

```json
{ "error": "Photo must be a JPEG, PNG, or WebP under 1 MiB" }
```

`photos.length > 10` → **Response** `400`:

```json
{ "error": "At most 10 photos" }
```

`inReplyTo` present but not a UUID, the parent is missing, or the parent
is itself a reply →
**Response** `404`:

```json
{ "error": "Not found" }
```

Anyone below `verified` posting an unpaid text-only top-level note after
their first post →
**Response** `403`:

```json
{ "error": "A post needs a Bitcoin payment" }
```

<a id="first-post-free"></a>
**First post free.** A text-only top-level note from anyone below `verified`
is stored without the fee when the account has no top-level note of its own
other than its profile note (About me), live or soft-hidden. Replies and
conversation messages do not count. An unpaid text-only reply on someone else's
note stays **403** without the fee; a reply on the caller's own note is free and
does not use the free first post.
The rule is checked again inside the insert: the row is written only while it
still holds and is marked `first_post_free`, which is unique per account. Of
two concurrent first posts, one is **200** and the other is **403**
`{ "error": "A post needs a Bitcoin payment" }`, so the client falls back to
the paid flow. `GET /messages/compose-target` reports the rule as
`firstPostFree`. A failing check is **503** `{ "error": "Messages are unavailable" }`.

Anyone below `verified` posting an unpaid text-only reply (`inReplyTo`) to a
note someone else wrote → **Response** `403`:

```json
{ "error": "A reply needs a Bitcoin payment" }
```

Store failure → **Response** `503`:

```json
{ "error": "Messages are unavailable" }
```

Success → **Response** `200`:

```json
{
  "id": "<uuid>",
  "name": "Ada",
  "text": "Thank you!",
  "createdAt": "2026-08-28T12:00:00.000Z",
  "sats": 0,
  "payable": false,
  "authorCanReceive": true,
  "hasPhoto": false,
  "photoCount": 0,
  "photoTakenAts": [],
  "hasVideo": false,
  "videoContentType": null,
  "shopNpub": null,
  "role": "verified"
}
```

A new note that is a public shop when it is read again after the commit gets
its shop key, and creating the key queues its OpenCryptoPay place outbox (see
the public shop rule above); the sender then PUTs a shop that is listed. A
public shop that is not listed clears that flag and sends nothing. A note
gone, hidden, or no longer a shop by that read gets no key, and nothing is
sent. A replay creates no key and queues nothing.

### `POST /messages/:id/invoice`

Signed-in pay-on-note. Bearer session required. `:id` is a UUID (`MESSAGE_ID_RE`).
Body `{ "sats": <int 1..10_000_000>, "text"?: "<string>", "amountUsd"?: "<string>|null", "amountChf"?: "<string>|null", "amountEur"?: "<string>|null", "amountPhp"?: "<string>|null", "heart"?: <boolean> }`. Optional `text` is the
NIP-57 zap-request `content` (same 1–8000 forum rules; omit or whitespace = gift-only).
Optional `heart: true` asks for a heart whose amount is the request's `sats`
instead of a gift; the server does not read the sender's stored `heartSats`
(the app normally sends that value) and does not require the two to match (see
[Hearts](#hearts) below); omitted or `false` is a gift.
Omitting every amount key leaves the invoice unpinned, except on a fiat credit that is still collecting, where the server pins the spot value of the sats (below). Any present amount key records all four as the shown amounts (a missing sibling is null); they pin the invoice only once the spot check below passes, and otherwise no invoice is minted. `"0"`, `"0.0"`, and `"0.00"` are stored as `"0.00"`. An unusable amount string is **400** `{ "error": "Expected a JSON body with a positive \"sats\" integer" }`.
Invalid `text` → **400** `{ "error": "Text must be 1–8000 characters" }`.
A pinned amount becomes the gift's settlement snapshot: it is added to the
note's collected totals (which decide when a fiat credit is funded) and is the
giver's recorded amount in a repayment plan. So the server bounds it by the
current stored `FxSpotQuote` (read once, after the body, text, and sats
checks). A quote whose `asOf` is 10 minutes old or older, or unreadable, counts
as no quote (`FX_SPOT_MAX_AGE_MS`, the one window the shop price check also
uses). Each shown amount
above 0, in cents, may be at most the exact spot value of `sats` in that
currency plus 10 % (`sats × fiatPerBtc × 1.10 / 10^8`), not rounded up to a
cent: at 50 000 USD per BTC, 1 sat may only show `0.00`, and 19 sats is the
least that may show `0.01`. So many small gifts together never claim more than
their sats' spot value plus 10 %. One amount above that → **400**
`{ "error": "Shown amount is above the current price" }`, result `bad_body`,
and no invoice is minted. Without a usable quote, when the spot read throws,
or when the quote has no rate for a shown currency above 0, the request fails
closed → **503** `{ "error": "Messages are unavailable" }`, result
`spot_unavailable`, and no invoice is minted, so no `ok` row exists; a shown
amount is never stored unchecked and later replaced by the sats priced at
another spot (`docs/fiat-amounts.md`). Every pinned row this route writes is
marked `fiat_spot_checked = true`. This check and that mark reach production
in the same release, and the column has no backfill: every row minted before
that release has `fiat_spot_checked` NULL and counts as unchecked, including
rows a non-production environment already checked while it ran this check
from `develop` without the column (accepted: no cut-off time is right for
every environment, and in production no earlier row was checked). Such an
`ok` row may be pinned with an unchecked shown amount; it is kept as it was
committed and never priced again. It counts when it settles, except on a fiat
credit that is still collecting, where it is not stored (`fiat_unchecked`,
see below). Shown amounts that are all `0.00` or
null claim nothing and need no quote. On a fiat credit that is still
collecting (`goalRepayable`, a typed amount in USD, CHF, EUR, or PHP, no
`goal_funded_at`), every gift or heart is minted with an amount in the credit
currency, checked after the note is read under its lock and found open. A gift
without one would add sats but nothing toward the goal, and its sats would be
priced only at settlement, at a later spot or not at all. So:

- Pinned amounts whose amount in the credit currency is null → **400**
  `{ "error": "A gift to this credit needs an amount in its currency" }`,
  result `bad_body`, and no invoice is minted (`"0.00"` is an amount).
- With no amount key at all, the server pins the gift itself: it prices
  `sats` at the same stored `FxSpotQuote` under the same 10-minute window, in
  each currency the quote has a positive rate for, rounded down to a cent
  (`floor(sats × fiatPerBtc × 100 / 10^8)` cents, so the amount never favours
  the payer and is always within the check above), and stores those four as
  the invoice's pinned amounts (`fiatPinned: true`; a currency without a rate
  is null). Settlement adds exactly those amounts. Without a usable quote, when
  the spot read throws, or when the quote has no rate for the credit currency,
  the request fails closed → **503** `{ "error": "Messages are unavailable" }`,
  result `spot_unavailable`, and no invoice is minted.

Settlement applies the same rule to gifts that did not pass this check: a zap
without a 21.gifts invoice and an `ok` row minted unpinned before it are priced
at the same stored quote when they settle, with the same 10-minute window
measured from their payment time (the receipt's `created_at`) instead of from
the settlement, or are not stored while the credit collects (zap ingest reason
`spot_unavailable` or `credit_currency`). An `ok` row pinned with amounts the server never checked
(`fiat_spot_checked` not `true`) is not stored while the credit collects
(`fiat_unchecked`); its amounts are not replaced by a spot price.

On any other note (a bitcoin or legacy ask, a funded credit, a plain note, a
reply) a gift without amount keys stays unpinned and reads no
spot here. An attempt refused before or by these checks (400 invalid `text`,
400 `bad_body` above the spot or without the credit currency, 503
`spot_unavailable`) records the sent amounts, if any, with
`fiatPinned: false`. An attempt refused after them (for example `not_found`,
`credit_closed`, `no_author`, `no_event`, `self_heart`, `self_reply`, `no_key`,
`heart_unavailable`, `rate_limited`) records the checked amounts as they would
have been pinned (`fiatPinned: true`); like every row but `ok`, it hands out
no invoice and never settles.
The api signs a NIP-57 zap request with the
**payer** key and returns a BOLT11 invoice for the **author's** receiving address
(see [Receiving address](#receiving-address))
**only** when the minted invoice's `description_hash` equals SHA-256 of the
zap-request JSON (`isNip57Invoice`). That JSON is serialised with the NIP-01
field order `id, pubkey, created_at, kind, tags, content, sig`, and the exact
string is both the LNURL `nostr=` value and the SHA-256 input. A validated
kind:9735 receipt credits the
paid row (`:id`, which may be a reply). After that increment (never in the same
SQL CTE), the worker inserts a reply from the payer (`text` from the zap-request
comment or `""`, `sats` = this zap) only when the paid row is top-level
(`parentId` null) and is not the official platform profile note. A zap on
that platform note (`GET /messages/compose-target`) instead creates the
payer’s post or `inReplyTo:` reply with `sats` 0 — the sat paid 21.gifts,
not the new row. Member invoices keep the existing relaxed signed-request
attribution. An external payer must pass the strict description-hash, target,
amount, signature, replay, and block checks described under `GET /messages`;
its gift-reply has `accountId` null, `via: "nostr"`, and is never signed by the
platform. A zap on a signed reply is `addSats` only (no nested gift-reply), but
a verified external payer still gains durable zapper entitlement. Gift-only
member replies (`text === ""`) and all external gift-replies stay
`nostrPublishState` `skipped` (no kind:1). Parent `sats` is the aggregate;
reply `sats` is this gift.
An invoice-less verified member receipt takes the payer account advisory lock
before the message advisory lock, re-resolves the signed 9734 pubkey while that
account lock is held, and stores only that current account mapping. A merge
that completed after the unlocked lookup therefore attributes the receipt to
the survivor.
After a newly indexed **member-note** receipt, `notifyZap` runs best-effort
(in-app rows for every account except the resolved payer, no-op when that
payer is the official platform account, then filtered by each account's
`notificationLevel`; Web Push only to bell subscribers with the same filter;
missing `pushStore` still writes in-app rows when `auth` is set; enqueue
failure logs `push.enqueue.failed`). A member/invoice zap on the official platform profile
note skips `notifyZap` and fans out `notifyForumPost` / `notifyForumReply`
plus a top-level `spendPing` only when `eligibleToday` (same gate as
`POST /messages`) and `latestTodayMediaPostId` finds the payer's qualifying
media note from the current UTC day. That media note id is sent; the newly
created text-only compose note is never sent. Ineligible logs
`spend.ping.skipped` / `not_eligible`, and missing media logs `media_post`.
An external zap on that same note still inserts a gift-reply under it. `GET /notifications` applies the same
`notificationLevel` filter to stored rows. LNURL success with a non-NIP-57 invoice
(plaintext description, missing/mismatched `description_hash`, or malformed
BOLT11) → persist `not_zap` (with rejected `pr` for debug) and **400**
`{ "error": "The author's wallet cannot receive this Bitcoin payment", "code": "cannot_receive" }`
with **no** `pr` in the body. LNURL `noZap` (author wallet does not advertise zap
receive) → same author's-wallet **400** (persist `noZap`, `pr` null). Other
LNURL/zap transport failures (`unreachable`) → **400**
`{ "error": "Could not start the Bitcoin payment" }`. It does **not** increment
`sats` (that happens when a validated kind:9735 receipt is indexed). After auth,
every attempt with a valid UUID is persisted best-effort to `message_invoice`
(result, HTTP status, `pr`, description vs `description_hash`,
`isNip57Invoice`). Store failures log `message.invoice.record_failed` and do
not change the HTTP response. A non-UUID `:id` is **404** without a persist row.
The payer account advisory lock is held before the message advisory lock and
through mint and persistence. The payer is re-read after minting; a merge that
already deleted it yields **401** and no successful invoice row or BOLT11.

Success → **Response** `200`:

```json
{ "pr": "lnbc…", "amountSats": 21, "sparkInvoice": "spark1…" }
```

`sparkInvoice` is a Spark invoice (`spark1…`) for the same amount to the
recipient's verified wallet with memo `zap:<payment hash of pr>`, or `null`
when `pr` is not for exactly that amount or free in-app payments are off (see
[Free in-app payments](#free-in-app-payments)). A recipient without a
verified wallet never reaches this 200; it is the **400** `cannot_receive`
below. `pr` is unchanged, so a
payer without an in-app wallet still pays over Lightning.

The author's address is the receiving address
(see [Receiving address](#receiving-address)); this applies to the compose-target
posting fee too, whose recipient is the official platform account.

Missing Bearer → **401** `{ "error": "Unauthorized" }`.
Payer missing living-room rules → **409** `{ "error": "missing_requirements", "missing": ["rules"] }`.
Malformed body or `sats` above 10 million → **400** `{ "error": "Expected a JSON body with a positive \"sats\" integer" }`.
Unknown id → **404** `{ "error": "Not found" }`. Author without a receiving
address (no verified wallet with the LNURL server configured) →
**400** `{ "error": "This message cannot be paid yet", "code": "cannot_receive" }`.
A note without a member author (Damus-only) → **400**
`{ "error": "The author's wallet cannot receive this Bitcoin payment", "code": "cannot_receive" }`.
Unsigned note (null or empty `eventId`) or missing recipient pubkey →
**400** `{ "error": "This message cannot be paid yet" }` (no `code`). Missing KEK →
**503** `{ "error": "Messages are unavailable" }` (before the limiter).
Over-limit (gifts: 1 per second, 20 per sliding hour per account) → **429**
`{ "error": "Too many payments" }` (`Retry-After: 1` when the 1-second window
refused, `Retry-After: 10` for the hourly cap) — an account at least
`software_developer` (`software_developer`, `initiator`, `founder`) is exempt and its attempts are not counted —
checked only after auth, amount, payable, and KEK checks succeed, so early
400/404/401/503 do not consume quota. LNURL/zap or sign failure after the
limiter still counts. Author-wallet zap failure (`noZap` or `not_zap`) →
**400** `{ "error": "The author's wallet cannot receive this Bitcoin payment", "code": "cannot_receive" }`.
Other LNURL/zap failure (`unreachable`) →
**400** `{ "error": "Could not start the Bitcoin payment" }`. Keygen/sign failure →
**503** `{ "error": "Messages are unavailable" }`.

#### Hearts

A heart is always fee-free: it is paid only with the in-app Spark invoice,
never over Lightning.

- `heart: true` accepts any positive whole `sats` like a normal payment. The
  app sends the stored `heartSats`; the server does not require the request to
  match it, so a change made on another device never rejects the payment.
- A heart on the payer's own note is **400**
  `{ "error": "You cannot send a heart to yourself" }` (attempt `self_heart`,
  no LNURL).
- A paid reply (non-empty `text`) on the payer's own note is **400**
  `{ "error": "A reply on your own note is free; post it without a payment" }`
  (attempt `self_reply`, no LNURL). That reply is posted unpaid with
  `POST /messages` and `inReplyTo`.
- When free in-app payments are off, a heart is **503**
  `{ "error": "HEART_UNAVAILABLE" }` before the limiter and before LNURL
  (attempt `heart_unavailable`).
- When the Spark invoice cannot be issued for the minted `pr` (store failure,
  or `pr` is not for the requested amount), the heart is the same **503**
  `{ "error": "HEART_UNAVAILABLE" }`. The body has no `pr`, and the attempt is
  `heart_unavailable` with `pr` null, so no `ok` row exists for that payment
  hash. A gift keeps `sparkInvoice: null` and its `pr` in that case.
- Success is the same **200** `{ pr, amountSats: <sats>, sparkInvoice }` with a
  non-null `sparkInvoice`. The attempt is `ok` with `heart: true`.
- Hearts have their own budget, separate from the gift limiter (1 per second,
  20 per hour per account). A heart neither checks nor consumes it, and a gift
  does not consume the heart budget. Per account: one heart per note per
  second, and at most 60 hearts per sliding hour across all notes. Over
  either cap → **429** `{ "error": "Too many payments" }` (`Retry-After: 1`
  for the per-note cooldown, `Retry-After: 10` for the hourly cap; attempt
  `rate_limited` with `heart: true`). An account at least `software_developer`
  (`software_developer`, `initiator`, `founder`) is exempt and its hearts are not counted.
- When the heart is indexed, sats are credited, only the note author is
  notified (`notifyHeart` with the exact invoice amount), and no gift-reply or
  living-room zap notice is written. If the invoice lookup for a receipt fails twice, the receipt is
  handled as a gift for the notice: `notifyZap` runs as for any gift.

### `GET /messages/:id/repayment`

Public credit ledger. No session. `:id` must be a UUID (`MESSAGE_ID_RE`); anything else is **404** `{ "error": "Not found" }`. **404** unless the note is live, top-level, `goalRepayable` true, and has a term. A local Sunday does not refuse this read.

Success → **Response** `200`:

```json
{
  "currency": "BTC",
  "fundedAt": null,
  "closedAt": null,
  "startsOn": null,
  "termDays": 30,
  "daysDue": 0,
  "daysPaid": 0,
  "waitingShares": 0,
  "unassignedSats": 0,
  "givers": [
    {
      "accountId": "<uuid>",
      "name": "Ada",
      "username": "ada",
      "givenSats": 21,
      "givenAmount": null,
      "canReceive": true
    }
  ],
  "repayments": [
    {
      "dayIndex": 0,
      "dueOn": null,
      "accountId": "<uuid>",
      "name": "Ada",
      "username": "ada",
      "amount": null,
      "sats": 21,
      "paidSats": 0,
      "paidAmount": null,
      "status": "scheduled",
      "waiting": false,
      "via": "lightning",
      "dueSats": null
    }
  ],
  "next": null
}
```

`currency` is `BTC`, `USD`, `CHF`, `EUR`, or `PHP`. `fundedAt` is ISO-8601 or null until the ask is first reached, by the same rule as `goal_funded_at` under `POST /messages`: for a fiat ask (`USD`, `CHF`, `EUR`, or `PHP` with a typed amount) when the collected amount in the ask currency (the gift-time snapshots on the note; a gift without one adds nothing, sats do not count) reaches the typed amount rounded to cents (`ROUND(goal_amount, 2)`, above 0); for a bitcoin ask, a legacy `goalSats` ask, or a fiat ask without a typed amount when collected sats reach a positive `goal_sats`. A stored `fundedAt` never changes. `closedAt` is ISO-8601 when the author ended collecting, else null. `paidSats` is the sats actually settled for that share so far (0 when none); `paidAmount` is the two-decimal settled amount for a fiat share, else null. A share is `paid` only when its remainder is zero; a partially paid share keeps `due` or `scheduled`, and `dueSats` is its remainder priced in sats. `startsOn` is the first repayment day as `YYYY-MM-DD` UTC (the `dueOn` of `dayIndex` 0), or null until then; it is the day after `fundedAt`, and for every credit never before 2026-11-28 (21.gifts was unreachable from 2026-11-18 through 2026-11-27). A credit filled on or before 2026-11-27 starts on 2026-11-28; one filled on 2026-11-28 starts on 2026-11-29. `dueOn` is `YYYY-MM-DD` UTC, or null until then. `givenAmount` is null for bitcoin. On a fiat ask it is a two-decimal string in the ask currency: the sum, per giver, of the oldest indexed ingest line of each of that giver's receipts on this note, the amount fixed when it was paid. When every named giver has a parseable stored amount in that currency, those amounts are used; when any named giver has none, the typed ask amount is split by sat weight across all givers instead (no missing amount is filled in). `amount` is a two-decimal string in the ask currency, or null for bitcoin. For a fiat ask, `sats` on a repayment is the paid share or null until it is paid. `status` is `paid`, `due`, or `scheduled`. `unassignedSats` is bitcoin with no 21.gifts payer and is not in the plan. `canReceive` is true when the giver has a receiving address (`receivingAddress(account, lnurlServer) !== null`: the LNURL server is configured and the giver has a verified wallet with a username); a giver without an account is false. `dueSats` is set on a line with `status: "due"`: for bitcoin it is the remaining units; for fiat it is the sum of the stored sats of open invoices and the current `FxSpotQuote` price of only the units no open invoice covers. `next.sats` is that same complete sum for the oldest unpaid due share whose giver can receive, not merely the amount of its next invoice. The spot is read at most once per request, shared by `dueSats` and `next.sats`, and only when at least one such uncovered fiat unit exists. `dueSats` is `null` on every other line. `next` is null when there is no payable due share or the credit has not filled. `waiting` is true on a `due` line whose giver cannot receive, and `waitingShares` counts those lines. A due, unpaid share whose giver cannot receive is waiting: it does not hold back `daysPaid` and is not behind. When the giver's wallet is verified, the share can be paid from that day. A share whose day is before the UTC repayment day of the giver's `sparkPubkeyVerifiedAt` is still owed and payable, but never counts against `daysPaid` or as behind, so the waiting days do not become days behind later. `daysDue` counts the term days that have begun, today included; `daysPaid` counts the leading due days that have no other unpaid share. A 1-sat or 1-cent gift is its own row.

A missing fiat amount, or a missing rate or failed spot read while any due fiat units are not covered by an open invoice → **503** `{ "error": "Ask amount is unavailable" }`. A due share fully covered by open invoices returns its stored sats without reading the spot. Settled parts also keep their stored sats.

### `POST /messages/:id/repayment`

Author pays from their own wallet. Bearer session required. With no body, a blank body, or `{}`, the share is the oldest due, unpaid share (oldest day first, then the order of the repayment list) whose giver can receive; a share whose giver cannot receive is skipped, so that giver does not block the others. The author pays the returned BOLT11. A never-partial legacy share uses `repay:<day>:<accountId>`; after a partial payment the exact remainder uses `repayp:<day>:<accountId>:<part>:<units>:<shareUnits>`. Legacy full-share settlements are stored only on `message_repayment`; part settlements are stored only on `message_repayment_part`, including the part that completes a share. `message.sats` does not rise. A repeat for the same unpaid part returns the outstanding invoice instead of minting another. An open legacy full-share bill blocks a new remainder bill after a part settles, because the legacy bill can still pay the whole share. The optional amount body is documented below under this same endpoint.

Success → **Response** `200`:

```json
{ "pr": "lnbc…", "amountSats": 21, "sparkInvoice": null }
```

`sparkInvoice` is a Spark invoice (`spark1…`) for the same amount to the
giver's verified wallet with memo `zap:<payment hash of pr>`, or `null`
when `pr` is not for exactly that amount or free in-app payments are off (see
[Free in-app payments](#free-in-app-payments)). A giver without a verified
wallet never reaches this 200; it is the **400** `cannot_receive` below. `pr` is unchanged, so a
payer without an in-app wallet still pays over Lightning.
The giver's address is the receiving address. An outstanding invoice is
returned for a repeat only while it was minted for that address. While an
open invoice minted for another address is still payable, the route answers
**409** `{ "error": "A payment for this share is still open" }` and mints
nothing, so the share cannot be paid twice; once it has expired, a new invoice
is minted for the wallet. A returned outstanding invoice carries the same Spark invoice
(issued on demand if it was minted before the feature was on).

An invoice that pays a wallet the giver has replaced since is never handed out
again. It is one whose `spark_invoice.receiver_pubkey` is not the giver's
current `account.spark_pubkey`, or, without a `spark_invoice` row, one for an
address of the LNURL server whose `message_invoice.created_at` is at or before
a `previous_wallet.replaced_at` of the giver. While that old invoice is
still payable, the share is held: the route answers the **409** below, mints
nothing, and asks nobody. It counts as payable until 10 minutes after its
BOLT11 expiry, because a Lightning payment sent just before expiry can settle
after it. So after a wallet change of the giver a share is held at most for the
remaining lifetime of the old invoice plus these 10 minutes, and is then billed
to the new wallet, provided the old invoice is known to be unpaid.

After that a pay request asks whether the old invoice was paid. It is known to
be unpaid only when the Spark coordinator reports its Spark invoice, if it has
one, `not_found` or `returned`, and the LNURL server answers
`/verify/<payment_hash>` with **200** and a JSON body that holds
`settled: false` and no `status: "ERROR"`. Any other answer counts as possibly
paid: a body without a boolean `settled`, an error body, the **404**
`{ "status": "ERROR", "reason": "Not found" }` the LNURL server sends for a
payment hash it does not know, any other coordinator status, and a failed or
missing answer. An old invoice with a `spark_invoice` row also counts as
possibly paid while free in-app payments are off: the row is still read, but
there is no coordinator to ask, and the LNURL server cannot tell a payment
through Spark. The share then stays held with the same **409** and
`repayment.replaced_wallet_bill.open` is logged. When the coordinator reports
`finalized`, the api also sets `spark_invoice.created_at` of that open row to
now, so the Spark invoice worker watches it again and credits the payment (see
[Free in-app payments](#free-in-app-payments)); after that the share counts as
paid. An old invoice stored without a payment hash cannot be asked about and
counts as unpaid once it is no longer payable.

An old invoice known to be unpaid is remembered, so no later request asks about
it: the api inserts one `message_invoice` row with
`result = 'replaced_bill_unpaid'`, the `payment_hash`, `description`, accounts,
address, and sats of the old invoice, and `pr` null. That row is no invoice and
settles nothing. The `ok` row of the old invoice and its open `spark_invoice`
row are not changed, so when the coordinator reports the old Spark invoice
`finalized` after all, the worker's recovery pass still credits it, within that
pass's own bounds (a row at most 90 days old, with a stored outgoing transfer
of the payer that names the invoice). When the row cannot be stored, the share
stays held for this request and `message.invoice.record_failed` is logged.

The questions are asked before the per-message lock is taken; under the lock
only stored rows count. The answers are inserted under that lock after the
stored rows are read again, so requests that ask at the same time store one row
per invoice. Whether an invoice pays a replaced wallet is decided again under
the lock from the giver's current wallet, right before an invoice is handed out
or minted, so a wallet replaced while the request plans holds the share as
well. One request asks about at most **60** old invoices, in
plan order and only those of shares it can bill, and spends at most **6 s** on
all questions together: one coordinator query, then the LNURL server 10 at a
time and not again after 10 without any answer, each question aborted after
3 s. A share whose old invoice was not reached stays held for this request. Every
request starts again with the first 60 in plan order that are not yet known to
be unpaid, so later ones are reached once earlier ones are known to be unpaid or
their shares are paid. When 60 or more never get a clear answer, the same 60 are
asked about on every request, later ones are not reached, and their shares stay
held.

Limits. A Spark invoice carries no expiry of its own. If a payer still pays the
old Spark invoice after the share was billed again and paid, both payments go
through and only the first one settles the share. The api never hands the old
one out again. A share also stays held, however old the invoice is, when the
old invoice was paid over Lightning to the replaced wallet (the receipt from
the relay is signed for the old wallet and stays refused), when the coordinator
reports `mismatched` or an unknown status, or when the LNURL server no longer
knows the payment hash. In the last case the data cannot tell a paid invoice
from an unpaid one: a Lightning receipt in `wallet_transfer` carries no payment
hash, and the hash a wallet reports itself (`wallet_payment`) can be missing.
`POST /debug/invoices/settle` credits the share and is right only when an
operator has established that the invoice was really paid. For an unpaid invoice
the LNURL server no longer knows there is no release yet, and the share stays
held.

Missing or invalid Bearer → **401** `{ "error": "Unauthorized" }`, including when `:id` is not a UUID.
Unknown id, a non-UUID after a valid session, a note that is not a live repayable ask, a credit that is not funded yet, or a caller who is not the author → **404** `{ "error": "Not found" }`. GET of that same unfunded credit stays **200**.
Nothing left to pay → **400** `{ "error": "Nothing is due" }`.
Note not payable yet → **400** `{ "error": "This message cannot be paid yet" }`.
Every due share belongs to a giver without a receiving address → **400** `{ "error": "A giver has no Lightning address", "code": "cannot_receive" }`. The same answer comes when the picked giver has lost the receiving address by the time the invoice is made (the pay-time check stays).
Giver without a Nostr key → **400** `{ "error": "A giver has no Lightning address" }` (no `code`).
An open invoice for this share minted for another address, or an old invoice for a replaced wallet of the giver that is still payable or may be paid → **409** `{ "error": "A payment for this share is still open" }`. A repayment invoice whose payment hash is claimed but whose exact settlement row is missing reserves its share regardless of invoice expiry: it is not counted as paid, and the no-body, due, and amount forms all return this same 409 before minting. Once receipt retry writes the exact row, the share counts as paid.
Recipient wallet cannot take the payment → **400** `{ "error": "The recipient's wallet cannot receive this Bitcoin payment", "code": "cannot_receive" }`.
Other payment start failure → **400** `{ "error": "Could not start the Bitcoin payment" }`.
Author missing forum pay → **409** `{ "error": "missing_requirements", "missing": ["rules"] }`.
Device `Time-Zone` in Sunday → **403** `{ "error": "SUNDAY_REST" }`. A missing, blank, or invalid zone does not refuse.
Over-limit → **429** `{ "error": "Too many payments" }`.
Not-yet-invoiced fiat share units cannot be priced, including when the spot cannot be read → **503** `{ "error": "Ask amount is unavailable" }`. Any such due units are priced first, so a fiat loan without that currency's spot rate answers this 503 before the `cannot_receive` 400. An open invoice needs no new spot and keeps its stored sats.
Signing keys missing or the invoice attempt cannot be stored → **503** `{ "error": "Messages are unavailable" }`.

### `POST /messages/:id/repayment/due`

Every payable repayment bill of one loan at once, so the author's in-app wallet can pay them without a request per share. Bearer session required. No body. The guards are those of `POST /messages/:id/repayment`: session, `forum.pay`, a live funded repayable ask written by the caller, Sunday rest, and the repayment invoice limiter.

Success → **Response** `200`:

```json
{
  "bills": [
    {
      "dayIndex": 3,
      "recipientAccountId": "<uuid>",
      "name": "Bruno",
      "username": "bruno",
      "amountSats": 500,
      "amount": null,
      "pr": "lnbc…",
      "sparkInvoice": "spark1…"
    }
  ],
  "waiting": [
    {
      "dayIndex": 3,
      "recipientAccountId": "<uuid>",
      "name": "Diego",
      "username": "diego",
      "amountSats": 200,
      "amount": null
    }
  ]
}
```

`bills` has one entry for every due (day index below `daysDue`), unpaid share whose giver can receive, oldest day first, then the order of the repayment list. A partially settled share exposes and bills only its unpaid remainder. Each bill uses the legacy or part description as appropriate. An open, still-payable part bill is returned again, never a second one; an open legacy full-share bill after a partial settlement is a 409 conflict until it expires. A claim-only legacy or part invoice remains a 409 conflict after expiry until its exact settlement row is repaired. `waiting` lists due shares whose giver cannot receive. Its `amountSats` and fiat `amount` always describe the whole unpaid share remainder (`share.units - share.paidUnits`), even when a smaller open bill already reserves part of it. Bill amounts describe the returned or newly minted bill only. Nothing due → **200** with both lists empty.

A share whose old invoice pays a replaced wallet of the giver and is still payable or may be paid (see `POST /messages/:id/repayment`) is left out of both lists, so the other shares and later days stay payable. When that leaves no bill at all, the answer is **409** `{ "error": "A payment for this share is still open" }`. The bounds on asking about old invoices are the ones given there.

At most **60** bills per call. The remaining payable shares come on the next call. The repayment invoice limiter is asked once per call, by the first bill that has to be minted; a call that only returns open bills does not ask it.

Close, gift-receipt settlement, note-gift mint and durable invoice storage, repayment reservation, and repayment settlement are serialized by one lock per message. An invoice-less member gift-receipt first takes its payer account lock and re-resolves the signed pubkey before taking that message lock. When an operation also needs account locks, the global order is sorted account advisory locks, sorted message advisory locks, then row locks, all in one transaction. Close takes the message lock before choosing its server timestamp, freezing `goal_funded_at`, or reading the collected response snapshot. Under the same lock reservation rereads every settled and still-payable part, reuses an exact description first, validates all reserved units against the share, and refuses a stale part index or size with 409. Manual and receipt repayment settlement re-read the matching invoice under that lock and derive recipient, description, amount, and legacy/part identity only from that locked row; the already-locked settlement write does not acquire the lock again. A BTC part is reusable only when its stored invoice sats equal its encoded units; an underpriced or overpriced open part is the same 409 conflict. A repayment invoice with a claimed payment hash reserves its exact legacy share or canonical part until the matching settlement row is present. A repayment payment-hash claim and its matching repayment row become visible together; an immutable part-key conflict leaves no new claim. A same-receipt retry repairs a missing row only against the exact invoice identity; for parts, an equal-sized sibling with another `partIndex` is not accepted. The zap receipt, or the Spark invoice worker for a paid `sparkInvoice`, stores a legacy full share on `message_repayment` or an exact part on `message_repayment_part`, never both.

Missing or invalid Bearer → **401** `{ "error": "Unauthorized" }`, including when `:id` is not a UUID.
Unknown id, a non-UUID after a valid session, a note that is not a live repayable ask, a credit that is not funded yet, or a caller who is not the author → **404** `{ "error": "Not found" }`.
Author missing forum pay → **409** `{ "error": "missing_requirements", "missing": ["rules"] }`.
Device `Time-Zone` in Sunday → **403** `{ "error": "SUNDAY_REST" }`. A missing, blank, or invalid zone does not refuse.
Over-limit → **429** `{ "error": "Too many payments" }` (`Retry-After: 10`).
Debt or a fiat share cannot be priced, including when the current spot cannot be read → **503** `{ "error": "Ask amount is unavailable" }`.
Any other error of `POST /messages/:id/repayment` while making a bill (`This message cannot be paid yet`, a giver without a Nostr key, `A payment for this share is still open`, `Could not start the Bitcoin payment`, `Messages are unavailable`) answers the whole call with that status and body. Bills minted before it stay stored and are returned again on the next call.

### `POST /messages/:id/repayment/close`

End collecting on a live, top-level repayable ask. Bearer session required. No body. The caller must be the author. Sunday rest does not refuse close.

Under the per-message lock, the first close chooses the server clock and sets `message.goal_closed_at`; when the ask had not filled, it also sets `message.goal_funded_at` to that same instant. PostgreSQL evaluates `clock_timestamp()` once and keeps that exact `timestamptz` in the database for both columns and the inclusive receipt comparison; the boundary is never truncated through a JavaScript `Date`. The response queries named and unassigned receipts against the stored `message.goal_closed_at` directly, rather than binding the returned timestamp again. Gift-receipt settlement takes the same lock, so the frozen debt and the response's collected snapshot have one atomic boundary. For such an early fiat close, `message.goal_debt_frozen` is true and each giver's exact stored gift-time loan-currency cents are frozen in `message_credit_payer_snapshot`; a gift without that snapshot contributes zero cents to its giver and never receives another giver's cents. Their sum, not the original goal, is the debt and `collectedAmount`. The same exact-cents preview supplies `maxAmount` while the loan is still collecting. The debt and daily plan then follow the ordinary funded-loan rules. A BTC close never sets `goal_debt_frozen`. A loan that already filled keeps its `goal_funded_at`, leaves `goal_debt_frozen` false, and keeps its existing payment-snapshot computation. Closing again is idempotent. A loan closed with 0 collected owes nothing. For staff deletion, a frozen fiat loan is open only while a positive frozen scheduled unit remains unsettled; unassigned sats and an empty frozen schedule do not keep it open.

Success → **Response** `200`:

```json
{
  "fundedAt": "2026-11-11T12:00:00.000Z",
  "closedAt": "2026-11-11T12:00:00.000Z",
  "collectedSats": 12345,
  "collectedAmount": "12.00"
}
```

`collectedAmount` is the loan-currency two-decimal string for a fiat loan, else null. `collectedSats` is the collected sat total.

After taking the message lock, debt availability is checked before the close
write when the existing funded debt is sufficient to decide it. An early fiat
close may first need to commit its missing-snapshot zero-cent rows. If debt is
still unavailable after that second check, the response is **503**
`{ "error": "Ask amount is unavailable" }` and the loan is already closed.

Missing or invalid Bearer → **401** `{ "error": "Unauthorized" }`, including when `:id` is not a UUID. Unknown id, a non-UUID after a valid session, a note that is not a live repayable top-level ask with a term, or a caller who is not the author → **404** `{ "error": "Not found" }`. Author missing `forum.pay` → **409** `{ "error": "missing_requirements", "missing": ["rules"] }`.

After close, every route that mints a gift or zap invoice for that note answers **409** `{ "error": "This credit no longer collects", "code": "credit_closed" }` and mints nothing. The gift invoice issue (`POST /fond/payouts/:id/invoice`) makes that decision from the live row loaded under the message lock before recipient and payout gates. The shared Fond invoice path therefore marks its payout terminally `failed` with this refusal even when a missing passkey, funding grant, media/account association, or platform account would otherwise refuse invoice issue. A loan that filled on its own keeps accepting gifts.

### `POST /messages/:id/repayment` — optional amount body

Author pays any freely chosen amount, ahead of schedule and on a loan that never reached 100 %. Bearer session required. Body:

```json
{ "amount": "1000" }
```

The guards are the same as the no-body form (session, `forum.pay`, Sunday rest, invoice limiter, pricing), except that a loan still collecting is allowed: the request first closes it exactly as `POST /messages/:id/repayment/close`, then prepays.

BTC loans take a whole positive sat string. Fiat loans take a decimal string in the loan currency with at most two decimals, comma or dot; cents are stored per [docs/fiat-amounts.md](docs/fiat-amounts.md), and each part is priced in sats at the rate `POST /messages/:id/repayment` uses now. Amount 0, negative, malformed, more than two decimals on a fiat loan, or a non-integer on a BTC loan → **400** `{ "error": "Invalid amount", "code": "invalid_amount" }`.

The amount is applied to unpaid remainder shares in plan order: day ascending, then the order of the repayment list within a day. Shares whose giver cannot receive are skipped and listed in `waiting`; they never consume amount. When a wallet refuses, its unused allocation is immediately reallocated to later receivers in the same request. Every bill already created or reused earlier in that request remains a fixed reservation, consumes the requested amount, and is returned even when a later share of the same giver refuses. The replacement allocation has only the unused slots of the 60-bill limit; if the requested remainder does not fit, no replacement is minted and the bills completed before the refusal are returned. The last share reached may be paid partially. An open part bill is returned through the common bill path, including its Spark invoice and current-address conflict check. Fiat open parts are validated by their reserved cents even when their fixed sats differ from today's rate; exact sat matching applies only to BTC. An oversized open part, a conflicting legacy full-share bill, an expired claim-only bill, an old invoice of a reached share that pays a replaced wallet of the giver and is still payable or may be paid, or a plan made stale by another reservation before it acquired the message lock is **409** `{ "error": "A payment for this share is still open" }` and mints nothing. When only the reallocation after a wallet refusal reaches an old invoice that holds its share, the answer is the same **409** and no bill of that reallocation is minted; bills made earlier in the request, before the refusal, stay stored and are returned again by a later request.

`max` walks the plan in allocation order, skipping givers who cannot receive, and stops before the first receivable share whose legacy, oversized, or claim-only reservation, or whose still payable old invoice for a replaced wallet of the giver, would return 409. An old invoice for a replaced wallet that is no longer payable does not stop it: whether that one was paid is only asked by a pay request, so an amount within `max` that reaches such a share can still answer the 409. `GET /me/loans` uses the same rule and asks nobody. It is the accepted prefix before that conflict (0 when the first share blocks); later payable shares do not increase it. An amount above that blocked prefix is **409** `{ "error": "A payment for this share is still open" }` with nothing minted. When no blocking share stopped the prefix, an amount above everything receivable is **400** `{ "error": "Amount is above what is left", "code": "amount_too_high", "maxSats": <int|null>, "maxAmount": <string|null> }`; `maxSats` is the sum of each bill's separately rounded sat price. With no receivable remainder at all the response is **400** `{ "error": "Nothing is due" }`. More than 60 parts are needed → **400** `{ "error": "Too many shares for one payment", "code": "too_many_shares", "maxSats": <int|null>, "maxAmount": <string|null> }`, where the max is the largest amount that fits in 60 bills and `maxSats` sums exactly those bills.

Success → **Response** `200`:

```json
{
  "amountSats": 1000,
  "amount": null,
  "bills": [
    {
      "dayIndex": 3,
      "recipientAccountId": "<uuid>",
      "name": "Bruno",
      "username": "bruno",
      "amountSats": 500,
      "amount": null,
      "pr": "lnbc…",
      "sparkInvoice": "spark1…"
    }
  ],
  "waiting": [
    {
      "dayIndex": 3,
      "recipientAccountId": "<uuid>",
      "name": "Diego",
      "username": "diego",
      "amountSats": 200,
      "amount": null
    }
  ]
}
```

`amountSats` is the sum of the bills and never exceeds the requested sats. For a fiat loan, the bills' cents never exceed the requested cents; `amount` echoes the exact request string, including comma versus dot and trailing zeros. Leading or trailing whitespace is invalid rather than trimmed. For a BTC loan `amount` is null. Bills and waiting rows have exactly the shape of `/repayment/due`. Settlement records the exact part; a share becomes `paid` only when its remainder reaches zero.

Missing or invalid Bearer → **401** `{ "error": "Unauthorized" }`, including when `:id` is not a UUID. Unknown id, a note that is not a live repayable top-level ask with a term, or a caller who is not the author → **404** `{ "error": "Not found" }`. Author missing `forum.pay` → **409** `{ "error": "missing_requirements", "missing": ["rules"] }`. An open bill larger than the remaining requested amount → **409** `{ "error": "A payment for this share is still open" }` before any bill is minted. Device `Time-Zone` in Sunday → **403** `{ "error": "SUNDAY_REST" }`. Over-limit → **429** `{ "error": "Too many payments" }` with `Retry-After: 10`. A debt or fiat share that cannot be priced → **503** `{ "error": "Ask amount is unavailable" }`. Every other bill error of `/repayment/due` applies unchanged.

### `GET /messages/:id/photo`

Fetch the optional photo bytes for one forum message. Live rows need **no
bearer** — Damus loads this URL from kind:1 `imeta`. Missing message,
message-without-photo, and a non-UUID `id` are the same **404** (Postgres
would otherwise throw on `uuid` and become 503). A live reply without an
account whose author pubkey is not a recorded zapper (or that has no author
pubkey) is the same **404** on every photo and video route, matching
`GET /messages/:id`. Soft-hidden rows are **404** without a at least moderator
Bearer. A Bearer at least moderator serves hidden-row bytes with
`Cache-Control: private, no-store` and `Vary: Authorization` instead of the
live public cache header.

No photo for `id` → **Response** `404`:

```json
{ "error": "Photo not found" }
```

Store failure → **Response** `503`:

```json
{ "error": "Messages are unavailable" }
```

Success → **Response** `200`: raw image body, `Content-Type` one of
`image/jpeg` / `image/png` / `image/webp` (from stored magic-derived type),
`Cache-Control: public, max-age=86400` on a live public GET, or
`Cache-Control: private, no-store` plus `Vary: Authorization` on a staff
hidden GET. Not JSON.

Photo, video, and replies register **before** the public single-note
`GET /messages/:id` so `/photo`, `/video.mp4` (and `.webm` / `.mov`), and
`/replies` are not captured as an `:id`.

### `GET /messages/:id/photo/1.jpg`

Public extra still (no bearer). Same handler for `.jpeg` / `.png` /
`.webp` and indices **1–9**
(`GET /messages/:id/photo/{1-9}.{jpg|jpeg|png|webp}`). There is **no**
`/photo/0.jpg` (photo 0 remains `/photo.jpg`). Soft-hidden rows 404 even
when extra bytes remain, unless a at least moderator Bearer is present
(then the same staff `Cache-Control: private, no-store` as photo 0).
Same live headers as photo 0 (`Content-Type`
jpeg/png/webp, `Cache-Control: public, max-age=86400`,
`Access-Control-Allow-Origin: *`,
`Content-Disposition: inline; filename="photo.jpg|png|webp"`). Missing
message, missing extra, non-UUID id, index 0, a file that does not
match `^([1-9])\.(jpg|jpeg|png|webp)$`, or a live reply without an account
whose author pubkey is not a recorded zapper → **Response** `404`:

```json
{ "error": "Photo not found" }
```

Store throw → **Response** `503`:

```json
{ "error": "Messages are unavailable" }
```

Success → **Response** `200`: raw image body.

### `GET /messages/:id/video.mp4`

Fetch optional video bytes for one forum message (same handler for
`.webm` and `.mov`). **No bearer** — Damus loads this URL from kind:1
`imeta`. Missing message, message-without-video, extension that does not
match the stored MIME, and a non-UUID `id` are the same **404**. Supports
`Range` / HTTP **206** and **416** (`Content-Range: bytes */SIZE`).

No video for `id` → **Response** `404`:

```json
{ "error": "Video not found" }
```

Store failure → **Response** `503`:

```json
{ "error": "Messages are unavailable" }
```

Success → **Response** `200` or `206`: raw video body,
`Content-Type` one of `video/mp4` / `video/webm` / `video/quicktime`,
`Accept-Ranges: bytes`, `Access-Control-Allow-Origin: *`,
`Cache-Control: public, max-age=86400` on a live public GET, or
`Cache-Control: private, no-store` plus `Vary: Authorization` on a staff
hidden GET. Not JSON.

### `GET /messages/:id/replies`

Public (Bearer optional). Lists **direct live attributed replies**
(`account_id IS NOT NULL OR (author_pubkey IS NOT NULL AND EXISTS
(SELECT 1 FROM nostr_zapper WHERE pubkey = lower(author_pubkey)))`) for parent
`:id` oldest-first (`createdAt` then `id` ascending), capped at **200**. Rows
with no account and no recorded-zapper pubkey are omitted. Each item is the
public message JSON (`photoCount` 0–10 always present;
`photoTakenAts` the same length, null when unknown, `[]` when there are no
stills; `photoTakenAt` only when `photoCount` is 1; `hasPhoto` still means
photo 0 exists) with
`payable` when a member row has a non-empty `eventId` and the author has a
receiving address (see [Receiving address](#receiving-address)),
`authorCanReceive` when the author has a receiving address, signed or not, and no `replyCount`. Items include `accountId` whenever
the stored author id is non-null, with or without a session. External replies
set `via: "nostr"`, keep `payable: false` and `authorCanReceive: false`, and omit `accountId`, `role`, and the
pubkey. Replies never include `goalSats`, `goalRepayable`, or `goalTermDays`.
They also never include `goalClosedAt` or `goalFundedAt`.
Photo and video bytes are never included. `:id` is a UUID
(`MESSAGE_ID_RE`). The response also carries `hearts`: one entry per claimed
paid heart on the parent, ordered newest first (`createdAt` desc, then invoice
id desc), capped at 200. Each entry is
`{ accountId, name, username?, role?, sats, amountUsd, amountChf, amountEur, amountPhp, createdAt }`,
where `sats` is the exact `amount_sats` of that heart invoice and the four
`amount*` fields are its frozen `fiat_usd` / `fiat_chf` / `fiat_eur` / `fiat_php`
strings, never recalculated; each is JSON `null` when its column is null or
the invoice is not `fiat_pinned` (since the spot check, a heart is pinned only
with amounts the server checked, or priced itself on a collecting fiat credit,
so a refused amount is never public; a heart
minted before that check keeps the shown amount it was pinned with then).
`createdAt` is its ISO creation time. `name` is the current display name;
`username` is present only when set;
`role` is present only while the account exists. A deleted account keeps the
entry with `name: ""` and no `username` or `role`. The same heart condition as
`heartStats` applies (`heart = true`, `result = 'ok'`, a non-null payment hash
claimed in `nostr_zap_payment` via `lower(payment_hash)`), so
`hearts.length === heartCount` up to the 200-heart cap (`heartCount` itself is
uncapped). A heart-query failure is the route's **503**.

Unsigned/non-staff: hidden children are omitted. A Bearer at least moderator
is **200** `{ "messages", "hearts" }` from `listReplies(id, limit, true)` including
hidden attributed children with hide stamps, `payable: false`, and `authorCanReceive: false`, whether
the parent is live or hidden (live children stay live serialize).

`:id` is not a UUID, the parent is missing, or (unsigned/non-staff) the
parent is soft-hidden
→ **Response** `404`:

```json
{ "error": "Not found" }
```

Store failure → **Response** `503`:

```json
{ "error": "Messages are unavailable" }
```

Success → **Response** `200`:

```json
{
  "messages": [
    {
      "id": "<uuid>",
      "name": "Ada",
      "text": "A reply",
      "createdAt": "2026-08-28T12:01:00.000Z",
      "sats": 0,
      "payable": false,
      "authorCanReceive": true,
      "hasPhoto": false,
      "photoCount": 0,
      "photoTakenAts": [],
      "hasVideo": false,
      "videoContentType": null,
      "role": "basis"
    }
  ],
  "hearts": [
    {
      "accountId": "<uuid>",
      "name": "Ada",
      "username": "ada",
      "role": "basis",
      "sats": 21,
      "amountUsd": "0.02",
      "amountChf": "0.02",
      "amountEur": "0.02",
      "amountPhp": "1.25",
      "createdAt": "2026-11-09T15:22:00.000Z"
    }
  ]
}
```

An empty reply thread is **200** with `"messages": []` and `"hearts": []`. Soft-hidden and
unattributed null-account children (`accountId` and `authorPubkey` both null)
are omitted from the list, as is a null-account child whose `authorPubkey` is
set but is not a recorded zapper (retroactively included once that pubkey zaps).

### `GET /messages/stats`

Public count of living forum notes and replies as one number. No auth.
`postCount` is every `message` row with `deleted_at` null, including replies
and profile notes. `postsOverTime` is that count for each UTC day from the
earliest living row through today, or through a later row when one exists.
Days with no row are filled with `postCount` 0. The series sums to
`postCount`. An empty forum is **200** `{ "postCount": 0, "postsOverTime": [] }`.

**Response** `200`:

```json
{
  "postCount": 2,
  "postsOverTime": [
    { "day": "2026-08-01", "postCount": 2 },
    { "day": "2026-08-02", "postCount": 0 }
  ]
}
```

**Response** `503`: `{ "error": "Post stats are unavailable" }` when the count
query throws.

### `GET /wallets/stats`

Public wallet totals across all 21.gifts member wallets. No auth. The source is
`wallet_balance_snapshot`, filled directly by the Spark viewer worker as well
as by the supplementary `POST /me/wallet/report`. Viewer rows name
`wallet_pubkey`; current app reports use that same verified key, while legacy
app rows leave it null. A wallet identity is `(account_id, wallet_pubkey)`.
Null-key rows are an account's migration fallback when it has no visible keyed
row; when visible keyed rows exist for that account, those identities win and
the legacy rows are not counted as an additional wallet. The
response never includes account ids, per-account balances, or any other
per-account value.

Each wallet identity's balance at the end of UTC day D is the `balance_sats` of its
snapshot with the greatest `(received_at, id)` among rows with
`received_at < D + 1 day 00:00 UTC`. An identity with no such row is not part
of day D. A balance carries forward over
days without a new snapshot. `totalSats` of day D sums every carried-forward
wallet balance; `fundedWalletCount` counts those balances greater than 0.
`walletCount` counts every wallet present at the end of that day, including a
wallet whose balance is 0.

Account-scoped current-balance reads take the account's current verified
`wallet_pubkey`, prefer that key even when a previous wallet has a newer
snapshot, and fall back to the newest legacy null-key row only when the current
key has no row. With no verified wallet they read only null-key rows.

`balanceOverTime` has no gaps: every UTC day from the earliest visible
`received_at` through the current UTC day. A snapshot whose UTC day is after the
current UTC day is not visible and is ignored by both the series and the current
values. `totalBtc` uses the same eight-decimal sats-to-BTC formatter as
`GET /gifts/stats`. `asOf` is the newest visible `received_at` as an ISO string,
or `null` when no row is visible. No visible row is **200** with zeros,
`asOf: null`, and `balanceOverTime: []`. The current `walletCount`,
`fundedWalletCount`, `totalSats`, and `totalBtc` are the last series day's
values and therefore always equal it.

**Response** `200`:

```json
{
  "walletCount": 61,
  "fundedWalletCount": 39,
  "totalSats": 95457,
  "totalBtc": "0.00095457",
  "asOf": "2026-11-10T06:21:04.985Z",
  "balanceOverTime": [
    {
      "day": "2026-11-09",
      "totalSats": 50496,
      "totalBtc": "0.00050496",
      "walletCount": 38,
      "fundedWalletCount": 18
    },
    {
      "day": "2026-11-10",
      "totalSats": 95457,
      "totalBtc": "0.00095457",
      "walletCount": 61,
      "fundedWalletCount": 39
    }
  ]
}
```

**Response** `503`: `{ "error": "Wallet stats are unavailable" }` when the
balance query throws or a current or daily sat total is not a safe integer. A
total above `Number.MAX_SAFE_INTEGER` throws instead of returning a rounded
JSON number. The failure logs `wallets.stats.failed`.

### `GET /wallets/usage`

Public, read-only aggregate of how the in-app wallet has been used since its
production release `2026-11-09T11:17:00.000Z`. No auth. The numbers are computed
on each request from completed wallet payments, paid forum gifts and hearts, and
point-of-sale charges. The body contains only aggregates: no account id,
username, name, payment id, payment hash, invoice, Lightning address, or node
key. `GET /wallets/stats` is unchanged.

The store reads `wallet_payment`, `account`, `spark_invoice`, `fond_payout`,
`message_invoice`, `message`, `nostr_zap_payment`, `nostr_zap_receipt`, and
`pos_charge`; it does not write.

A completed `out` row and a completed `in` row on two different accounts form
one payment when they share the same `payment_id`, the same
`lower(payment_hash)` with both hashes non-null, or the same `invoice` with both
invoices non-null and non-empty. Each of the two rows must have exactly one such
partner among completed rows paid at most one day before the read window start;
an ambiguous match never merges. A row whose matching side is older than that
candidate window counts on its own, and a payment is counted only when its
earliest `paid_at` is in the window. `GET /wallets/usage` passes an exclusive
upper bound, the start of the UTC day after its `now()`, and the store excludes
`paid_at >=` that bound before pair matching. A row after the current UTC day
therefore cannot pair with an in-window row, make it ambiguous, or contribute
its amount, fee, category, or account to the group. A pair's group key is
`'pair:' || <out row account_id> || ':' || <out row payment_id>`. Every
other completed row keeps `'row:' || account_id::text || ':' || payment_id`.
The pair key is deterministic and injective because the outgoing `(account_id,
payment_id)` is the `wallet_payment` primary key, and it is disjoint from the
`row:` namespace. A counted payment enters the totals only when its earliest
`paid_at` is on or after the release. The
amount is the greatest `amount_sats` and the fee is the sum of `fee_sats`. The
payer is the outgoing account, otherwise the incoming row's
`counterparty_account_id`, otherwise outside. The payee is the incoming
account, otherwise the outgoing row's counterparty, otherwise outside. An
account with `is_platform` is `platform`; role `fond` is `fund`; every other
account, including a shop, is `members`.

Purpose, first match: a paid `fond_payout` whose `bolt11` or `spark_invoice`
equals any row invoice is `fund_payout` (including a payout to a shop); a fund
payee whose payer is not outside is `fund_deposit`; a paid forum gift is
`forum_gift`; `shop` is `shop_purchase`; `member` is `transfer`; category
`gift` or `platform` that is not a paid forum gift is `transfer` when both
parties are `members` and `other` otherwise; `outside_lightning` or `onchain`
is `deposit` when the payer is outside and `withdrawal` otherwise; anything
else is `other`.

A paid forum gift means one of the payment's candidate hashes, or its invoice,
matches a `message_invoice` with `result = 'ok'`, no `conversation_id`, a
description that does not start with `repay:` or `repayp:`, a claimed
`nostr_zap_payment` hash, and a note whose `message.deleted_at` is null; or a
zap receipt gift or paid heart on such a note. The candidate hashes are
`lower(wallet_payment.payment_hash)` and every `lower(spark_invoice.payment_hash)`
whose `spark_invoice.invoice` equals the row's `invoice` or `destination`. A
Spark-invoice gift therefore counts even when the reported payment hash is null
or unrelated; a conversation or repayment invoice that owns a candidate hash
still excludes the zap-receipt branch. A `gift` or `platform` category alone
does not make a forum gift, and the counterparty does not decide it: a payment
that matches a claimed forum gift or heart invoice on a note not hidden by
staff is a forum gift, whoever the counterparty is, except for the compose fee
below. Conversation invoices and credit repayments are not forum gifts. A
non-heart invoice on the official platform account's profile note is the 1-sat
compose fee, a platform payment, not a forum gift; the same exclusion applies
when its hash is claimed as a zap receipt. The profile note is exactly the note
where the platform account's `account.profile_message_id` equals the note id.
A gift on an ordinary platform-authored note is a forum gift. A heart on the
profile note keeps the heart rule.

`days` has every UTC day from the release day through today, and every purpose
key. `flows` keeps only directions that occurred and is sorted by day, from,
to, and purpose. `totals` also reports `activeWalletCount`,
`sendingWalletCount`, and `receivingWalletCount`: distinct member-or-Fond
wallets that paid or were paid, that paid, and that were paid. A sender in
`topFiveSenderShare` is such a sending wallet, ranked by the sats it sent in
counted payments, and the share divides the top five by `volumeSats`, with four
decimal places and 0 when the volume is 0. `forum` starts 28 days before
release (`gifts` are hearts that are false). The forum series and
`totals.heartCount` include only paid forum gifts and hearts on living notes:
no conversation invoices, no credit repayments, no hidden notes, and no unpaid
invoices. A non-heart invoice on the platform account's profile note is the
compose fee and is excluded; a heart on that note remains in the series. A
non-heart invoice on an ordinary platform-authored note remains in the series.
`shopCharges` starts 14 days before release. A heart increments the
release total only when its own timestamp is on or after the release instant.
Shop charges count only when `pos_charge.account_id` is the current
`shop_account_id` of a live top-level note whose text has the `#21GiftsShop`
token, the same rule as `GET /shops/activity`; a charge by any other account is
not a shop charge.
`totals.paidShopChargeCount` is the sum of the published daily
`shopCharges[].paid` cells over the whole shop window, from
`2026-10-26 11:17 UTC`, and is derivable from those daily cells. A payment
whose `paid_at` is before the release instant is ignored. The store never reads a
row at or after the start of the UTC day after `now()`, and the builder still
ignores a payment whose UTC day is after the current UTC day. 200 sends
`Cache-Control: public, max-age=60`.

**Response** `503`: `{ "error": "Wallet usage is unavailable" }` when a read
fails or a sat total is not a safe integer. The failure logs
`wallets.usage.failed` and does not send the cache header.

### `GET /links/:code`

Public. No Bearer. `:code` is lowercased and not trimmed. Anything other than
exactly eight hex digits is **400** `{ "error": "invalid_code" }` and does not
query the stores. Zero matches is **404** `{ "error": "not_found" }`. Two or
more matches (two messages, two accounts, or one of each) is **409**
`{ "error": "ambiguous" }` and the body does not list ids. Exactly one message
is **200** `{ "kind": "message", "id" }` with the id lowercased. Exactly one
account is **200** `{ "kind": "member", "id" }` with the id lowercased.
Soft-hidden messages count. The prefix match is case-insensitive and stops at
two ids per store.

### `GET /messages/:id/external-profile`

Public profile for an external author. No Bearer. Registered **before**
`GET /messages/:id`. **200**
`{ "name", "npub", "postCount", "replyCount", "shopCount", "creditCount" }`
and, when present, `nip05` and `lud16`. `name` is the stored snapshot
(truncated pubkey when blank). A live kind 0 name replaces it only when
`externalDisplayName` accepts it. `npub` is the NIP-19 bech32 encoding of
the stored 64-hex author pubkey. `postCount` and `replyCount` are always
present, including 0: uncapped live top-level notes, and uncapped live
public replies (`replyCount` is 0 when the pubkey is not a recorded
zapper). `shopCount` is always present, including 0: the uncapped count of
live top-level unassigned `#21GiftsShop` notes for that pubkey. A note assigned
to a member is not counted as an external shop. `creditCount` is always present,
including 0: the uncapped count of live top-level notes with
`goalRepayable` exactly true for that pubkey. `nip05` requires `fetchImpl` and
a guarded HTTPS `/.well-known/nostr.json` whose `names` entry matches the
pubkey. `lud16` must be `user@host` and is not fetched. No hex pubkey,
picture, callback, or invoice. **404** `{ "error": "Not found" }` for a
bad id, a missing or deleted row (staff included), a withheld reply, a
member author, or a pubkey that is not 64 hex. **503**
`{ "error": "Messages are unavailable" }` when the store or account list
throws (`messages.external_profile.failed`). Relay, DNS, and well-known
failures omit the failed field and stay 200.

### `GET /messages/:id/external-posts`

Public list of live top-level notes for an external author. No Bearer.
Registered **before** `GET /messages/:id`. Same 404 gate as
`GET /messages/:id/external-profile`. **200** `{ "messages" }` capped at
200, newest first (`createdAt` desc, `id` desc). Each item includes
`replyCount` of live attributed children, `payable` and `authorCanReceive` false, `via: "nostr"`,
and omits `role`. **503** `{ "error": "Messages are unavailable" }`
(`messages.external_posts.failed`). A serialize failure skips that row
and still returns 200.

### `GET /messages/:id/external-shops`

Public list of live, unassigned top-level `#21GiftsShop` notes for an external
author. No Bearer. Registered **before** `GET /messages/:id`. Same 404 gate as
`GET /messages/:id/external-profile`. **200** `{ "messages" }` capped at 200,
newest first (`createdAt` desc, `id` desc). Each item includes `replyCount` of
live attributed children, `payable` and `authorCanReceive` false, `via: "nostr"`, and omits `role`.
**503** `{ "error": "Messages are unavailable" }`
(`messages.external_shops.failed`). A serialize failure skips that row and
still returns 200.

### `GET /messages/:id/external-credits`

Public list of live top-level credit notes for an external author. No Bearer.
Registered **before** `GET /messages/:id`. Same 404 gate as
`GET /messages/:id/external-profile`. **200** `{ "messages" }` capped at 200,
newest first (`createdAt` desc, `id` desc). Each item includes `replyCount` of
live attributed children, `payable` and `authorCanReceive` false, `via: "nostr"`, and omits `role`.
**503** `{ "error": "Messages are unavailable" }`
(`messages.external_credits.failed`). A serialize failure skips that row and
still returns 200.

### `GET /messages/:id/external-replies`

Public list of live public replies for an external author. No Bearer.
Registered **before** `GET /messages/:id`. Same 404 gate as
`GET /messages/:id/external-profile`. **200** `{ "messages" }` capped at
200, newest first (`createdAt` desc, `id` desc). Each item includes
`parentId`, omits `replyCount`, `payable` and `authorCanReceive` false, `via: "nostr"`, and omits
`role`. A non-zapper author's list is empty. **503**
`{ "error": "Messages are unavailable" }` (`messages.external_replies.failed`).
A serialize failure skips that row and still returns 200.

### `GET /messages/:id`

Public single-note fetch. Live rows need **no Bearer.** `:id` is a UUID.
Registered **after** photo, video, `GET /messages/:id/replies`,
`GET /messages/:id/external-profile`,
`GET /messages/:id/external-posts`, `GET /messages/:id/external-shops`,
`GET /messages/:id/external-credits`, `GET /messages/:id/external-replies`,
`DELETE /messages/:id`, `PATCH /messages/:id/place`, `PATCH /messages/:id/shop-account`, `PATCH /messages/:id/text`, `PATCH /messages/:id/photos`, `GET /messages/:id/edits`, `GET /messages/stats`, `GET /messages/hidden`, and
`GET /messages/places` so
those paths are not captured as `:id`. A live GET returns
the public message JSON (`sats`, optional `goalSats` on a top-level note
when the stored ask is a positive integer, optional `goalRepayable: true`
when the stored column is true (omitted when null; never false), optional
`goalFundedAt` as an ISO-8601 string when `goal_funded_at` is set (omitted
otherwise), optional
`goalClosedAt` as an ISO-8601 string when `goal_closed_at` is set (omitted
otherwise), optional `goalTermDays` when the stored column is not null
(omitted when null), and when
`goalCurrency` is stored also `goalCurrency`, `goalAmount`, and the four
`goalAmount*` snapshots — a snapshot may be null, a legacy row omits those
keys — optional `place` (`{ lat, lng, label, address }` when a pin is stored;
`address` is the structured postal address or JSON `null`; omitted when unset),
optional `shopAccount` (`{ id, username, name }`) when a shop account is
stored (omitted when unset or when that account has no username, even when
`accountId` is omitted; a note whose till account has no username can still
be a listed shop), and always
`shopNpub` (the listed-shop npub or JSON null),
`payable`, `authorCanReceive`, `hasPhoto`, `photoCount`
(0–10; always present; `hasPhoto` still means photo 0 exists), `photoTakenAts`
(always; length equals `photoCount`; null when unknown; `[]` when there are no
stills) and `photoTakenAt` only when `photoCount` is 1, `hasVideo`,
`videoContentType`; live `role` for 21gifts authors). Live JSON includes
`accountId` whenever the stored author id is non-null, with or without a
session, and omits it for an external author. Live JSON also omits
`deletedAt` and `deletedBy`. Unsigned and non-staff GET of a
soft-hidden row is still **404** `{ "error": "Not found" }` with no hide
stamps in the body. A Bearer at least moderator (`roleAtLeast(...,
'moderator')`, no `forum.read`) of a hidden row is **200** public JSON plus
`deletedAt` ISO, `deletedBy.{id,name,role}`, `payable: false`,
`authorCanReceive: false`, and `accountId` for 21gifts authors. A live reply with `accountId` null
returns **200** only when `authorPubkey` is set and that pubkey is a recorded
zapper (checked via `isZapperPubkey` on every read, including during a
`sinceSats` poll loop); that **200** includes `via: "nostr"`, omits `role`,
and sets `payable` and `authorCanReceive` false. Otherwise (no `authorPubkey`, or an `authorPubkey`
that is not yet a recorded zapper) it is **404** `{ "error": "Not found" }`
(same body as missing/hidden). A top-level note (parent id null), on both the
live public body and the at least moderator hidden body, includes `replyCount`
of live direct children with an account or a recorded zapper pubkey; 0 is
included, not omitted; a reply omits `replyCount`. Photo and video bytes
are never included. Soft-hidden rows
(`deletedAt` set) are treated as missing (404) before any missing-video
hard-delete cleanup.

Optional query `sinceSats` (non-negative integer string, `/^\d+$/`):
long-polls until that note's `sats` is **strictly greater than** `n`, then
returns the same **200** public JSON as an immediate GET. First read may
return immediately when `sats` is already higher. `sats === n` keeps
waiting. Timeout (~25s) still returns **200** with the current body (never
204/202/304); the client retries. Absent `sinceSats` is unchanged
immediate GET. Invalid `sinceSats` (`-1`, `1.5`, `abc`, empty, `+1`,
whitespace) → **400** after the UUID check (non-UUID `:id` stays **404**
even when `sinceSats` is present). Soft-hidden / missing during the wait
(including the first read) → **404**. Store throw on any read → **503**.
The wait re-reads the store every 250 ms; this loop is a defect against the
[hard rule](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based).

Non-UUID `:id`, missing row, soft-hidden row, or a live null-account reply
whose pubkey is missing or not a recorded zapper →
**Response** `404`:

```json
{ "error": "Not found" }
```

Invalid `sinceSats` → **Response** `400`:

```json
{ "error": "Expected sinceSats to be a non-negative integer" }
```

Store failure → **Response** `503`:

```json
{ "error": "Messages are unavailable" }
```

Success (including `sinceSats` timeout with unchanged sats) → **Response**
`200`:

```json
{
  "id": "<uuid>",
  "name": "Ada",
  "text": "Thank you!",
  "createdAt": "2026-08-28T12:00:00.000Z",
  "sats": 0,
  "payable": false,
  "authorCanReceive": true,
  "hasPhoto": false,
  "photoCount": 0,
  "photoTakenAts": [],
  "hasVideo": false,
  "videoContentType": null,
  "role": "basis",
  "replyCount": 0
}
```

### `DELETE /messages/:id`

Staff soft-hide. Bearer session required. Live role must be at least
`moderator` (authors with `basis` / `verified` get 403 even on their own
post). Stamps `deleted_at` / `deleted_by` on the target row and every
**direct** reply that is not yet tagged. Does **not** hard-delete the
Postgres row, photo bytes, on-disk video, invoices, zap receipts, or gift
records; does **not** call `deleteById` / `DELETE FROM message`. Already
tagged targets keep their original stamps and still return 204.
`getById` continues to return tagged rows for workers; public/member HTTP
reads treat them as missing. After a successful stamp (including already
tagged), best-effort `listChildIds` then
`deleteByMessageIds([id, ...childIds])` retracts in-app notifications
whose `parentId` or `replyId` is the note or a direct child. Retract
failure still **204**.

When the target itself is an external Nostr row (`accountId` null and
`authorPubkey` set), the same successful operation also records a durable
staff block for that pubkey and soft-hides every other live external row by
that author. The block prevents later gift-replies and inbound replies but
does not remove `nostr_zapper` entitlement or reverse credited sats. Hiding a
member note that merely has external children does not block those authors.
Restore does not undo this author-wide cascade in bulk; see
`POST /debug/messages/:id/restore` for its source-row unblock and per-row
unhide semantics.

After a successful stamp (including already tagged), the process best-effort
publishes NIP-09 `kind: 5` for the target and each **direct** child that has a
non-empty `eventId` and a non-null `accountId`, signed with **that row's**
custodial nsec (not the staff deleter). Relays are the durability space URL
plus the public list (Damus / Primal / nos.lol) even when
`NOSTR_PUBLISH` / `NOSTR_PUBLISH_PUBLIC` are unset. Gift-only rows
(`eventId` null) and Damus-only rows (`accountId` null) are skipped. Then,
when `CLOUDFLARE_ZONE_ID` and `CLOUDFLARE_API_TOKEN` are set and
`PUBLIC_BASE_URL` resolves, it purges cached public photo/video URLs for
those rows (Cloudflare `purge_cache` files, chunks of 30). Sign, publish, or
purge failure logs `messages.delete.nostr_failed` / `messages.delete.purge_failed`
/ `messages.delete.retract_failed` with `messageId` only (never nsec, token,
or post text) and the HTTP status stays **204**. `POST /debug/messages/:id/restore`
does not retract or un-purge.

Missing/invalid/expired bearer → **Response** `401`:

```json
{ "error": "Unauthorized" }
```

Live role is not at least moderator → **Response** `403`:

```json
{ "error": "Forbidden" }
```

`:id` is not a UUID, or no row with that id → **Response** `404`:

```json
{ "error": "Not found" }
```

Success (including already tagged) → **Response** `204` empty body.

Store failure → **Response** `503`:

```json
{ "error": "Messages are unavailable" }
```

On success the process logs `messages.deleted` with `messageId`,
`accountId`, and the staff `role` (never the post text). An external-target
block additionally logs `messages.external.blocked` with only `messageId` and
the hidden-row count, never the pubkey. On store throw it logs
`messages.delete.failed`.

Hiding a shop note that has a key queues its OpenCryptoPay place outbox in
the same write (`trg_shop_identity_place` on `deleted_at`), whatever its pin
was when the route read it, because a pin set concurrently may already be on
the map. The sender sends DELETE to `/map/places` only when this outbox has
already sent the place (`ocp_revision` greater than 0). A key that was never
sent, including one stored from an existing map identity, is not deleted. A
photo update does not raise that revision. A note without a key was never
sent, and nothing is queued.
Delivery is asynchronous; a failure never changes the 204.

### `PATCH /messages/:id/place`

Staff map pin on a live top-level shop note (`#21GiftsShop`). No rules
gate. Checks run in this order: Bearer session required (**401**
`{ "error": "Unauthorized" }`); live role must be at least `moderator`
(**403** `{ "error": "Forbidden" }`); `:id` must match `MESSAGE_ID_RE` or
the response is **404**; body is JSON via `c.req.json()` and a non-JSON
body or an object with no `place` key is **400**
`{ "error": "Invalid body" }`; `normalizePlace` accepts a pin or `null` — a bad coordinate is **400**
`{ "error": "Place must be a latitude and longitude" }`, a label over 80
characters is **400** `{ "error": "Place label must be at most 80 characters" }`,
an invalid structured address is **400**
`{ "error": "Place address is invalid" }`; a missing or hidden row is
**404** `{ "error": "Not found" }` and no write; a reply is **400**
`{ "error": "A reply cannot include a place" }`; a non-shop top-level
note is **400** `{ "error": "Only a shop note can set a place" }`; `null`
on a live shop note is **400** `{ "error": "Shop name is required" }` and
nothing is stored, so this route does not clear a shop name; for a pin
`shopPlaceProblem` is **400** with `Shop name is required`,
`Shop address is required`, or `Shop name must not contain the address`
and nothing is stored; then `shopTextProblem` against the stored text is
**400** `{ "error": "Shop description must be 20 to 1000 characters and longer than the shop name" }`
and nothing is stored.
`setPlace` false → **404**. Store throw → **503**
`{ "error": "Messages are unavailable" }` and `messages.place.failed`.

Success → **200** live public message JSON (optional `place`, reply count,
no hide stamps). Logs `messages.place.updated` with `messageId`,
`accountId`, and `role` only. Text and publish state are unchanged. A real
pin change appends `message_edit`. An identical pin does not. A pin change
on a shop with a key queues its OpenCryptoPay place outbox in the same
write. The sender reads the note when it sends: a listed shop gets PUT to
`/map/places`. A public shop that is not listed clears the place flag and
sends nothing, so a pin that is incomplete leaves the map place as it is.
This route does not accept `place: null`, so it does not queue a clear.
A shop that is no longer public (tag removed, till account cleared, hidden,
or gone, also by a concurrent request) gets DELETE only when this outbox has
already sent the place (revision greater than 0). A key that has never been
sent is not deleted. A later complete pin before the send is one PUT.
Each send carries a new revision, so concurrent edits of one shop reach the
map in order and the last send matches the last write.

### `PATCH /messages/:id/shop-account`

Staff assignment of a 21.gifts account on a live top-level shop note
(`#21GiftsShop`). The assignment is not the note author. Bearer session
required. Live role must be at least `moderator`. No rules gate. `:id`
must match `MESSAGE_ID_RE` or the response is **404**. Body is JSON via
`c.req.json()`; a non-JSON body or an object with no `username` key is
**400** `{ "error": "Invalid body" }`. After the row is a live top-level shop note, `username: null` is **400** `{ "error": "A shop note needs a shop account" }` and nothing is stored. A missing or hidden row with `username: null` stays **404**. A string
is trimmed, one leading `@` is stripped, then `normalizeUsername`. An
invalid username is **400** `{ "error": "Username is not valid" }`.
Missing or hidden row → **404** `{ "error": "Not found" }` and no write,
before the handle is looked up. A reply → **400**
`{ "error": "A reply cannot include a shop account" }`. A non-shop
top-level note → **400**
`{ "error": "Only a shop note can set a shop account" }`. On a live shop
note, an unknown username, or a stored username that is null or blank,
is **404** `{ "error": "No account with that username" }`.
`setShopAccount` false, or a row that disappears before reload, → **404**.
Store throw → **503** `{ "error": "Messages are unavailable" }` and
`messages.shop_account.failed`.

Success → **200** live public message JSON including `shopAccount`
`{ id, username, name }` (reply count, no hide stamps). Logs `messages.shop_account.updated` with `messageId`,
`accountId`, and `role` only. Text, place, and publish state are
unchanged. The write stores only `shop_account_id`. A real change appends `message_edit`. An unchanged account does not. The same account id with a new name or username is unchanged.
A real change on a shop with a key queues its OpenCryptoPay place outbox in
the same write. The sender reads the note when it sends: a listed shop gets
PUT, a public shop that is not map-complete sends nothing, and a note that
is hidden or gone by then (also concurrently), or whose till account was
cleared, gets DELETE only when this outbox has already sent the place
(revision greater than 0).

### `PATCH /messages/:id/text`

Staff replacement of the body of a live top-level shop note (`#21GiftsShop`). Bearer session required. Live role must be at least `moderator`. Checks run in this order: `:id` must match `MESSAGE_ID_RE` or the response is **404**; a non-object body or a missing string `text` is **400** `{ "error": "Invalid body" }`; text outside 1–8000 characters is **400** before the row is read; a missing or hidden row is **404** `{ "error": "Not found" }`; a reply is **400** `{ "error": "A reply cannot be edited" }`; a non-shop note is **400** `{ "error": "Only a shop note can be edited" }`; empty text on a note with no photo and no video is **400** `{ "error": "Text must be 1–8000 characters or include a photo" }`. The shop tag is kept or restored, and if that makes the text longer than 8000 characters the response is **400** `{ "error": "Text must be 1–8000 characters" }`. When the note already has a complete pin (it passes `shopPlaceProblem`), `shopTextProblem` on the new text is **400** `{ "error": "Shop description must be 20 to 1000 characters and longer than the shop name" }` before the identical-body short-circuit; name and address are not re-checked here. An unchanged body is **200** without `message_edit` and without a new outbox generation. A real change writes the body and `message_edit` together, creates the shop identity when needed, queues the durable OpenCryptoPay place outbox, and is **200** public message JSON; delivery is asynchronous. The sender reads the note when it sends: a listed shop gets PUT, a public shop that is not map-complete sends nothing and keeps its key, and a shop that is no longer public gets DELETE only when this outbox has already sent the place (revision greater than 0). A key that has never been sent, including one adopted from OpenCryptoPay and a public shop whose pin never had an address, is not deleted. Store throw → **503** `{ "error": "Messages are unavailable" }` and leaves the previous body with no new history row.

### `PATCH /messages/:id/photos`

Staff replacement of the stills on a live top-level shop note. Bearer session required. Live role must be at least `moderator`. Checks run in this order: `:id` must match `MESSAGE_ID_RE` or the response is **404**; the body must be `{ "photos": [{ "contentType", "data", "takenAt?" }] }` with at most 10 items, and a bad photo is **400** `{ "error": "Photo must be a JPEG, PNG, or WebP under 1 MiB" }`, before the row is read (a missing or hidden row with a bad photo is still that **400**); a missing or hidden row is then **404** `{ "error": "Not found" }`; a reply is **400** `{ "error": "A reply cannot be edited" }`; a non-shop note is **400** `{ "error": "Only a shop note can be edited" }`. An empty list clears stills. A video on the note stays. The stills are replaced in one write. This write does not append `message_edit`. Success is **200** public message JSON. Store throw → **503**.

### `GET /messages/:id/edits`

Staff history for a top-level shop note, newest first, including a hidden shop note. Bearer session required. Live role must be at least `moderator`. GET is not a Sunday write. Success is **200** `{ "edits": [{ "id", "createdAt", "field", "before", "after", "actor" }] }`. `createdAt` is ISO. `field` is `"text"`, `"place"`, or `"shopAccount"` (SQL `shop_account` is published as `shopAccount`). `before` and `after` are the previous and next value: a text string, a place pin or null, or a shop account `{ "id", "username", "name" }` or null (`username` is null when the till account had none). `actor` is `{ "id", "name", "role" }`. A missing account keeps `{ "id", "name": null, "role": null }`. Empty history `{ "edits": [] }` is only for an existing top-level shop note, including a hidden one. A non-UUID `:id`, a missing row, a reply, or a non-shop note is **404** `{ "error": "Not found" }`. Public message JSON does not include `edits`.

Operator access: an operator key token as Bearer returns the same body without a session or role check. A bearer that is not a valid key token falls through to the session rules above.

### `GET /messages/hidden`

Staff hidden-note log. Inverse **read** of `DELETE /messages/:id`. Bearer
**session** required (moderator), or an operator token (below). Registered **before** public `GET /messages/:id` so
`"hidden"` is not captured as `:id`. No `forum.read` gate — a
moderator without rules agreement is still **200**. Listed rows
include every hidden row regardless of external-zapper entitlement — the
moderation view is intentionally unaffected by the public read-visibility
rule.

Operator access: an operator key token as Bearer returns the same body without a session or role check. A bearer that is not a valid key token falls through to the session rules above.

Lists only rows with `deletedAt` set, newest-hidden first (`deletedAt`
desc, then `id` desc), capped at **200**. JSON `{ "messages": [ … ] }`
via `serializeHiddenMessage`. Each item includes stored `name` (no
empty-name pubkey fallback), ISO `createdAt` / `deletedAt`, `hasPhoto` /
`photoCount` (0–10; always present; `hasPhoto` still means photo 0 exists) /
`photoTakenAts` (always; length equals `photoCount`; null when unknown; `[]`
when there are no stills) and `photoTakenAt` only when `photoCount` is 1 /
`hasVideo` / `videoContentType`, optional `goalSats` (positive integer on a
top-level note; omitted when unset/null/0 or on a reply), optional
`goalRepayable: true` when the stored column is true (omitted when null;
never false), optional `goalFundedAt` as an ISO-8601 string when
`goal_funded_at` is set (omitted otherwise), optional `goalClosedAt` as an ISO-8601 string when
`goal_closed_at` is set (omitted otherwise), optional `goalTermDays` when the
stored column is not null (omitted when null), and when `goalCurrency` is
stored also `goalCurrency`,
`goalAmount`, and the four `goalAmount*` snapshots (a snapshot may be null;
a legacy row omits those keys), optional `place` (`{ lat, lng, label, address }`
when a pin is stored; `address` is the structured postal address or JSON `null`;
omitted when unset), optional `shopAccount`
(`{ id, username, name }`) when a shop account is stored (omitted when
unset or when the till account has no username), always-present `parentId` (JSON `null`
on top-level), optional `via: "nostr"` exactly when `accountId === null &&
authorPubkey !== null` (the same rule as public message JSON), and
`deletedBy: { id, name, role }` resolved from
`authStore.getAccount` (missing account keeps that id with `name` /
`role` null; null `deletedBy` is `{ id: null, name: null, role: null }`).
Includes `accountId` for a 21gifts author and omits it for an external row.
Never includes `authorPubkey`, `eventId`, `nostrPublishState`,
`payable`, `authorCanReceive`, author `role`, `nostrEvent`, `claimedUntil`, `contentFp`, nsec,
or photo/video bytes. Public list/GET/photo stay **404** for hidden rows.
A at least moderator session may GET the hidden permalink and photo/video.
No staff UNHIDE session route (`POST /debug/messages/:id/restore` remains
operator only: a key token of level `write` or higher).

Missing/invalid/expired bearer → **Response** `401`:

```json
{ "error": "Unauthorized" }
```

Live role is not at least moderator → **Response** `403`:

```json
{ "error": "Forbidden" }
```

Store, deleter lookup, or serialize throw → **Response** `503`:

```json
{ "error": "Messages are unavailable" }
```

Success (including an empty list) → **Response** `200`:

```json
{
  "messages": [
    {
      "id": "<uuid>",
      "name": "Ada",
      "text": "hidden",
      "createdAt": "2026-08-28T12:00:00.000Z",
      "sats": 0,
      "hasPhoto": false,
      "photoCount": 0,
      "photoTakenAts": [],
      "hasVideo": false,
      "videoContentType": null,
      "parentId": null,
      "deletedAt": "2026-09-01T12:00:00.000Z",
      "deletedBy": { "id": "<uuid>", "name": "Ada", "role": "moderator" }
    }
  ]
}
```

On success the process logs `messages.hidden.listed` with `{ count }`
only (never post text, never message ids). On throw it logs
`messages.hidden.list_failed`.

### `POST /contact`

Private in-app contact mailbox. Bearer session required. Body:

```json
{ "text": "…" }
```

The account must already have a non-blank display name. The api stores a
**name snapshot** (trimmed account name at post time), the normalised text,
and a timestamp. Text goes through `normalizeForumText` (newlines `\n`/`\r`
allowed; other C0 and DEL rejected), then contact still requires trimmed
length **1–8000**. Forum photo-only empty text is not accepted here. The
**200** body is the public contact object itself (not wrapped). No
`accountId` in the member-facing JSON. Contacts are **never** listed
publicly — operators still read the mailbox via `GET /debug/contacts`
(an operator key token must not read member PNs). After the platform account exists,
the contact row is persisted first, then the same text is appended to the
member→platform conversation thread so it is readable via
`GET /conversations`. A successful conversation append enqueues
`type: conversation` Web Push to bell-subscribed counterparts
(`url` `/messages?c=<id>`). DMs are not copied into Notification rows.
Push failure is logged (`conversations.push.failed`) and does not change
**200**. Conversation append failure logs
`conversations.contact_sync.failed` and still returns **200** (contact is
the product surface). When no platform account (`isPlatform`) exists
(neither contact nor thread is written) →
**Response** `503`:

```json
{ "error": "Platform account is not configured" }
```

No email. Outbound Nostr fan-out is the conversation worker (NIP-17 wrap),
not this HTTP handler.

Missing/invalid/expired bearer → **Response** `401`:

```json
{ "error": "Unauthorized" }
```

Body is not JSON with a `text` string → **Response** `400`:

```json
{ "error": "Expected a JSON body with a \"text\" string" }
```

Missing required fields (`requireAction` `contact.post`) → **Response** `409`:

```json
{ "error": "missing_requirements", "missing": ["rules", "name", "username"] }
```

Text empty, longer than 8000 after trim, or contains a disallowed control →
**Response** `400`:

```json
{ "error": "Text must be 1–8000 characters" }
```

Store failure → **Response** `503`:

```json
{ "error": "Contact is unavailable" }
```

Success → **Response** `200`:

```json
{
  "id": "<uuid>",
  "name": "Ada",
  "text": "Hello",
  "createdAt": "2026-08-29T12:00:00.000Z"
}
```

### `GET /conversations`

Bearer session required. Nothing public. Lists threads the session may see:
own member↔member / member↔Damus / member↔platform threads, plus (when
the role is at least `moderator`) every platform thread. A thread is
listed when it has an inbound message for the viewer, or when its latest
message is from the viewer (the actor, else the sender). Empty threads
stay omitted. One-sided rows are `unread: false`. The member's own
`member_platform` contact thread is listed when
it has a message, even if outbound-only. Damus inbound (null sender) is
inbound and listed. This list never includes `moderator_group` regardless of
role. The closed group is `GET /conversations/moderator-group`
only. `GET /conversations/:id` and
`POST` still return/open outbound-only and empty threads. Newest
`lastMessageAt` first. Cap 200. List/open rows may include optional
`accountId` of the counterpart 21.gifts account (omitted for Damus-only
counterparts). Member JSON never includes event ids or npubs; Damus-only
counterpart `name` may be a truncated npub.

Missing/invalid/expired bearer → **Response** `401`:

```json
{ "error": "Unauthorized" }
```

Store failure → **Response** `503`:

```json
{ "error": "Conversations are unavailable" }
```

Success → **Response** `200`:

```json
{
  "conversations": [
    {
      "id": "<uuid>",
      "kind": "member_member",
      "name": "Ada",
      "lastText": "Hello",
      "lastMessageId": "<uuid>",
      "lastAt": "2026-08-29T12:00:00.000Z",
      "lastFromMe": false,
      "lastSats": 0,
      "unread": true,
      "unreadMessageCount": 1,
      "accountId": "<uuid>",
      "canReceive": true
    }
  ],
  "unreadCount": 1
}
```

`lastMessageId` is the id of the same newest row as `lastText` (`created_at`
then `id`, both descending), or `null` when the thread has no message.
`unreadCount` is the number of listed rows with `unread: true` (same
cap, not a second uncapped query). The menu/PWA badge matches that
number because a row kept only because its latest message is from the
viewer is `unread: false`. Per-row
`unreadMessageCount` is the number of inbound messages strictly after
last-read (`0` when none; gift-only inbound counts; outbound does not).
Per-row `unread` is `unreadMessageCount > 0` (outbound-only listed rows,
including contact tickets, are `false`). List GET does not stamp
last-read. `accountId` is the
counterpart 21.gifts account. It is omitted for Damus-only counterparts
(never JSON `null`). `canReceive` is always present: true when that
counterpart has a receiving address (see [Receiving address](#receiving-address)),
false for a counterpart without a 21.gifts account, a missing account, and the moderator group.
The same row shape is returned by `POST /conversations` and
`GET /conversations/moderator-group`.

### `GET /conversations/moderator-group`

Bearer session required. A group member (`isModeratorGroupMember`: at least
director, `roleAtLeast` `director`; the platform account is never a member of
the group, whatever role it carries) opens or inserts the closed singleton and
receives it as
`{ "conversation": { ... } }` (same public row as a list item, `kind`
`moderator_group`, `name` `Moderators`, `unread` / `unreadMessageCount` from
`countUnread`). Verified, basis
and the platform account get
**404** `{ "error": "Not found" }` (no existence leak). Missing platform
account or store failure → **503** `{ "error": "Conversations are unavailable" }`.
Unauthenticated → **401**.

### `POST /conversations`

Bearer session required. Open or return the thread with a forum note's
author (`21gifts` account or Damus pubkey). Body:

```json
{ "forumMessageId": "<uuid>" }
```

Unknown / non-UUID note → **404** `{ "error": "Not found" }`. Author is
the session account → **400** `{ "error": "Cannot message yourself" }`.

Success → **Response** `200` (same public conversation object as list
rows, including `unread`, `unreadMessageCount`, and optional counterpart
`accountId`; empty new thread is `unread: false` and `unreadMessageCount: 0`).

### `GET /conversations/:id`

Bearer session required. `:id` is a UUID. Messages oldest-first (cap 200).
The envelope is `{ "messages": [...] }` only (no counterpart `accountId`
on the thread). Each message may include optional `accountId`: members
always see the stored sender; staff see the actor when `actorAccountId`
is set, otherwise the sender. A paid moderator stipend also includes
optional `giftFor`: the id of the group message that triggered it
(omitted on every other row).
**404** `{ "error": "Not found" }` when the id is not a UUID, the thread is
missing, or the session may not see it. Kind includes `moderator_group`;
verified, basis and the platform account get **404**
`{ "error": "Not found" }` on that id (no existence leak). A group member
(`isModeratorGroupMember`, at least director) gets **200**.

A stipend row in `moderator_group` (a settled Fond moderator payout with
`groupMessageId`) has no actor and the Fond account as sender, so it is
`fromMe: false` and inbound for every viewer except the Fond account, which
sees its own stipend row as `fromMe: true`. Stipend rows stored before the
Fond account became their author keep the platform account as sender (the
platform account is not a group member). That row's `giftFor` is the
triggering message id so the app can render it attached under that message.

Optional query `sinceMessageId` (UUID): long-polls until that message id is in
the thread (pay-sheet confirmation). Timeout still **200** with the current
messages (the id may be absent). Invalid value → **400**
`{ "error": "Expected sinceMessageId to be a UUID" }`. Missing/forbidden
thread → **404** immediately. The wait re-reads the store every 250 ms; this
loop is a defect against the
[hard rule](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based).

Success → **Response** `200`:

```json
{
  "messages": [
    {
      "id": "<uuid>",
      "name": "Ada",
      "text": "Hello",
      "createdAt": "2026-08-29T12:00:00.000Z",
      "fromMe": true,
      "sats": 0,
      "amountUsd": null,
      "amountChf": null,
      "amountEur": null,
      "amountPhp": null,
      "hasPhoto": false,
      "photoCount": 0,
      "accountId": "<uuid>"
    },
    {
      "id": "<uuid>",
      "name": "21.gifts",
      "text": "21gifts moderator · Ada",
      "createdAt": "2026-08-29T12:00:02.000Z",
      "fromMe": false,
      "sats": 6158,
      "amountUsd": null,
      "amountChf": null,
      "amountEur": null,
      "amountPhp": null,
      "hasPhoto": false,
      "photoCount": 0,
      "accountId": "<uuid>",
      "giftFor": "<uuid of the message above>"
    }
  ]
}
```

`accountId` is omitted when the projected account is null (Damus inbound;
never JSON `null`). `giftFor` is omitted when the row is not a paid gift
for another message (never JSON `null`). Members always receive the stored
sender (typically `21.gifts` on a platform send). Staff receive the actor
when `actorAccountId` is set. `fromMe` / list `lastFromMe` use the actor
when set, otherwise the sender; there is no staff-as-platform shortcut.
`hasPhoto` / `photoCount` (0–10) flag stills; bytes are never in this JSON.
List rows also include `lastSats` (0 when the last message is unpaid text).

### `GET /conversations/:id/messages/:messageId/photo`

Bearer session required. Private photo 0 bytes after `getById` + `canAccess`.
No Damus `.jpg` alias and no public CDN: success is raw image bytes with
`Content-Type` jpeg/png/webp, `Content-Disposition: inline; filename="photo.{jpg|png|webp}"`,
`Cache-Control: private, no-store`, and **no** `Access-Control-Allow-Origin`.
Missing/forbidden thread → **404** `{ "error": "Not found" }`. Missing still,
non-UUID message id, or a message in another thread → **404**
`{ "error": "Photo not found" }`. No bearer → **401**. Store throw → **503**
`{ "error": "Conversations are unavailable" }` (`conversations.photo.failed`).

These routes register **before** `GET /conversations/:id`.

### `GET /conversations/:id/messages/:messageId/photo/:file`

Bearer session required. Extra stills 1–9. `:file` must match
`^([1-9])\.(jpg|jpeg|png|webp)$`; else **404** `{ "error": "Photo not found" }`.
There is **no** `/photo/0.jpg`. Same auth, belonging, private cache headers,
and 401/404/503 JSON as photo 0.

### `POST /conversations/:id`

Bearer session required. Body `{ "text"?: "…", "photo"?: { "contentType", "data", "takenAt?" }, "photos"?: [{ "contentType", "data", "takenAt?" }] }`
(at most 10 stills; non-empty `photos` wins over singular `photo`). Optional `takenAt` follows the same civil-time rule as `POST /messages` (invalid or missing is stored null and does not 400). Conversation JSON does not return it. Text 1–8000 via
`normalizeForumText`. Empty text is allowed on every kind when a still is present.
Photo-bearing rows persist `nostrPublishState` skipped (never Nostr); text-only
Direct/Contact/Damus stay `pending`. Moderator replies on a
platform thread persist as the platform account (sender + Nostr nsec) and
record the logged-in staff as `actorAccountId` / `actorName`. Staff JSON
uses the actor; members still see `21.gifts`. The worker signs with the
platform nsec. Relay failure does not block local persist. Kind includes
`moderator_group`: persist as the caller account (moderator,
not platform) with `nostrPublishState` skipped (never Nostr). After a new
persist on `moderator_group`, ping
`{ address, kind: "moderator", groupMessageId }` (no `messageId` in the
HTTP body; `groupMessageId` is the new conversation message id) only when
the caller has a receiving address (verified wallet; it is sent as
`address`), `spendPing` is set, **and** the caller has a live
living-room top-level post (not the profile note) whose `createdAt` is on
the same UTC day **and** `eligibleToday` for the author's funding grant and,
from `RECOVERY_SHARE_REQUIRED_FROM`, a 21.gifts recovery share, and qualifying
server-verified shop payments today and yesterday UTC summing to at least one
sat. Moderator payouts keep the 1-sat rule; only daily payouts use half the
daily grant.
No such post → **200**, no ping, log `spend.ping.skipped` /
`no_public_post`. Public post today but not funding-eligible → **200**, no
ping, log `spend.ping.skipped` / `no_shop_payment` for that missing condition
or `not_eligible` otherwise. Ping throw still **200**.
Living-room lookup failure after persist is still **200**, no ping, log
`spend.ping.skipped` / `posted_unreachable`. Empty or invalid text **without a still**
is **400** and does not ping. Verified, basis and the platform account **404**
on that id.

Same 401 / 404 / 503 shapes as the list/get routes, plus
**400** `{ "error": "Expected a JSON body with text and/or photo" }`
(including any `video` field; stills only),
**400** `{ "error": "At most 10 photos" }`,
**400** `{ "error": "Photo must be a JPEG, PNG, or WebP under 1 MiB" }`,
**400** `{ "error": "Text must be 1–8000 characters or include a photo" }`
(empty text without a still),
**400** `{ "error": "Text must be 1–8000 characters" }`,
**400** `{ "error": "Set a name before posting" }` when the sending member
has no display name.

Success → **Response** `200` (one public conversation message, including
`hasPhoto`, `photoCount` 0–10, and optional `accountId` — actor for staff
when set, otherwise sender; never photo bytes). After persist, the api enqueues one Web Push
(`type: conversation`, url `/messages?c=<conversationId>`) to each
bell-subscribed counterpart. `unreadCount` on that payload (and on forum
and zap payloads) is in-app notification unread plus listed inbox unread.
Push failure is logged and does not change the 200. DMs are not copied
into Notification rows.

### `POST /conversations/:id/invoice`

Bearer session required. Body `{ "sats": <int 1..10_000_000>, "text"?: "<string>", "amountUsd"?: "<string>|null", "amountChf"?: "<string>|null", "amountEur"?: "<string>|null", "amountPhp"?: "<string>|null" }`.
Optional `text` is the NIP-57 comment (empty = gift-only). Omitting every amount key leaves the invoice unpinned. Any present amount key pins all four; a missing sibling is null. `"0"`, `"0.0"`, and `"0.00"` are stored as `"0.00"`. An unusable amount string is **400** `{ "error": "Expected a JSON body with a positive \"sats\" integer" }`. Issues a BOLT11
against the counterpart's receiving address using their profile-note event
id as the zap `e` tag. The conversation row is **not** inserted until the
zap receipt is ingested.

Success → **Response** `200`:

```json
{ "pr": "lnbc…", "amountSats": 21, "messageId": "<uuid>", "sparkInvoice": "spark1…" }
```

`sparkInvoice` is a Spark invoice (`spark1…`) for the same amount to the
counterpart's verified wallet with memo `zap:<payment hash of pr>`, or `null`
when `pr` is not for exactly that amount or free in-app payments are off (see
[Free in-app payments](#free-in-app-payments)). A counterpart without a
verified wallet never reaches this 200; it is the **400** `cannot_receive`
below. `pr` is unchanged, so a
payer without an in-app wallet still pays over Lightning.
The counterpart's address is the receiving address
(see [Receiving address](#receiving-address)).

`messageId` is the predetermined conversation message id. Today the client
long-polls `GET /conversations/:id?sinceMessageId=` until it appears. That is
a defect against the
[hard rule](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based),
not the intended way to wait.

**400** `{ "error": "The author's wallet cannot receive this Bitcoin payment", "code": "cannot_receive" }`
for Damus threads, no counterpart, no counterpart receiving address or profile
note, a profile note that is not signed yet, a counterpart without a Nostr key,
LNURL `noZap`, or a non-NIP-57 invoice. **400** `{ "error": "Could not start the Bitcoin payment" }`
when LNURL is unreachable or another transport failure. **400**
`{ "error": "Cannot message yourself" }`. **429** Too many payments. **503**
`{ "error": "Messages are unavailable" }` without a KEK. **503**
`{ "error": "Conversations are unavailable" }` when the ok-path
`recordInvoiceAttempt` throws after a successful LNURL mint (no `pr` in the
response).

### `POST /conversations/:id/read`

Bearer session required. `:id` is a UUID. Stamps last-read for the session
account via `markRead`. Does not copy DMs into Notifications.
`GET /conversations/:id` does not mark read.

Missing/invalid/expired bearer → **401** `{ "error": "Unauthorized" }`.
Non-uuid `:id`, missing thread, or session may not see it → **404**
`{ "error": "Not found" }`.
Store failure → **503** `{ "error": "Conversations are unavailable" }`.

Success → **Response** `200`:

```json
{ "ok": true }
```

### `POST /conversations/:id/messages/:messageId/translate`

Bearer session required. `:id` and `:messageId` are UUIDs. Body is only
`{ "target": "en" | "de" | "es" | "fil" }`. The server loads the stored
`conversation_message.text`. The client does not send source text. A cache
hit on `conversation_message_translation` for that text returns
`{ "translatedText", "cached": true }` with no upstream call. Access matches
`GET /conversations/:id` (`moderator_group` only for a moderator-group
member; every account at least director can read it).

Missing or invalid bearer → **401** `{ "error": "Unauthorized" }`.
Non-uuid `:id` or `:messageId`, missing thread, no access, missing message,
or a message from another thread → **404** `{ "error": "Not found" }`.
Malformed JSON, unknown `target`, or stored text that trims empty → **400**
`{ "error": "Invalid body" }`.
Translate not configured → **503** `{ "error": "Translate is not configured" }`.
Upstream failure → **502** `{ "error": "Translate upstream failed" }`.
Store or other unexpected failure → **503**
`{ "error": "Conversations are unavailable" }`. The log line does not include
the API key or the message text.

Success → **Response** `200`:

```json
{ "translatedText": "Hello", "cached": false }
```

### `GET /notifications`

Bearer session required. Lists the recipient's notifications newest-first
plus `unreadCount`. Fan-out already applied the owner's
`notificationLevel` when the row was written; this list applies the same
`notificationLevel` filter to stored rows (`notificationsMatchingLevel`
on the newest 1000). From those scanned rows (this recipient only), if a
`forum_mention` has `replyId` R, drop every `forum_post` and
`forum_reply` in that scan with the same `replyId` before the level
filter and the hidden-message filter. Do not drop `zap`, `forum_mention`,
`moderator_appointed`, or `moderator_proposal`. Best-effort
`deleteForRecipient` of those dropped ids (`notifications.duplicate.purged`;
a throw logs `notifications.duplicate.purge_failed` and still returns 200
with the filtered list). After the level filter, drop `forum_post` /
`forum_reply` / `forum_mention` whose parent message is missing or hidden; also drop
`forum_reply` when the child (`replyId`) is missing or hidden. Never drop
`moderator_appointed` or `moderator_proposal` (do not look up a forum
message; do not add the parent id to the purge set). Zap only checks the
parent (`replyId` is a receipt-derived UUID, not a message id).
Best-effort purge of those message ids. Then cap the kept list at **200**.
`unreadCount` is unread among kept rows after this drop and the existing
hidden filter, before the 200 cap (not the unfiltered matching unread of
the 1000, and not necessarily the page length). A generic row whose
matching mention is outside the 1000-row scan stays. Member JSON never
includes recipient or actor account ids. Each
item `type` is `"forum_post"`, `"forum_reply"`, `"forum_mention"`, `"zap"`,
`"heart"`, `"moderator_appointed"`, or `"moderator_proposal"`.

Each item carries a required boolean `personal`: true exactly when level
`mentions` would keep that row (`notificationsMatchingLevel` at
`mentions`, whatever the owner's own level is). `moderator_appointed`,
`moderator_proposal`, `heart`, and `forum_mention` are always personal.
`forum_reply` and `zap` are personal when the parent note's author is the
recipient, so a `forum_reply` or `zap` whose parent is missing is not
personal. `forum_post` is never
personal. `personal` does not change which rows are listed, their order,
the 200 cap, or `unreadCount`, and it exposes no account id.

Missing/invalid/expired bearer → **Response** `401`:

```json
{ "error": "Unauthorized" }
```

Store failure → **Response** `503`:

```json
{ "error": "Notifications are unavailable" }
```

Success → **Response** `200`:

```json
{
  "notifications": [
    {
      "id": "<uuid>",
      "type": "forum_reply",
      "parentId": "<uuid>",
      "replyId": "<uuid>",
      "name": "Bob",
      "text": "bob reply",
      "createdAt": "2026-09-12T12:00:00.000Z",
      "readAt": null,
      "personal": true
    }
  ],
  "unreadCount": 1
}
```

`unreadCount` is unread among kept rows after the hidden filter (before
the 200 cap), not `store.unreadCount()` and not the unfiltered matching
unread of the newest 1000. It is not necessarily the page length.

### `POST /notifications/read-all`

Bearer session required. Marks every unread notification for the session
account read except `moderator_proposal` (mark-read does not stamp them;
rows drop on confirm, on reject when pending is then empty, or on appoint).

Missing/invalid/expired bearer → **401** `{ "error": "Unauthorized" }`.
Store failure → **503** `{ "error": "Notifications are unavailable" }`.

A missing or invalid body is not **404**. An optional `endpoint` string is
recorded as the dismiss skip list only when it exactly matches one push
subscription of this account. The response never contains that endpoint.
Enqueue failure still returns **200**.

Success → **Response** `200`:

```json
{ "ok": true, "tags": [] }
```

`tags` are the collapse tags of rows this call stamped, first-seen unique,
in id order. `moderator_appointed` is included. `moderator_proposal` is
not stamped, so it contributes no tag. An empty `tags` array enqueues
nothing.

### `POST /notifications/read-by-message`

Bearer session required. Body is a JSON object `{ "messageId": "<uuid>", "endpoint"?: "<string>" }`.
Stamps unread `forum_post`, `forum_reply`, `forum_mention`, and `zap` rows
for this account whose `parentId` or `replyId` equals `messageId`. Does not
stamp `moderator_appointed`, `moderator_proposal`, another account, or a
row that already has `readAt`. A second call returns `tags: []`.

Missing JSON, `null`, an array, a string, a missing `messageId`, or a
non-UUID → **404** `{ "error": "Not found" }` (not 400). Missing or invalid
bearer → **401** `{ "error": "Unauthorized" }`. Store failure → **503**
`{ "error": "Notifications are unavailable" }` (`notifications.read_message.failed`).

The optional `endpoint` is skipped on the dismiss push only when it exactly
matches one subscription of this account. It is never echoed. A bad or
unowned `endpoint` does not change the status and does not skip anyone.
Dismiss enqueue failure still returns **200**.

Success → **Response** `200`:

```json
{ "ok": true, "tags": ["forum_post:<id>", "zap:<replyId>"] }
```

Zap tags use `replyId` (the receipt-derived id), not the note id.
`tags` lists only rows this call stamped.

### `POST /notifications/read-visible`

Bearer session required. Body is a JSON object `{ "messageId": "<uuid>", "endpoint"?: "<string>" }`.
Stamps unread `forum_post`, `forum_reply`, and `forum_mention` rows for this
account whose `replyId` equals `messageId`. Does not match `parentId`. Does
not stamp `zap`, a child reply matched only by `parentId`,
`moderator_appointed`, `moderator_proposal`, another account, or a row that
already has `readAt`. A second call returns `tags: []`.

Missing JSON, `null`, an array, a string, a missing `messageId`, or a
non-UUID → **404** `{ "error": "Not found" }` (not 400). Missing or invalid
bearer → **401** `{ "error": "Unauthorized" }`. Store failure → **503**
`{ "error": "Notifications are unavailable" }` (`notifications.read_visible.failed`).

The optional `endpoint` is skipped on the dismiss push only when it exactly
matches one subscription of this account. It is never echoed. A bad or
unowned `endpoint` does not change the status and does not skip anyone.
Dismiss enqueue failure still returns **200**.

Success → **Response** `200`:

```json
{ "ok": true, "tags": ["forum_post:<id>", "forum_mention:<id>"] }
```

`tags` lists only rows this call stamped.

### `POST /notifications/:id/read`

Bearer session required. `:id` is a UUID. Marks one notification read and
returns that `PublicNotification` with `readAt` set, including `personal`
from the same rule as the list (the parent note is looked up; a `forum_reply`
or `zap` whose parent is missing is not personal; a failed parent lookup still answers **200** with
`personal: false` and logs `notifications.read.personal_failed`). A `moderator_proposal`
row is **200** with `readAt` still `null` (mark-read does not dismiss it).
Unknown id, another account's notification, or a non-uuid `:id` → **404**
`{ "error": "Not found" }`. Same **401** / **503** as list.

Dismiss happens only when this call changes `readAt` from null. The row's
collapse tag is then enqueued as a dismiss push for the account's other
subscriptions. An already-read row does not enqueue, even when its `readAt`
equals the route clock. A proposal does not enqueue. The response stays the
public notification, not `{ "ok", "tags" }`. Enqueue failure still returns
**200**.

Success → **Response** `200` (one public notification with `readAt` set,
or still `null` for `moderator_proposal`).

### `GET /habits`

Public list. No bearer required. `Cache-Control: no-store`. A valid bearer
includes `notes` only on the caller's own habits; everyone else's JSON
omits `notes`. Periods run from `firstPeriod` through the latest ratable
day or week. A daily period is ratable through today in the habit's
stored IANA zone. A weekly period becomes ratable at 08:00 on the
following Monday in that zone. `logged` is false and `status` is null
when the owner has not recorded that period.

Success → **Response** `200` `{ "reviewWeek": { "start" }, "habits" }`.
Each comment carries `canReceive`: true when its author has a receiving
address (see [Receiving address](#receiving-address)); each author is looked
up once per request.
Store failure → **503** `{ "error": "Habits are unavailable" }`.

### `POST /habits`

Bearer session required. One strict JSON action: `add`, `edit`, `archive`,
`log`, `comment`, `deleteComment`, or `invoice`. `Cache-Control: no-store`.
The api does not pay.

`add` stores the device `Time-Zone` and requires a zone `Intl` accepts.
A missing, blank, or unknown zone is **400** `{ "error": "Invalid time zone" }`.
That check is only for `add`: the stored zone is the habit's clock, which
is a different job from Sunday rest. Name is 1–80 characters after trim.
Description and private notes are optional and at most 2000 characters.
Cadence is `daily` or `weekly` and is not changed by `edit`. Notes stay
owner-only.

`comment`, `deleteComment`, and `invoice` use the Sunday rest already
stated for public writing (`POST /messages/:id/repayment`: device
`Time-Zone` in Sunday → **403** `{ "error": "SUNDAY_REST" }`, and a
missing, blank, or invalid zone does not refuse). `add`, `edit`,
`archive`, and `log` do not rest on Sunday. The invoice Sunday check is
before the amount check.

A comment hangs on the habit. It is not a forum post and not a Nostr
note. Text is 1–2000 characters after trim. `deleteComment` requires at
least moderator (`roleAtLeast(role, 'moderator')`); moderator and software
developer may delete, while verified and basis are **403**
`{ "error": "Forbidden" }`.

`invoice` mints a BOLT11 invoice for the comment author's Lightning
Address through the existing gift-invoice helper. Body `amountSats` must
be an integer from 1 through 10_000_000 (the whole-sat form of
`GIFT_INVOICE_MAX_MSAT`). A non-integer, a value below 1, or a value
above that ceiling is **400**
`{ "error": "Expected a JSON body with an integer \"amountSats\"" }`.
A missing `amountSats`, or a value that is not a number, is that same
**400**.
Success is the same gift body as `POST /pay/:username/invoice`:

```json
{ "pr": "lnbc...", "amountSats": 21 }
```

The invoice is minted on the comment author's receiving address
(`<username>@<host of PUBLIC_BASE_URL>`, the verified in-app wallet) through
the LNURL server, as for `POST /pay/:username/invoice`. The `pr` is returned
only when it decodes to exactly `amountSats * 1000` millisatoshis, the same
rule as `POST /pay/:username/invoice`.

Donating to the caller's own comment is **400**
`{ "error": "Cannot donate to yourself" }`. An author without a receiving
address (no verified in-app wallet, or the LNURL server is off) is **409** `{ "error": "The author's wallet cannot receive this Bitcoin payment", "code": "cannot_receive" }`. The existing invoice
limiter answers **429** `{ "error": "Too many payments" }`. A failed
mint, or a BOLT11 that is missing, not a safe integer amount, or not the
requested amount, is **502**
`{ "error": "Lightning Address could not be resolved" }`, the same failure
as `POST /pay/:username/invoice`.

Missing bearer → **401** `{ "error": "Unauthorized" }`. A body that is
not one of the actions → **400** `{ "error": "Invalid body" }`. Unknown
habit or comment → **404** `{ "error": "Not found" }`. A period that is
not yet ratable → **409** `{ "error": "Period is closed" }`. Store
failure → **503** `{ "error": "Habits are unavailable" }`.

---

## Receiving address

Every money route resolves an account's receiving address the same way
(`receivingAddress`). A member's only receiving address is their in-app
wallet:

- With `LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolving and a verified
  wallet key on the account (`sparkPubkeyVerifiedAt` set), the address is the
  wallet-backed `<username>@<host of PUBLIC_BASE_URL>`. Its LUD-16 document
  and pay callback are fetched from the LNURL server directly
  (`lnurlServerFetch`: same path and query, fixed `Host`), never over the
  public URL.
- Otherwise the account has no receiving address. Every money route answers
  as for a member without an address. There is no fallback to a stored
  external address and no transition mode.

Used by `POST /messages/:id/invoice` (forum gift and compose-target posting
fee), `POST /conversations/:id/invoice`, `POST /messages/:id/repayment`,
`POST /messages/:id/repayment/due`, `canReceive` on `GET /messages/:id/repayment`, `GET /me/loans`,
`GET /pay/:username`, `POST /pay/:username/invoice`, `POST /pos`, the
`payable` and `authorCanReceive` flags on forum and member feeds,
`canReceive` on `GET /conversations` rows and `GET /habits` comments, account JSON `lightningAddress`
(owner, public card, member card, funding detail, debug), spend pings, the
Nostr kind 0 `lud16` (members without a verified wallet publish none), and
the zap receipt ingest (the LNURL `nostrPubkey` that must sign a receipt).
Only a verified wallet clears `lightning-address` from `missing`, so a member
without one cannot post (`POST /messages`, `GET /messages/compose-target`).

A **400** that means "needs a wallet" or "cannot receive" carries a
machine-readable `code` next to `error`, as does the **409** of a habit
donation to an author who cannot receive. Clients decide by `code`, not by the
status or the text:

- `"code": "wallet_required"`: the caller must set up and verify the in-app
  wallet first (`POST /pos`).
- `"code": "cannot_receive"`: the recipient cannot receive. It has no member
  account, no verified wallet, or its wallet refuses the zap (forum gift and
  compose-target posting fee, conversation invoice, repayment, habit
  donation). On `POST /conversations/:id/invoice` it also covers a counterpart
  whose profile note is not signed yet or who has no Nostr key.

Other 400s on the same routes (for example an unsigned forum note on
`POST /messages/:id/invoice`) carry no `code`.

The gift invoice issue of `POST /fond/payouts/:id/invoice` takes the same address form
(`accountByReceivingAddress`): `<username>@<host of PUBLIC_BASE_URL>`,
trimmed and case-insensitive, resolved by username to a member with a
verified wallet. Any other domain, a member without a verified wallet, or the
LNURL server being off gets the existing not-found answer.

## Free in-app payments

On when `LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolve,
`LNURL_ZAP_NSEC_HEX` is 64 hex characters, and `SPARK_OPERATOR_URL` is unset,
blank (both use `https://0.spark.lightspark.com`), or an `http:` / `https:`
URL; any other `SPARK_OPERATOR_URL` turns the feature off
(`resolveFreePaymentsConfig`). Off →
every `sparkInvoice` is `null` and no worker runs, and a heart
(`POST /messages/:id/invoice` with `heart: true`) is refused with **503**
`{ "error": "HEART_UNAVAILABLE" }` instead of falling back to Lightning (see
[Hearts](#hearts)). `spark_invoice` rows stored while the feature was on stay
as they are: the repayment routes still read them, so a bill that may have been
paid through Spark is not billed again, and a payment of one is credited only
after the feature is on again, within the bounds under **Recovery** or when a
repayment request finds it `finalized`.

**Spark invoice.** For a wallet-backed recipient, when `pr` is for exactly the
invoiced amount, the three invoice routes store and return a Spark invoice next
to `pr` (otherwise `sparkInvoice` is `null`): protobuf
`SparkAddress { 1: identity_public_key, 2: spark_invoice_fields }` without a
signature, where `SparkInvoiceFields` is written in the order
`1: version = 1`, `2: id` (UUIDv7), `5: memo` (`zap:<payment hash of pr>`),
`4: SatsPayment { 1: amount }`, encoded as bech32m with prefix `spark`. One
payment hash has one Spark invoice; handing an open one out again restarts
its 60-minute watch.

**Confirmation.** A worker runs every 2 s (one tick at a time). It lists the
open Spark invoices issued in the last 60 minutes and asks the Spark
coordinator in batches of up to 100
(`POST <SPARK_OPERATOR_URL>/spark.SparkService/query_spark_invoices`, gRPC-web,
no authentication). Only `FINALIZED` settles; not found, pending, returned,
mismatched, and unknown-status invoices stay open. For a
finalized invoice it first claims the paying transfer in
`spark_transfer_claim`, committed before anything is credited. A transfer that
already paid another debt (a purchase) credits nothing: the row stays open,
`spark_transfer_refusal` keeps the refusal, `spark.alert.transfer_claimed` is
logged once, and the process does not try the row again. When the coordinator
names no transfer, the ID comes from the payer's stored outgoing
`wallet_transfer` that names the invoice. Without one the row is refused only
when a purchase over the same sats to the same wallet claimed its transfer
since the Spark invoice was first issued (the time in its UUIDv7 ID), and it is
tried again as under **Refused receipts**. Else it builds a kind
9735 receipt for the zap invoice: tags
`p`, `P` (zap request pubkey), `e`, `bolt11` (`pr`), `description` (the exact
zap request string sent to the LNURL server), no `preimage`, empty content,
and `created_at` taken from the zap request so a retry yields the same receipt
id.
The receipt is signed with the receiver's receipt key, HMAC-SHA256 keyed with
the `LNURL_ZAP_NSEC_HEX` bytes over `lnurl-zap-receipt-key:`, the lower-case
hex of the wallet key, and a counter byte from 0 (the first valid secp256k1
secret key); its public key is the `nostrPubkey` the LNURL server advertises
for that member. The receipt is fed straight into the receipt ingest. When the ingest credited this receipt and it holds the payment hash claim, it
is published to the relays named in the zap request (if any) and the row is
settled (transfer id and receipt id). Publishing is best effort: when no relay accepts the receipt, the api logs `spark.receipt.publish_failed` and the row is still settled. When another receipt already owns the payment hash of `pr`, the
row is settled without publishing. Otherwise the row stays open, the api logs
`spark.receipt.not_credited`, and a later tick ingests the same receipt again.
Crediting is the existing
receipt path; the payment hash is claimed once, so a second receipt for the
same payment hash (for example `pr` also paid over Lightning) credits
nothing.

**Replaced wallet.** A receipt read from a relay or any other outside source
must be signed with the `nostrPubkey` the LNURL server advertises for the
recipient now, else it is `rejected` / `pubkey`. For a receipt the worker built
itself, the worker hands the ingest the `payment_hash` and `receiver_pubkey` of
the `spark_invoice` row next to the event, inside the process; nothing in the
event can claim that. Such a receipt is also accepted when that key belongs to
the recipient account of the `message_invoice` row with that payment hash: it
is the account's current verified `spark_pubkey`, or the key of one of its
`previous_wallet` rows with `replaced_at` at or after
`message_invoice.created_at`, the time the bill was first issued
(`spark_invoice.created_at` moves when a bill is handed out again). So a
payment to a wallet that was replaced between the bill and the payment is
credited, for gifts, hearts, and repayments alike. A key of a wallet replaced
before the bill was issued and a key of any other account stay refused.

**Refused receipts.** A row whose receipt was not credited, or whose zap
request cannot become a receipt (`spark.receipt.invalid`), is tried again after
2 s, then after a delay that doubles up to 5 minutes. After 24 refusals the
process logs `spark.receipt.given_up { paymentHash, refusals }` once and does
not try that row again until it restarts. The counts live in the process; at
the end of each recovery pass the counts of rows that neither the 60-minute
read nor that pass returned are dropped.

**Recovery.** Every 10 s the worker also reads one page of at most 100 open
rows older than the 60 minutes and at most 90 days old
(`SPARK_RECOVERY_MAX_AGE_MS`, by `spark_invoice.created_at`), oldest first;
after the last page it pauses 5 minutes and starts again. Only rows whose Spark
invoice an outgoing `wallet_transfer` row of the bill's payer names (`pending`
or `completed`: a transfer stays `pending` until the receiver claims it; both
invoice strings are compared trimmed and in lower case) are asked about, and
only `FINALIZED` settles one, through the same steps as above. A settled row
is no longer open and its payment hash is claimed once, so running the pass
again credits nothing twice. A failure logs `spark.recovery.failed` and does
not stop the tick.

**Payment time.** A repayment the worker credits carries in `paid_at` the
`transfer_created_at` of that stored transfer, never later than now; without a
stored transfer it carries the time it was credited.

**Storage.** `spark_invoice` (`docs/schema/spark_invoice.sql`): `payment_hash`
(primary key), `invoice`, `receiver_pubkey`, `amount_sats`, `bolt11`,
`zap_request`, `created_at`, `status` (`open` / `settled`), `transfer_id`,
`receipt_event_id`. Covered by `trg_db_change`.

**Member invoices.** `POST /pay/:username/invoice` without a pending charge
stores its Spark invoice in `member_spark_invoice` (`docs/schema/spark_invoice.sql`):
`invoice` (primary key), `kind` (`pay`), `account_id`, `receiver_pubkey`
(the verified wallet key the invoice pays), `amount_sats`, `created_at` (read
from the clock after `pr` is minted, just before the store), `expires_at` (60
minutes after `created_at`, the same window as zap invoices), `status` (`open` / `notified`), and `claimed_at` (the time of the worker's
last push claim, set once the coordinator reported the invoice finalized, and
cleared once the push call returned). Covered by `trg_db_change`.
The route has no session, so each account keeps at most 20 open, unclaimed
member invoices: the one just stored plus its 19 newest other ones. Storing
one more deletes the oldest of the others in the same statement, and a
payment of that deleted invoice gets no push; a row with a `claimed_at` is
never deleted this way. Concurrent requests for one account can each miss the
others' rows and briefly leave more open rows; the account's next store trims
back. The same worker tick first deletes every member invoice whose
`expires_at` has passed, except one with a `claimed_at` (its payment was
confirmed finalized and its push has not finished): that row is kept until 60
minutes after `expires_at`. It then retries the push of every row with a
`claimed_at` inside that window that is `open` (its push call failed) or
whose claim is at least 60 seconds old (the push call never returned, for
example the process stopped, or the hand-back failed), without asking the
coordinator again. Then it asks the coordinator about the open, unclaimed
ones. For one reported `FINALIZED` it first claims the row: one conditional
write moves it to `notified` and sets `claimed_at` only while it still
exists, is `open`, and its `expires_at` is after a clock reading taken after
the coordinator answered, so an invoice deleted at the cap or expired during
the coordinator call gets no push; a retry claims the same way under the
retry conditions above. Only after that claim it runs the receive push of
`POST /webhooks/lnurl` (`notifyPaymentReceived`) with the stored wallet key and
amount, no zap request (so no sender name), and the lower-case SHA-256 hex of
the invoice string as its payment key, and logs `payment_received` with the
outcome and `kind`; it then clears `claimed_at` (a failed write logs
`payment_received.complete_failed`, and the row is retried once its claim is
60 seconds old). The push claim (`push_payment_received`) holds that key,
so a repeated tick, a retry, or a restart never pushes twice. A failed push
call logs `payment_received.failed` and moves the row back to `open` with its
`claimed_at` kept, so the next tick retries it; a failed move back logs
`payment_received.release_failed`, and the row is retried once its claim is
60 seconds old. A row whose push never succeeded within 60 minutes after
`expires_at` is not pushed for any more. An unpaid invoice is never pushed for.
On Postgres the trigger `trg_keep_paid_member_spark_invoice` keeps a paid row
(`notified`, or with a `claimed_at`) until 2 days after `expires_at`, so a
Spark proof of a purchase still finds the debt its transfer paid. The delete
above leaves those rows out by the same condition; the trigger holds against a
container of an earlier version. Before the
push the worker claims the transfer like for a zap invoice; a transfer that
already paid a purchase gets no push (`spark.alert.transfer_claimed`, once).
A boot with `DATABASE_URL` whose Spark invoice worker is off (free in-app
payments or the LNURL server not configured) still deletes the member
invoices the worker would delete: once at boot and then every hour,
without asking the coordinator, so rows stored while the feature was on do
not stay. A failed delete logs `spark.member_invoice.prune_failed`.

**Defect.** Finding a paid Spark invoice by the timer of this worker breaks the
[hard rule](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based).

## Not implemented (v1, decided in CONCEPT — no HTTP paths)

The following are decided product capabilities for v1 (see `CONCEPT.md`) but
are **not** exposed as HTTP routes in this codebase yet. Paths and JSON for
these land in the PR that implements them; this file is updated then. Do not
treat the list below as inventing endpoints.

**Donor LNDHub credentials.** This api does not pay and stores no donor
wallet credentials. No `/me/donor` deposit route.

**Recurring gifts.** Donors will configure fixed USD amounts to
recipients. Payouts are paid by the Fond member from its own in-app wallet
(see [Fond payouts](#fond-payouts-fond)) **when the recipient posts a
top-level note**, not on a daily timer; this api does not pay. No
`/me/recurring` or in-process scheduler.

**Feed / discovery / campaign index.** Paginated read endpoints over indexed
NOSTR events (profiles, campaigns, replies). Not wired yet. Custodial nsec
and server-side kind:1 / zap signing ship in this version (KEK + worker).

**Readiness probe.** `/healthz` remains liveness-only. A readiness check of
downstream dependencies is still planned. The LUD-16 metadata cache on
`GET /lightning-address` is in-memory only. Gift statistics read Postgres
when `DATABASE_URL` is set.

**Staff endpoints (moderator+).** Soft-hide is implemented as
`DELETE /messages/:id` (moderator session). The staff hidden log
is implemented as `GET /messages/hidden` (moderator **session**
or operator token; registered before `GET /messages/:id`). Operator debug
restore exists as `POST /debug/messages/:id/restore` (operator key token of level `write`).
Staff / moderator session unhide is still not a route. Other Moderator
actions are not HTTP routes yet. Role values
exist on the account model; `GET /debug/accounts` and
`PATCH /debug/accounts/:id` are operator token routes, not a moderator session.

---

## Out of scope for v1

- Passkey + PRF + NIP-06 user-owned keys (non-custodial phase)
- Email/password login (or any second login method)
- Internationalization of api response text and push payloads (they stay English). A signed-in account may store `locale` and `fiat`; that is not translated copy.
- Platform custody of **receiver** funds (receiving stays LUD-16 only)
- Arbitrary LNDHub URLs (this api has no LNDHub client)

> **SQL boot invariant:** When `DATABASE_URL` is configured, boot must create or
> read the Spark viewer key successfully. Failure is fatal and is propagated from
> `openBootStores`; the API must not start without the viewer used for wallet
> indexing and grant-payout authorization. The no-database in-memory boot path
> retains its existing behavior.
