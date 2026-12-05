/* Authenticated AppsFlyer reports remain distinguishable from server-verified
   Apple notifications. Only normalized purchase fields are retained. */
CREATE TABLE IF NOT EXISTS appsflyer_purchases (
  environment TEXT NOT NULL,
  transaction_id TEXT NOT NULL,
  original_transaction_id TEXT NOT NULL,
  app_account_token TEXT,
  product_id TEXT NOT NULL,
  price_milliunits INTEGER NOT NULL,
  currency TEXT NOT NULL,
  purchase_date INTEGER NOT NULL,
  initial_paid INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  source TEXT NOT NULL,
  PRIMARY KEY(environment, transaction_id)
);
CREATE INDEX IF NOT EXISTS appsflyer_customer_payments ON appsflyer_purchases(environment,app_account_token,purchase_date);
CREATE TABLE IF NOT EXISTS appsflyer_setup (
  name TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  configured_at INTEGER NOT NULL
);
