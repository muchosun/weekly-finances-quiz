/* Separate TestFlight delivery state must not consume production
   uniqueness constraints or add production purchase revenue. */
CREATE TABLE IF NOT EXISTS sandbox_payment_conversions (
  subject_key TEXT PRIMARY KEY,
  app_account_token TEXT NOT NULL UNIQUE,
  transaction_id TEXT NOT NULL UNIQUE,
  purchase_date INTEGER NOT NULL,
  price_milliunits INTEGER NOT NULL,
  currency TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  uploading_id TEXT,
  updated_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0
);
