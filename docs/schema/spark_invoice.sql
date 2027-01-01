-- Spark invoices issued next to member-to-member zap invoices.
-- One row per zap invoice payment hash. The Spark invoice worker polls open
-- rows issued in the last 60 minutes and marks a row settled once the Spark
-- transfer is finalized and the zap receipt for `bolt11` was ingested. It also
-- asks about older open rows whose invoice a stored outgoing wallet_transfer
-- row of the payer names.

CREATE TABLE IF NOT EXISTS spark_invoice (
  payment_hash text PRIMARY KEY,
  invoice text NOT NULL UNIQUE,
  receiver_pubkey text NOT NULL,
  amount_sats bigint NOT NULL CHECK (amount_sats > 0),
  bolt11 text NOT NULL,
  zap_request text NOT NULL,
  created_at timestamptz NOT NULL,
  status text NOT NULL CHECK (status IN ('open', 'settled')),
  transfer_id text,
  receipt_event_id text
);
CREATE INDEX IF NOT EXISTS spark_invoice_open_created_idx
  ON spark_invoice (created_at) WHERE status = 'open';

-- Member Spark invoices handed out by POST /pay/:username/invoice without a
-- pending charge. The worker pushes "You received N sats" once for an open
-- row the Spark coordinator reports finalized: it claims the row (status
-- notified, claimed_at set), runs the push, and clears claimed_at once the
-- push call returned. A failed push call moves the row back to open with
-- claimed_at kept, and the next tick retries it without asking the
-- coordinator; a claim at least 60 seconds old whose push call never returned
-- (or whose move back failed) is retried too. The worker deletes rows whose
-- expires_at has passed, except a row with claimed_at, which it keeps until
-- 60 minutes after expires_at. Each account keeps at most 20 open rows
-- without claimed_at: the one just stored plus its 19 newest other ones;
-- storing one more deletes the oldest of the others. Concurrent stores for
-- one account can briefly leave more open rows; the account's next store
-- trims back. A row whose payment was confirmed (status notified, or
-- claimed_at set) stays until two days after expires_at, whoever deletes it:
-- a shop proof of the same transfer asks the coordinator about it. The
-- worker's delete leaves such a row out by the trigger's condition.
CREATE TABLE IF NOT EXISTS member_spark_invoice (
  invoice text PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('pay')),
  account_id uuid NOT NULL,
  receiver_pubkey text NOT NULL,
  amount_sats bigint NOT NULL CHECK (amount_sats > 0),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  status text NOT NULL CHECK (status IN ('open', 'notified'))
);
ALTER TABLE member_spark_invoice ADD COLUMN IF NOT EXISTS claimed_at timestamptz;
CREATE INDEX IF NOT EXISTS member_spark_invoice_account_open_idx
  ON member_spark_invoice (account_id, created_at) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS member_spark_invoice_expires_idx
  ON member_spark_invoice (expires_at);

-- The invoices over the same sats to the same wallet, which a shop proof asks
-- the coordinator about.
CREATE INDEX IF NOT EXISTS spark_invoice_receiver_amount_idx
  ON spark_invoice (receiver_pubkey, amount_sats, created_at);
CREATE INDEX IF NOT EXISTS member_spark_invoice_receiver_amount_idx
  ON member_spark_invoice (receiver_pubkey, amount_sats);

-- The migration runs this under an advisory lock and creates the trigger only
-- when it is missing.
CREATE OR REPLACE FUNCTION keep_paid_member_spark_invoice() RETURNS trigger AS $$
BEGIN
  IF (OLD.status = 'notified' OR OLD.claimed_at IS NOT NULL)
     AND OLD.expires_at > now() - interval '2 days' THEN
    RETURN NULL;
  END IF;
  RETURN OLD;
END
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_keep_paid_member_spark_invoice BEFORE DELETE ON member_spark_invoice
  FOR EACH ROW EXECUTE FUNCTION keep_paid_member_spark_invoice();
