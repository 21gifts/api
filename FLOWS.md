# 21.gifts — Core UI Flows

> Screen-by-screen sketch of the five journeys named in CONCEPT next-step 7,
> plus the shipped in-app contact mailbox (journey 6) and in-app Notifications
> plus Web Push (journey 7).
> Product decisions live in [`CONCEPT.md`](./CONCEPT.md). Implemented HTTP
> contracts live in [`SPEC.md`](./SPEC.md). This file **does not invent HTTP
> paths, JSON fields, or status codes**. When a journey has no route in
> `SPEC.md`, say so and stop.

**Status**: living document. Last revised 2026-10-29 (securing and
recovering the account: social recovery). Before that, 2026-09-28.

---

## How to read this file

| Label       | Meaning                                                                                |
| ----------- | -------------------------------------------------------------------------------------- |
| **Shipped** | Exists in `21gifts/app` and/or this api today; HTTP only as already named in `SPEC.md` |
| **Sketch**  | Decided v1 UX from `CONCEPT.md`; no UI and no HTTP yet. Headings here are not routes.  |

Users are never asked about keys, relays, or NOSTR jargon on any screen. The
product stays warm and direct — people helping people.

---

## 1. Sign-in — **Shipped**

The landing page at `/` is the marketing site (pitch, how-it-works, FAQ) with
**Log in** / **Ask for help** to `/login` and **Send help** to `/donate`.
`/login` is the passkey-only sign-in surface (`LoginCard`). Passkey RP ID is
`WEBAUTHN_RP_ID`.

On mount the app rehydrates a persisted session token via `GET /me`. A **401**
clears the token; a transient failure does not.

**Passkey (first login, HTTP shipped)**

1. App calls `POST /auth/passkey/register/begin` (new account, or
   `{ "viewKey" }` to claim a provisioned profile) or
   `POST /auth/passkey/authenticate/begin` (returning). For a new account,
   begin may send `{ "name": "<handle>" }` (not together with a claim). The
   normalised handle is the WebAuthn name and display name. An empty body
   stays nameless (user name is the new UUID, display name `21.gifts`).
2. Browser runs `navigator.credentials.create` / `get` with the returned
   `options` (no WebAuthn library in the app).
3. App posts the credential to the matching `…/finish` with the page
   `Origin`. Finish does not send the name again. The api verifies and
   returns `{ token, account }` immediately. When begin stored a name,
   `account.name` and `account.username` are that handle and `setup` is
   `lightning-address`. Nameless stays `setup` `name`. A name taken between
   begin and finish is 409 and creates no account. An account with
   `sessionRefused` (operator flag on the row) is refused at finish and on
   `GET /me` with 403 and no new bearer, so the client can sign the visitor
   out.

Login is passkey-only. LNURL-auth has been removed.

