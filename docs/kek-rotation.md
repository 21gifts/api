# KEK rotation runbook

This is the operator procedure for rotating both key-encryption keys (KEKs)
of the api at once:

- `NOSTR_NSEC_KEK` with its id `NOSTR_NSEC_KEK_ID` seals the custodial Nostr
  keys of members (`account`) and shops (`shop_identity`) and the deployment
  Spark viewer mnemonic (`spark_viewer_key`).
- `RECOVERY_SHARE_KEK` with its id `RECOVERY_SHARE_KEK_ID` seals the 21.gifts
  recovery shares (`recovery_share`).

The rotation itself runs at the next boot of the api with a database
(`DATABASE_URL` set), after every migration and before any worker starts
(`rotateKeks`, `src/lib/kek-rotation.ts`). There is no separate tool and no
route. A memory boot (no `DATABASE_URL`) has nothing to rotate. The variables
are described in CONTRIBUTING.md (environment table) and SPEC.md (KEK ids and
KEK rotation); the per-table rules are in
[docs/shop-identity.md](shop-identity.md#kek-rotation) and
[docs/social-recovery.md](social-recovery.md#the-21gifts-share).

## What the boot does

- Every member and shop Nostr key and the Spark viewer key stored under a
  `NOSTR_NSEC_KEK_ID` other than the configured one gets a **fresh** key under
  the new `NOSTR_NSEC_KEK`. The old secret is opened with
  `NOSTR_NSEC_KEK_PREVIOUS` and kept as a **retired key**, sealed under the
  new key: old member and shop keys in `nostr_retired_key`, the old viewer in
  `spark_viewer_retired_key`. A retired account key is used only to sign the
  NIP-09 deletion of a note it signed, when staff delete that note (relays
  honour a deletion only from the note's own pubkey). A retired shop key is
  kept only so the shop's old key stays available should a deletion path for
  shop events be added; today nothing signs with a retired shop key. A retired viewer is used only to read wallets that have
  not granted the new viewer: previous wallets, which cannot grant it, and
  current wallets until the member's app grants it (see
  [How wallets are read after a rotation](#how-wallets-are-read-after-a-rotation)).
  Retired keys from an earlier rotation are sealed again under the new key and
  stay retired.
- Every recovery share under a `RECOVERY_SHARE_KEK_ID` other than the
  configured one is opened with `RECOVERY_SHARE_KEK_PREVIOUS` and sealed again
  under the new `RECOVERY_SHARE_KEK`. Its content cannot be renewed without the
  member, so the same bytes are kept.
- Before anything is written, one stored envelope under each current id is
  opened with the current key (the first by primary key, so every boot checks
  the same row). Then every Nostr key, viewer mnemonic and
  retired key under another id is opened with `NOSTR_NSEC_KEK_PREVIOUS` in a
  read-only pass. Before the first recovery share is written
  (after the Nostr and viewer keys are rotated), every share under another id
  is opened with the previous key. A failure stops the boot (see
  [Errors](#errors-that-stop-the-boot)).
- Every update is a compare-and-set `UPDATE` in batches of at most 200 rows,
  under an advisory lock; retired keys are inserted (`INSERT … ON CONFLICT DO
NOTHING`) in the same transaction as the update that retires them. Every
  write is recorded by `db_change` (secret columns only as a hash). A boot that stops halfway continues where it stopped at the next
  start; a boot with nothing left to rotate changes nothing.

## Before you start

- **Two new keys.** Create two new random 32-byte keys, each written as 64
  lowercase hex characters, for example with `openssl rand -hex 32` (run it
  twice). The two values must differ from each other and from every key used
  before.
- **Never reuse an old value.** A rotation needs a new value **and** a new id
  for each key. If only the id changes and the old value stays:
  - for `NOSTR_NSEC_KEK`, the boot stops at once when
    `NOSTR_NSEC_KEK_PREVIOUS` is set to that same value; without
    `NOSTR_NSEC_KEK_PREVIOUS` it stops because the keys under the old id
    cannot be retired;
  - for `RECOVERY_SHARE_KEK`, the boot stops at once when
    `RECOVERY_SHARE_KEK_PREVIOUS` is set to that same value (it must differ
    from `RECOVERY_SHARE_KEK` and from `NOSTR_NSEC_KEK`); without
    `RECOVERY_SHARE_KEK_PREVIOUS` the shares are not rotated and stay pending.
- **Two new ids.** Pick an id for each key that has never been used for that
  key, for example the current id plus one. Without a configured id the
  current one is `1`. An id is a decimal integer from 1 to 2147483647 (the
  largest Postgres `integer`, the type of every `*_kek_id` column); any other
  value stops the boot. The ids are not secret.
- **Keep both old keys.** You need the current value of `RECOVERY_SHARE_KEK`
  once more, as `RECOVERY_SHARE_KEK_PREVIOUS`; without it the stored shares
  cannot be moved to the new key. You also need the current value of
  `NOSTR_NSEC_KEK` once more, as `NOSTR_NSEC_KEK_PREVIOUS`; without it the
  boot stops, because the old keys could not be retired and staff could no
  longer delete notes signed before the rotation from public relays, nor could
  previous wallets (and current wallets until the app grants the new viewer) be
  read.
- Store the new values wherever the deployment keeps its secrets before you
  change anything.

## Procedure

1. **Stop every running instance of the api.** The rotation happens at the
   next boot. A process that still runs with the old configuration keeps
   writing new keys and shares under the old ids, which the new boot then has
   to rotate again, and it cannot use the keys the new boot wrote. Start the
   new configuration only when no old process is left.
2. **Set the new configuration:**
   - `NOSTR_NSEC_KEK` = the first new key,
   - `NOSTR_NSEC_KEK_ID` = its new id,
   - `NOSTR_NSEC_KEK_PREVIOUS` = the old value of `NOSTR_NSEC_KEK`,
   - `RECOVERY_SHARE_KEK` = the second new key,
   - `RECOVERY_SHARE_KEK_ID` = its new id,
   - `RECOVERY_SHARE_KEK_PREVIOUS` = the old value of `RECOVERY_SHARE_KEK`.
3. **Start one instance.** Concurrent boots are safe (the advisory lock
   serialises them), but one instance keeps the log easy to read.
4. **Check the log line `kek.rotation.done`.** It carries counts only:
   - `accounts`: members whose Nostr key was replaced; expect the number of
     members with a custodial Nostr key.
   - `shops`: shops whose Nostr key was replaced; expect the number of shop
     keys.
   - `sparkViewer`: `1` when the deployment viewer key was replaced, `0` when
     there was none yet.
   - `retiredKeys`: retired keys and retired viewers of an earlier rotation
     sealed again; `0` on the first rotation.
   - `recoveryShares`: shares sealed again under the new key; expect the
     number of stored shares.
   - `recoverySharesPending`: must be `0`. A higher value means
     `RECOVERY_SHARE_KEK_PREVIOUS` was not set; the line
     `kek.rotation.recovery_share.pending` then shows the same count.
5. **Check that no `nostr.key.kek_stale` appears.** That warning means a Nostr
   key under an old id was met while signing, so a key was not rotated, most
   likely because an old process wrote it after the boot. Stop every instance
   and start again; the boot rotates what is left.
6. **Remove `NOSTR_NSEC_KEK_PREVIOUS` and `RECOVERY_SHARE_KEK_PREVIOUS` and
   restart.** The previous keys are only for the rotation. Expect
   `kek.rotation.done` with every counter `0` (`accounts`, `shops`,
   `sparkViewer`, `retiredKeys`, `recoveryShares`, `recoverySharesPending`),
   and no `kek.rotation.recovery_share.pending` line.
7. Start the remaining instances.

## Errors that stop the boot

Each error message names a variable and, where it applies, an id or a count;
it never contains a key. Nothing that the boot had not already finished is
changed.

- **`KEK rotation stopped: <n> recovery share(s) did not open with RECOVERY_SHARE_KEK_PREVIOUS`**
  — `RECOVERY_SHARE_KEK_PREVIOUS` is not the key the shares were sealed with
  (a typo, or a value of another environment). No share was changed or
  deleted; the Nostr keys may already be rotated, which is fine. Set
  `RECOVERY_SHARE_KEK_PREVIOUS` to the exact old value of `RECOVERY_SHARE_KEK`
  and start again. If that value is lost, the shares cannot be moved: remove
  `RECOVERY_SHARE_KEK_PREVIOUS` so the api boots; the shares stay under the old
  id, `kek.rotation.recovery_share.pending` logs their count at every boot,
  and they still count as stored for the members. Such shares never open
  again, and they block every later rotation of the recovery key: the
  read-only pass needs every share under another id to open with the one
  `RECOVERY_SHARE_KEK_PREVIOUS`, so with it set the boot stops, and without it
  no share is moved, also none under the newer key. Before the next rotation,
  clear them: a member stores the share of the current wallet again in the app
  (`PUT /me/recovery-share` replaces it under the current key), and a share of
  a previous wallet goes when the member drops that wallet
  (`DELETE /me/previous-wallets/:sparkPubkey`). The next boot then logs no
  `kek.rotation.recovery_share.pending`.
- **`KEK rotation stopped: <n> Nostr key(s) are stored under another NOSTR_NSEC_KEK_ID; set NOSTR_NSEC_KEK_PREVIOUS to the previous NOSTR_NSEC_KEK`**
  — `NOSTR_NSEC_KEK_PREVIOUS` is unset while keys are under an old id.
  Nothing was written. Set it to the exact old value of `NOSTR_NSEC_KEK` and
  start again.
- **`KEK rotation stopped: <n> Nostr key(s) did not open with NOSTR_NSEC_KEK_PREVIOUS`**
  — `NOSTR_NSEC_KEK_PREVIOUS` is not the key those rows were sealed with (a
  typo, or a value of another environment), or some rows are under an even
  older id. Nothing that the boot had not already finished was written. Set
  the exact old value and start again.
- **`NOSTR_NSEC_KEK does not open the keys stored under NOSTR_NSEC_KEK_ID <id>; a new key value needs a new id`**
  or **`RECOVERY_SHARE_KEK does not open the recovery shares stored under RECOVERY_SHARE_KEK_ID <id>; a new key value needs a new id`**
  — a new key value was set under an id that is already in use, or the
  configured key is not the one for that id. Nothing was written. Give the new
  key a new id (step 2), or, to go back, restore the value that belongs to
  `<id>`.
- **`NOSTR_NSEC_KEK_ID must be a positive integer`** or
  **`RECOVERY_SHARE_KEK_ID must be a positive integer`** — the id is not a
  decimal integer from 1 to 2147483647. Fix the value.
- **`RECOVERY_SHARE_KEK_PREVIOUS must be 64 lowercase hex characters`**,
  **`RECOVERY_SHARE_KEK_PREVIOUS must differ from RECOVERY_SHARE_KEK`** or
  **`RECOVERY_SHARE_KEK_PREVIOUS must differ from NOSTR_NSEC_KEK`** — the
  previous key is malformed or equal to a current key, usually because the
  new key was not set. Fix the values.
- **`NOSTR_NSEC_KEK_PREVIOUS must be 64 lowercase hex characters`** or
  **`NOSTR_NSEC_KEK_PREVIOUS must differ from <name>`** (`NOSTR_NSEC_KEK`,
  `RECOVERY_SHARE_KEK`, or `RECOVERY_SHARE_KEK_PREVIOUS`) — the previous Nostr
  key is malformed or equal to another key. Fix the values.

## What members notice

They do nothing. Sessions, accounts, usernames, Lightning
addresses and wallets are unchanged. Outside Nostr contacts notice the new
npub: a direct message sent to a member's old npub is no longer received (see
[Accepted limits](#accepted-limits)). The recovery shares keep their content,
so the shares held by the two chosen people stay valid. The api announces the
new Nostr keys of members and shops (kind 0 and kind 10002) as for a new key,
and `GET /shops`, `GET /shops/:npub` and the NIP-05 directory answer the new
shop npubs. Shop NIP-05 names stay: a shop keeps its `nostr_key_created_at`,
the order in which shop names are allocated. `GET /me` returns the new Spark viewer public key, and the app
grants it to the member's current wallet the next time the member opens the
app. Until then the api reads the current wallet through the retired viewer it
granted before, so balances and history stay correct and no 0 balance is
stored. A previous wallet cannot grant the new viewer; the api reads it
through the viewer it granted while it was current (see below). When staff
delete a note signed before the rotation (`DELETE /messages/:id`), it is still
removed from public relays, because the deletion is signed by the retired key
that signed the note.

## How wallets are read after a rotation

Spark does not report an error for a viewer that a wallet never granted, or
whose grant the wallet replaced: it returns a balance of 0 and no transfers.
So the api counts a viewer as granted only when it returns data (a balance
above 0, a transfer, or a token transaction). While retired viewers exist,
the wallet worker reads every previous wallet and every current wallet through
such a choice. For each
previous wallet it tries, in this order:

1. the viewer that was current when the wallet was replaced: the oldest
   retired viewer retired after `previous_wallet.replaced_at`, or the current
   viewer when the wallet was replaced after the last rotation;
2. the other retired viewers, newest first;
3. the current viewer.

For each current wallet, it tries the current viewer first, then the retired
viewers, newest first. When no viewer returns data for a current wallet that
became current after the newest rotation, that is verified or recovered after
it (`account.spark_pubkey_current_since`, set on verification and on a
recovery commit, is later than the newest `retired_at`; the member can delete
the `previous_wallet` row, so the recovery time is kept on the account), the
worker reads it with the current viewer, as before any rotation, and stores its
balance even though the wallet is empty (0, no history), so a new member's or a
recovered member's empty wallet is counted. Such a wallet that a retired viewer
returns data for is read through that viewer.

It remembers the first viewer with data for that wallet until the process
restarts. While a current wallet is read through a retired viewer, every read
first checks the current viewer again and switches to it as soon as it returns
data, that is once the member's app granted it. When no viewer returns data
(other than for a current wallet that became current after the newest
rotation), it stores no balance and no full-sync mark for the wallet and logs
`wallet_transfer.failed` with `reason: "PreviousWalletUnreadable"` (previous
wallet) or `reason: "CurrentWalletUnreadable"` (current wallet); the wallet is
retried with the usual backoff, which grows from about 2 minutes up to one
hour. The same happens when the daily full scan of a previous wallet, or of a
current wallet read through a retired viewer, returns nothing through the
remembered viewer; a pass between full scans that returns nothing only skips
the balance. This line is expected for a previous wallet, or a current wallet
that became current at or before the newest rotation, that is empty or has not
granted any viewer; its stored history and last balance stay as they were. A
current wallet the current viewer returned data for is read through it, and
each read checks that grant again: while the current viewer returns data, or
no retired viewer does (a wallet emptied after granting it), the read stores
its balance, also 0; when the current viewer returns nothing but a retired
viewer returns data (an app granted the old viewer again), the wallet is read
through that retired viewer and no 0 is stored. A current wallet that became
current after the newest rotation and that no viewer returns data for is read
through the reader on every pass, and its 0 is stored.

## Accepted limits

- **Signed notes keep their key.** A note that was signed under an old Nostr
  key but not published yet keeps that key and signature when it is
  published; it is not signed again.
- **Old npubs.** The old Nostr public keys are no longer used; an old shop
  npub resolves to no shop.
- **Direct messages to an old npub.** Inbound direct messages (kind 4 and 1059) are fetched only for the current keys, and a retired key never opens
  one. A message an outside Nostr contact sends to a member's old npub, also
  one sent shortly before the restart and not yet fetched, is never received;
  the contact sees the member's replies come from the new npub.
- **Zaps signed with an old key.** A zap request signed with a retired member
  or shop key is credited to the note as sats, but attributed to nobody: not
  to the member (lookups by pubkey use only the current key) and never to an
  outside zapper (`isRetiredNostrPubkey`), so it creates no outside gift reply
  and no DM admission.
