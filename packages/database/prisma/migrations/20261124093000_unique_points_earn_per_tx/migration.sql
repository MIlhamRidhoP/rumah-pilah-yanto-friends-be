-- Keputusan tim No. 38: kunci database agar satu setoran maksimal memiliki satu baris poin EARN.
CREATE UNIQUE INDEX IF NOT EXISTS "points_ledger_entries_earn_tx_unique"
  ON "points_ledger_entries" ("transactionId")
  WHERE "type" = 'EARN' AND "transactionId" IS NOT NULL;