A recovery phrase is never replaced, except by a social recovery commit
([`docs/social-recovery.md`](./docs/social-recovery.md)), which replaces the
account's passkey and wallet key (see
[Securing and recovering the account](#securing-and-recovering-the-account--shipped)).
`POST /auth/passkey/replace/begin` and `/finish` with a valid Bearer return
409 `{ "error": "A recovery phrase cannot be replaced" }` and delete nothing.
An account whose `walletRequired` is not true can add one seed passkey via
`POST /auth/passkey/seed/begin` then `/finish`. The login credential stays.
The session stays. `walletBackupSeenAt` does not decide whether a seed exists.
`walletRequired` true means a seed passkey exists.

The signed-in view currently lives on `/login` — there is no separate
`/profile` route yet. It shows a name form, a username form, the in-app
wallet set-up, and **Sign out**. Name and the receiving-wallet step
(`lightning-address`) are each skippable via `POST /me/setup/skip`. Username cannot skip; the app sets
the handle with `POST /me/username`. Living-room rules stay required.
An existing member records that the account can show a recovery phrase via
`POST /me/wallet-backup-seen` after activating a phrase-capable passkey. That
is not a confirmation and not a setup step.

`GET /me` `setup` order is name, then username (unskippable), then
lightning-address (the receiving wallet), then rules. The recovery phrase is not a setup step
and does not change `setup` or `missing`. When username is still blank,
`POST /me/name` auto-assigns `usernameFromDisplayName` if that handle is
free; a collision or uniqueness race leaves username null and `setup` at
username.

After name/skip, username, and wallet/skip,
the app records living-room rules agreement via `POST /me/rules-agreement`.
`GET /me` carries `setup` (wizard; skip counts as done for name and
the receiving wallet, not username), `missing` (facts; skip does
not; `lightning-address` stays until the wallet is verified), `walletRequired`, `walletBackupSeenAt`, `walletIntroSeen` (set once by
`POST /me/wallet-intro-seen`), `hadExternalWallet` (read-only), and `rulesAgreedAt` (epoch
ms of the first agreement, or `null`).

No email, no password. Losing the passkey (and platform sync) loses the
account unless social recovery or the 12 words restore it.

HTTP cited: `/auth/passkey/register/begin`, `/auth/passkey/register/finish`,
`/auth/passkey/authenticate/begin`, `/auth/passkey/authenticate/finish`,
`/auth/passkey/replace/begin`, `/auth/passkey/replace/finish`,
`/auth/passkey/seed/begin`, `/auth/passkey/seed/finish`,
`/me`, `/me/wallet-backup-seen`, `/me/wallet-intro-seen`, `/me/setup/skip`, `/me/name`, `/me/username`,
`/me/rules-agreement`.

### Securing and recovering the account — **Shipped**

Optional, in the settings, for a member with a verified wallet
([`docs/social-recovery.md`](./docs/social-recovery.md)). A member in the
grant program is funding-eligible only with it (journeys 4 and 5).

**Mein Konto absichern.** The owner's app splits the 12 words 2-of-3 and
hands share 1 and share 2 by QR code to two people. Each holder scans it in
their own signed-in app, which first reads the holder's own boxes
(`GET /me/held-shares`) and refuses a second share of the same set, then
encrypts the share in the browser under a key from the holder's own 12 words
and stores the box with `PUT /me/held-shares/:id` (201; 409 `Box id in use`
or `Too many held shares`). The api cannot open a box. It stores the owner
account id the holder's app reports with the box (optional on `PUT`, or later
with `PUT /me/held-shares/:id/owner`) and cannot check it against the
ciphertext. A holder deletes an old share when the owner asks
(`DELETE /me/held-shares/:id`, 204). These four routes are always mounted.
The app then stores share 3 with
`PUT /me/recovery-share` (`{ sparkPubkey, share }`); the api keeps it
encrypted and answers the owner JSON with `socialRecoverySetUp: true`. A
second setup replaces that share. Without the LNURL server the route is not
mounted (404).

**Recovery.** On a new phone, signed out, the owner scans the two holders'
QR codes or types the old 12 words, and the app opens the old wallet.

1. `POST /auth/passkey/recovery/begin` with the old wallet key and its signed
   address lookup. 200 gives WebAuthn creation options for a new passkey on
   that account, its `accountId` and `username`. 404 means no account or
   previous wallet has that key; 409 `recovery_done` means the account was
   already recovered (sign in with the new passkey); 409 `recovery_operator`
   means the old key no longer holds the name; 503 means the lookup could
   not be verified yet, and the app tries again after the forward window.
   403 `app_outdated` and 503 `logins_closed` work as for sign-in.
2. The browser creates the new passkey; the app derives the new 12 words
   from it and opens the new wallet.
3. **Übertragen.** `POST /auth/passkey/recovery/finish` with the attestation,
   the new wallet key and the old wallet's signature over the recovery
   message answers `{ "status": "pending" }` and mints no session. The Breez
   SDK then moves the Lightning address: the old wallet authorizes it and
   the new wallet's claim goes to `POST /lnurlpay/:pubkey/transfer`, which
   commits the recovery when the LNURL server accepts it. Until then,
   `POST /auth/passkey/authenticate/finish` answers 409 `recovery_pending`
   for the new passkey, and `POST /lnurlpay/:pubkey/recover` lookups settle a
   claim whose answer was lost.
4. The app signs in with the new passkey (`POST /auth/passkey/authenticate/begin`
   and `/finish`), sends `recovery_done` (`POST /me/events`), and moves the
   old wallet's whole balance to the new wallet. It shows the new 12 words
   and asks the owner to set up new shares.

