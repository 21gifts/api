-- The claim on a Spark transfer: one incoming transfer pays one debt
-- (docs/shop-stablecoin-payment.md, One transfer, one debt). Every place that
-- credits a Spark transfer inserts its row first and credits nothing when
-- another debt holds the transfer. Rows are never deleted.
--
-- transfer_id is null when the coordinator reported an invoice as paid without
-- naming the transfer. debt_ref is the id of the shop payment, till charge, or
-- Fond payout, the payment hash of the zap invoice, or the SHA-256 of the
-- member invoice. receiver_pubkey is null when the debt stores no wallet key.

CREATE TABLE IF NOT EXISTS spark_transfer_claim (
  id               uuid PRIMARY KEY,
  transfer_id      uuid UNIQUE,
  debt             text NOT NULL CHECK (debt IN ('shop_payment', 'pos_charge', 'zap',
                     'member_invoice', 'fond_payout')),
  debt_ref         text NOT NULL,
  receiver_pubkey  text,
  amount_sats      bigint NOT NULL CHECK (amount_sats > 0),
  created_at       timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS spark_transfer_claim_debt_idx
  ON spark_transfer_claim (debt, debt_ref);
CREATE INDEX IF NOT EXISTS spark_transfer_claim_amount_idx
  ON spark_transfer_claim (amount_sats, created_at);

-- A debt that was not credited because another one holds its transfer, once per
-- debt; spark.alert.transfer_claimed is logged with it.
CREATE TABLE IF NOT EXISTS spark_transfer_refusal (
  id               uuid PRIMARY KEY,
  transfer_id      uuid,
  debt             text NOT NULL CHECK (debt IN ('shop_payment', 'pos_charge', 'zap',
                     'member_invoice', 'fond_payout')),
  debt_ref         text NOT NULL,
  receiver_pubkey  text,
  amount_sats      bigint NOT NULL CHECK (amount_sats > 0),
  created_at       timestamptz NOT NULL,
  UNIQUE (debt, debt_ref)
);
