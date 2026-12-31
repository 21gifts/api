-- Applied by migrateAuthSchema / AUTH_SCHEMA_SQL. One opaque box per row: a
-- social recovery share a holder keeps for another member, encrypted in the
-- holder's browser under a key derived from the holder's own 12 words. The api
-- never decrypts it. owner_account_id names the account whose share the box
-- holds, as the holder's app reports it (PUT /me/held-shares/:id with
-- ownerAccountId, or PUT /me/held-shares/:id/owner); the api cannot check it
-- against the ciphertext, and NULL means no label yet. Written by those two
-- routes, read by GET /me/held-shares and GET /debug/accounts/:id/held-shares,
-- deleted by DELETE /me/held-shares/:id, with the holder's account
-- (ON DELETE CASCADE), and by an account merge (the merged-away account's
-- boxes are dropped, not moved: the survivor could never open them). Deleting
-- the owner account keeps the box and sets owner_account_id to NULL
-- (ON DELETE SET NULL); a merge sets it to NULL where it names the merged-away
-- account, whose wallet the survivor does not keep.
-- ciphertext is a secret column: db_change keeps only its SHA-256. Covered by
-- db_change.

CREATE TABLE IF NOT EXISTS held_share_box (
  id text PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES account (id) ON DELETE CASCADE,
  ciphertext bytea NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  CONSTRAINT held_share_box_id_chk CHECK (id ~ '^[0-9a-f]{32}$'),
  CONSTRAINT held_share_box_ciphertext_chk CHECK (
    octet_length(ciphertext) BETWEEN 29 AND 1024 AND substring(ciphertext FROM 1 FOR 1) = '\x01'::bytea)
);

CREATE INDEX IF NOT EXISTS held_share_box_account_idx ON held_share_box (account_id);

ALTER TABLE held_share_box ADD COLUMN IF NOT EXISTS owner_account_id uuid REFERENCES account (id) ON DELETE SET NULL;