After the commit the account has one passkey, no old session or push
subscription, the new wallet key verified, and the same username and
Lightning address. A balance that did not move is listed in the settings
with `GET /me/previous-wallets` (`balanceSats` from the explorer, or `null`;
information only). **Restguthaben übertragen** opens that wallet with its
words again and sends the rest; once that wallet reads 0, the owner drops it
with `DELETE /me/previous-wallets/:sparkPubkey` (204), which also deletes
its 21.gifts share.

HTTP cited: `/me/held-shares`, `/me/held-shares/:id`, `/me/held-shares/:id/owner`, `/me/recovery-share`, `/auth/passkey/recovery/begin`,
`/auth/passkey/recovery/finish`, `/lnurlpay/:pubkey/transfer`,
`/lnurlpay/:pubkey/recover`, `/auth/passkey/authenticate/begin`,
`/auth/passkey/authenticate/finish`, `/me/events`, `/me/previous-wallets`,
`/me/previous-wallets/:sparkPubkey`.

---

## 2. Profile — **Shipped** (wallet address, name) + **Sketch** (photo / story)

### Address — **Shipped**

A member's only receiving address is their in-app wallet, at the
wallet-backed `<username>@<host of PUBLIC_BASE_URL>`. The app binds the
wallet key with `PUT /me/wallet`; the LNURL server registration verifies it.
There is no route to link, change, verify, or remove an external Lightning
address. A member without a verified wallet cannot receive and cannot post
(`missing` contains `lightning-address`) until they set one up; reading the
forum still works. Owner JSON `lightningAddress` is the wallet address or
`null`, and `lightningAddressVerified` is true exactly when it is set (names
kept for app compatibility).

### Identity copy — **Shipped** (name / location / About me / About me photo)

Receiver name is stored on the account (`POST /me/name`). Optional free-text
location is stored on the account (`POST /me/location`); empty or whitespace
after trim stores `null`. Location is public on member and view cards. It is
not a setup step, not a posting requirement, not a profile forum note, and
not Nostr `kind:0`. About me is `PUT /me/about` (Bearer `{ text, photo? }`): a
non-blank name is required (409 otherwise); a verified wallet is not; empty
text clears the bio (`aboutMe` null; a live note row is kept, and without a
photo, extra still, or video its text goes back to the name-copy, never
empty). Empty text without a photo and without a live note is 400 `Write
something about yourself`. Optional `photo` uses the same JPEG/PNG/WebP
decode as a forum post (`omitted` keeps, `null` clears, object sets). When no live note exists, empty text without a
new photo does not create or notify; a photo-only or non-empty write against
a missing or hidden note creates a live note, with or without a verified
wallet, and notifies after
the write. Auto name-copy is not a bio (`aboutMe` is `null`); a photo still
sets `aboutMeHasPhoto`. `POST /me/name` still no-ops the note without a
verified wallet; once the wallet is verified the worker backfill creates the
name-copy note. Rename does
not create a second note. Other members read live identity plus `aboutMe`
and `aboutMeHasPhoto` via `GET /members/:accountId` (Bearer; rules required).
Kind:0 `picture` stays the brand icon. **Do not invent** `POST /me/profile`.

### View-key link — **Shipped**

The owner can copy a view-key link from `viewKey` on `GET /me`. The URL is
`GET /view/:viewKey`. Opening that URL shows the same public profile as the
member card, including the post, shop, credit, and reply lists. It cannot
write and cannot mint a session. The moderator trust graph stays off this URL.

---

## 3. Donate — **Sketch** (button / browser pay) + **Shipped** (resolve)

Guest / one-off giving: the donor clicks **Donate** on a receiver and pays
through browser LNURL-pay (resolve the Lightning Address → invoice → wallet
pays). For a member's wallet address the api forwards the LNURL-pay metadata
and invoice callback to the self-hosted LNURL server, so it sees the amount and
the invoice, but it never pays the invoice or holds the funds; an address on
any other domain keeps its provider's callback. This works without an account
(CONCEPT Donations).

Public `GET /lightning-address` now resolves and caches LUD-16 metadata
(callback, min/max sendable, optional commentAllowed). There is still no
Donate button; for this guest path the api at most forwards a member wallet's
callback and does not pay the gift invoice (the Fond payout invoice fetch is §4 / `POST /fond/payouts/:id/invoice`).

There is no campaign feed and no Donate button in the app today. Do not invent
`/feed` or `/campaigns` paths.

HTTP cited: `/lightning-address`, `/gifts/stats`, `/gifts?day=` (see `SPEC.md`).

Public gift totals are **Shipped** as `GET /gifts/stats` (sats, BTC,
historical USD at each gift's UTC-day Coinbase BTC-USD close, and
CHF/EUR/PHP = USD × that UTC day's ECB rate, last business day if closed;
UTC spend-over-time, per person, per month). Individual gifts for one UTC day
are **Shipped** as `GET /gifts?day=YYYY-MM-DD`. No invoices. The app
statistics page and `/stats/{day}` consume those routes.

Optional NIP-57 Zap receipts stay deferred (CONCEPT Out).

---

## 4. Recurring gifts — **Sketch**

**Prerequisite**: this process does not pay. With `PAYOUT_SIGNER=fond` a
decided payout is queued in `fond_payout`, and the Fond member pays it from
its own in-app wallet:

1. `GET /fond/payouts` — the Fond member lists the open payouts
2. `POST /fond/payouts/:id/invoice` — this api fetches the BOLT11 from the recipient via LNURL-pay
3. The Fond member's wallet pays the invoice (not this api)
4. The Fond paid worker sees the payment and settles the payout: the api records the gift for `GET /gifts/stats` and `GET /gifts?day=`. After recording the gift, when the payout has `messageId` the api inserts a gift-reply authored by the configured Fond account (`FOND_USERNAME`) under a top-level post first, then `addSats`. This path does not notify (no in-app rows, no Web Push). When `messageId` is already a reply, it hides a deterministic marker and `addSats`s that reply (no nested gift-reply). When the payout has `groupMessageId`, the api also inserts a conversation message from the Fond account in the closed Moderators group (text + paid sats, the Fond account's display name or else its username) after the triggering group message, at payment time; a missing or mismatched group reference is ignored. Both are written only when that account passes `canSignFondPayouts`; an unknown or failing Fond account skips both attachments and logs their failure events instead of posting as `21.gifts`. Recorded description is `21gifts moderator` when `groupMessageId` is stored, else `21gifts welcome` when the comment is exactly `Welcome`, else `21gifts daily`. The worker finds the payment by timer, a defect against the [hard rule](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based).

Without `PAYOUT_SIGNER` no payout is queued and the `/fond` routes answer 404.

Recurring **USD** gifts are paid **when the recipient posts a top-level note
with a photo or video**, not on a daily timer, and only when that recipient
is funding-eligible today. Issuing the invoice for a daily payout requires
that photo or video, and the About-me note counts when it has that media
(else 403 `Forum post required`); a moderator stipend without `messageId`
stays any live top-level non-profile post. Issuing refuses with 403
`Funding grant required` when the recipient is not eligible. Every payout
matches the recipient only as a member's wallet-backed
`<username>@<host of PUBLIC_BASE_URL>` (case-insensitive, verified wallet),
and the invoice is fetched from the LNURL server internally.
Recurring donor UI is still a sketch. **Do not invent** `/me/donor`,
`/me/recurring`, or scheduler paths. HTTP that exists today is the `/fond`
surface in `SPEC.md`.

---

## 5. Message — **Shipped**

Public comment / encouragement is a v1 surface. The composer POSTs
`{ text }` and/or `{ photo: { contentType, data } }` to `POST /messages`
(requires rules + name + username + a verified in-app wallet — missing requirements are
**409** `missing_requirements`);
a **new top-level** persist pings the payout signer (with `PAYOUT_SIGNER=fond`
it queues `{ address, messageId }` in `fond_payout`, `address` being the author's wallet address) only when the author
is funding-eligible today and the new row has media (`hasPhoto` /
`hasVideo` / `photoCount > 0`); otherwise log `spend.ping.skipped` /
`not_eligible` or `no_media` and still 200; when the author is an exactly `verified` non-platform account and any live top-level photo or video exists, including About me, the api also pings `{ address, messageId, kind: "welcome" }`
for the newest live top-level photo or video, including an About-me note,
independent of `eligibleToday` (the new row itself need not have media;
the welcome gift is once per account: an account that already has a
`Welcome` reply under one of its notes from the platform account or the
configured Fond account that passes `canSignFondPayouts`, a recorded `welcome`
gift paid to its legacy
external address, or a recorded `welcome` gift with description `21gifts welcome`
under its username at or after its wallet verification, is not pinged again; becoming
exactly `verified` while non-platform and saving About me while welcome-eligible also welcome-ping; while an operator has turned
the welcome sweep on (`PUT /debug/welcome-sweep`; it starts off on every boot, so the run at
boot pings nobody), a 15-minute timer welcome-pings every exactly `verified` non-platform account that already has a
photo or video post (the sweep does not yet meet point 6 of the
[hard rule](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based):
it does not log an account it finds as a defect of the event path);
replies, every role other than exactly `verified`, and the platform account do
not welcome-ping); replies and media replay do not ping; unset/blank env skips
the ping and still returns 200;
the public thread is listed via `GET /messages` (requires rules; newest first, optional `hashtag` query (name without `#`; token filter on `text`), name
snapshotted at post, `sats`, `payable`, `authorCanReceive`, `hasPhoto`, and live author `role`
— never photo bytes). Bytes are public `GET /messages/:id/photo` (Nostr `imeta`). Staff hide is a public-API filter **and** a best-effort NIP-09 (`kind: 5`, signed with the note author's custodial nsec) on the durability relay plus the public relay list, plus a best-effort Cloudflare purge of public photo/video URLs. Unsigned/public GET of a hidden row stays 404. A founder/moderator session may GET the hidden row (and photo/video) so the app can show who hid it and when. Hiding a note also retracts in-app notifications whose parent or reply is that note or a direct child. `GET /notifications` drops remaining rows whose parent or reply message is missing or hidden. Operator `GET /debug/messages` (Bearer: an operator key token) still lists and fetches soft-hidden forum rows and their photo bytes. Restore does not undelete Nostr. The shipped UI
is a messenger-group thread: oldest notes at the top, newest at the bottom,
composer under the newest note. The welcome-forum living-room laws hint is
dismissed via `POST /me/forum-laws-dismissed`. Posts are standalone kind:1
notes (Damus-visible `#bitcoin` / `#21gifts` in content on first sign, plus `#<locationHashtagName>` and a `t` tag when account `location` is non-null (not on the profile note, not kind:0); forum `text` unchanged; pending notes EVENT before any hashtag/photo re-sign so the sign lease cannot starve fan-out);
the worker fans out when `NOSTR_PUBLISH=1`. Pay-on-note is
`POST /messages/:id/invoice` (optional `text` becomes the zap comment). After a
validated kind:9735 is indexed, a payer gift-reply is inserted only when the
paid row is top-level (`parentId` null) and is not the official platform
profile note. A zap on a signed reply credits that
reply and does not nest a gift-reply. Gift-only (empty text) replies are not published to Nostr. Unpaid
replies on someone else's note, and text-only top-level posts after the first, from `basis` are **403** until
the author pays 1 sat to 21.gifts (`GET /messages/compose-target` then
`POST /messages/:id/invoice` on the platform profile note). `verified` stays
unpaid-write exempt. A text reply on the member's own note is free for every
role (`POST /messages` with `inReplyTo`, still behind the reply limiter and the
Sunday rule), because a wallet cannot pay itself; a paid reply there is refused
with 400 (attempt `self_reply`). A member's first top-level post is free: while
`GET /messages/compose-target` reports `firstPostFree: true`, the app posts
directly with `POST /messages` and pays nothing. A member/invoice zap on that platform note with a comment becomes the
payer’s top-level post (`sats` 0). An external zap on that same note still
inserts a gift-reply under it. The worker always queries that profile
note’s event id, even after the note ages out of `listLatest`. A comment `inReplyTo:<uuid>\n<body>` becomes
a reply on that live top-level parent; a missing, hidden, or nested parent
falls back to a top-level post with the remaining body. An empty comment does
not create a blank living-room post. Extra gifts on someone else’s note still
pay that author. Do not invent `/events` or `/comments` paths. The event stream to
the app that the
[hard rule](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based)
requires is not meant by this: its path is named here once `SPEC.md` has it
(so far `GET /fond/payments/events`, for the public page of the Fond: its payment list and the price, and
`GET /lnurlp/events/:username`, for the payment page: the state of the shown shop payment).

**External zap → gift reply.** A kind:9735 first credits the addressed member
note under the existing receipt and payment-hash checks. If its embedded
kind:9734 belongs to no account, the api additionally requires the exact
BOLT11 description hash, matching `e` tag, matching optional msat `amount`,
and a valid signature. At least 1 sat records permanent zapper entitlement.
Later zaps from the same pubkey skip the repeated entitlement write through a
per-store process-local lowercase-pubkey memo while keeping the rest of the flow.
Attribution happens before the block check; a blocked payer is then durably
dequeued while retaining the request id. Sats stay credited, nothing is shown,
a later unblock does not resurrect zaps made while blocked. An unblocked,
unreplayed request on a live top-level note then becomes a visible gift-reply
with the external profile-name snapshot, comment, sats, `accountId: null`,
`via: "nostr"`, and no platform Nostr publication. Immediately before creating
that row, after both the account list and relay profile-name lookups resolve,
the payer pubkey is checked again. A block added during either lookup still
wins: the payer is cleared, sats remain credited, and no row is created even
though the post-attribution check passed. Zaps on replies or hidden notes keep
the sats and entitlement but create no row. Replayed requests and receipts
below the external minimum are remembered process-locally per message store,
capped at 10,000 receipt ids by dropping the oldest, so later ticks do not
re-verify their embedded kind:9734 or repeat writes.

On Postgres boot, historical indexed receipts that still lack any payer,
request, or gift-reply attribution are scanned newest-first in 200-row pages.
The scan continues through older receipts with a strict keyset cursor that
advances past every returned row using the last row's immutable ingest
`createdAt` and receipt `eventId`, whether or not the row becomes attributed;
changing membership cannot cause offset-style skips or repeats. It stops after
a short page or a hard 10,000-row ceiling. Equal ingest timestamps are ordered
by receipt event id descending in both message-store implementations. It is
idempotent, and its failure is logged without stopping the rest of boot.

**External reply → visible after first zap.** The inbound reply REQ deliberately
has no `since`. Before entitlement, a kind:1 reply from an unknown pubkey is
silently skipped. Membership, or zapper entitlement plus not-blocked status, is
decided before the event signature check and before event-specific store reads.
On the first ingest pass after that pubkey's first verified zap, the same older
event is queried again. The api queries the relays by timer, for zap receipts,
replies, and direct messages alike, instead of keeping a subscription open; that
is a defect against the
[hard rule](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based).
A per-store in-flight event-id guard prevents overlapping
ticks from storing it concurrently. Only signed kind:0 profiles up to 64 KiB
can supply its name. Control characters, explicit bidirectional controls, names
without a letter or digit, names mixing more than one of the Latin, Cyrillic
and Greek scripts, names containing a default-ignorable code point (checked on
both the name and its NFKD form), except the ZWNJ/ZWJ joiners and the emoji
variation selectors, which stay allowed, and member or reserved-identity
confusables (by glyph, or by sound for Cyrillic) fall back to the truncated
pubkey. Member-name fold
comparisons require every candidate letter to be ASCII or mapped by the
respective table, so unmapped non-Latin letters do not spuriously collide;
eligible pure non-Latin names remain visible. Name resolution precedes a fresh
single-pubkey block check inside the in-flight guard. A block added
during profile lookup wins before limiter acquisition, consumes no budget, and
the event id is still released.
Per-pubkey and global budget is consumed immediately before the row write and
released if that write fails. It is listed and counted like a member reply, but
public JSON exposes only `via: "nostr"`, never the pubkey. This same
recorded-zapper check also gates every read of an existing row (list, count,
and single-fetch), not just the ingest-time decision to persist a new one —
so a reply row that predates this pubkey's zapper entitlement, or a row from a
pubkey that has never zapped, stays invisible until that check passes, and
`GET /messages/hidden` (staff moderation) is exempt from this read gate. Only
the parent's member author is notified, and only for a numeric event time no
more than one hour old and no more than ten minutes in the future. Missing/non-numeric and
farther-future event times still persist with the existing ingest-time storage
fallback/clamp but do not notify.

**Staff hide → block.** Moderator `DELETE /messages/:id` keeps the
normal target-and-direct-reply soft-hide. When the target itself is external,
it also writes the pubkey kill switch and soft-hides that pubkey's other live
rows. Future external gift-replies and inbound replies are skipped while sats
and zapper entitlement remain. Operator restore removes the block only when
restoring its source message; rows hidden elsewhere by the author-wide cascade
are restored individually. Operator zapper and block lists use timestamp
descending, then pubkey descending, in both memory and Postgres.

Private messaging ships as one PN channel: `GET/POST /conversations` plus
member→platform via `POST /contact`. Inbox threads have per-viewer unread
via `GET /conversations` (per-row `unread` / `unreadMessageCount`; envelope
`unreadCount` is the number of unread threads) and
`POST /conversations/:id/read`. NIP-17 gift wraps and legacy kind:4
inbound (relay query from three days back, repeated by timer, a defect against the
[hard rule](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based)).
A sender that is not a 21.gifts
account reaches the inbox only as a known contact (an entitled external
zapper, or a Damus thread in which the member already wrote), when not
blocked, and within a per-pubkey and global limit; anything else stays on
Nostr with no thread and no push. Once, at the first SQL boot with this rule
whose external-zapper backfill completed (otherwise a later boot), stored
Damus threads in which the member never wrote and whose counterpart is
not an entitled zapper are removed with their messages; the inbox and its
unread badge drop them, and a device closes their notifications. Outbound wraps with the sender nsec (platform nsec for staff on
official threads). Forum replies stay on `/messages` and are not mixed
with PNs. Conversation POST may include `{ photo }` / `{ photos }`
(JPEG/PNG/WebP, ≤10, every kind; empty text is allowed only when at least one photo is present). Photo-bearing rows skip Nostr; text-only Direct/Contact/Damus stay pending. Bytes via authenticated GET
`/conversations/:id/messages/:messageId/photo` (photo 0) and
`/conversations/:id/messages/:messageId/photo/:file` (extras 1–9). Lightning gifts in a Direct/Contact thread use
`POST /conversations/:id/invoice` (`{ sats, text? }`). Payment is confirmed
when a matching zap receipt is ingested: the api appends a conversation
message (`text` + `sats`, or empty `text` with `sats` only) and does **not**
credit the counterpart's profile note or insert a forum gift-reply.
`GET /conversations/:id?sinceMessageId=` long-polls until that predetermined
row exists; this long-poll is a defect against the
[hard rule](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based).
Damus threads cannot be invoiced.

---

## 6. Contact — **Shipped**

Private mailbox so members can write to 21.gifts without a published email.
Signed-in members POST `{ text }` to `POST /contact` (name snapshot as
forum messages; `normalizeForumText` plus a required 1–8000 character body —
forum photo-only empty text does not apply). After the platform account
exists, the contact row is persisted first, then the same text is appended
to the member→platform conversation thread (`GET /conversations`).
Conversation append failure logs `conversations.contact_sync.failed` and
still 200. No platform account → 503 `Platform account is not configured`
(no writes). Operators still read
the legacy mailbox via `GET /debug/contacts` (an operator key token must not read
member PNs). No public list, no email delivery. Do not invent `/events` for this
mailbox; the event stream of the
[hard rule](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based)
is not meant by this.

---

## 7. Notifications — **Shipped**

Transactional Web Push for signed-in members. The app is installable
(Web App Manifest + service worker). After login the profile card has an
icon-only bell: enable asks the OS permission, then `POST /me/push-subscriptions`.
Disable `DELETE`s the endpoint. `GET /push/vapid-public` is Bearer.

On iPhone Safari the site must be on the Home Screen before the OS will
deliver pushes; the app shows that hint. Android and desktop Chrome do
not need the icon.

The official platform account (`isPlatform`) never fans out living-room post,
reply, or zap notifications (in-app or Web Push). For other member-authored
living-room events, the api writes one in-app row to every account except the
actor, then filters recipients by each account's `notificationLevel`, and
enqueues (does not send inline) one Web Push to every remaining bell subscriber
(an account with at least one `push_subscription`) except the actor. External
replies use the targeted exception below:

- a **forum post** payload when someone else posts (title is the author display name, or Someone when blank; the body is the note text on one line, cut at 180 code points, or the photo/video sentence when the text is empty; `url: /messages/<postId>` with the id URI-encoded, `tag: forum_post:<postId>`)
- a **reply** payload when someone replies (title and body follow the post rules; `url: /messages/<replyId>` with the id URI-encoded, `tag: forum_reply:<replyId>`). Damus-only parents still fan out; a self-reply skips only the actor. That includes an unpaid `POST /messages` reply and an inbound member reply the worker persisted.
- an **external reply** payload only for the parent note's member author, never a broadcast, and only when numeric `created_at` is at most one hour old and no more than ten minutes in the future. Missing/non-numeric, farther-future, and older event times do not notify. Its notification actor and push title stay the generic "Someone", not the reply's own name. The body is the reply text on one line, cut at 180 code points, or the photo/video sentence when the text is empty. `url: /messages/<replyId>` with the id URI-encoded. The persisted row remains visible in every suppressed-notification case.
- a **zap** payload when a zap receipt is newly indexed (title is the payer name, or Someone when blank; body is `Sent <amount> sats.`; `url: /messages/<noteId>` with the forum note id URI-encoded, not the receipt id; `tag: zap:<id>`). The note author is notified unless they are the payer. A platform-account payer does not notify anyone.

Missing `pushStore` still writes in-app rows. If persist or enqueue
fails, the living-room write still succeeds (HTTP 200 on `POST /messages`;
worker paths log and keep the row).

The in-app Notifications list (`GET /notifications`, mark-read POSTs) is
separate from `/conversations` chat. The list omits rows whose parent or
reply forum message is missing or hidden (`forum_reply` also checks the
child note; `zap` only the parent note). `moderator_appointed` stays. Post, reply, and zap pushes open
`/messages/<id>` (the reply for a reply, the forum note for a post or a zap). A new inbound private message enqueues Web Push
`/messages?c=` (bell subscribers only); badge `unreadCount` is
notification unread plus listed inbox unread.

The worker sends when VAPID is configured. It looks into the outbox every 2 s, which is a
defect against the
[hard rule](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based). On outbox retry it does not re-send
an endpoint that already succeeded for that outbox row. Open focused tabs skip
a second banner (service worker). Owners set one of four levels via POST /me/notification-level (`all` default = current behaviour; `mentions` = a reply or zap on the recipient's own note, or an @username mark (`forum_mention`) for that recipient (a staff or platform actor does not satisfy mentions); `active` = everything `mentions` keeps, plus events whose related top-level post has sats>0, zaps also when amountSats>0; `none` = none of that living-room stream, including the dedicated @username channel). Filter applies to in-app writes, Web Push, and `GET /notifications` (list + unreadCount). Each listed notification carries `personal`: true when level `mentions` would keep it, so the list can show personal rows apart from the rest at any level. A marked account is not also sent the post or reply notification for that same note. Level none receives neither the stream nor the mention channel. The list shows the mention only when that `forum_mention` is inside the same newest 1000 rows; a generic row whose matching mention is outside that scan stays.

Opening a forum note (explicit expand, translate, or the message page) or opening Notifications stamps the matching unread in-app rows on the server. `POST /notifications/read-by-message` stamps unread `forum_post`, `forum_reply`, `forum_mention`, and `zap` whose parent or reply id is that note and returns `{ ok: true, tags }`. A fully shown note uses `POST /notifications/read-visible`, which stamps only unread `forum_post`, `forum_reply`, and `forum_mention` whose `replyId` is that note; expand, translate, and open still use `POST /notifications/read-by-message`. `POST /notifications/read-all` returns the same shape, including `moderator_appointed` and excluding `moderator_proposal`. A freshly stamped `POST /notifications/:id/read` still returns the public notification and enqueues that row's tag; an already-read notification, including one whose stamp equals the route clock, does not enqueue. Those tags are a dismiss push to the account's other subscriptions; the calling endpoint is skipped only when it belongs to the account. `moderator_proposal` stays unread and is not dismissed. `conversation:` pushes are not closed by dismiss.

An operator broadcast (`POST /debug/push-broadcast`) queues one push per account with a live subscription, or per listed username, through the same outbox and worker; level `none` is skipped. `GET /debug/push-broadcast/:id` reports how many were delivered, dropped, failed, or are still pending.

HTTP cited: `/push/vapid-public`, `/me/push-subscriptions`, `/me/notification-level`, `/debug/push-ping`,
`/debug/push-broadcast`, `/debug/push-broadcast/:id`, `/notifications`, `/notifications/read-by-message`, `/notifications/read-visible`, `/notifications/read-all`, `/notifications/:id/read`.

---

## Out of these seven journeys

Explicitly not journeys in this file:

- Moderator actions
- NIP-05 badge
- Passkey / non-custodial key material
- Categories and search
