/* QA counts distinct test transactions per quiz UUID. Preserve delivery state
   and transaction uniqueness so existing conversions are never re-uploaded.
   Production payment_conversions is deliberately unchanged. */
CREATE TABLE sandbox_payment_conversions_next (
  subject_key TEXT PRIMARY KEY,
  app_account_token TEXT NOT NULL,
  transaction_id TEXT NOT NULL UNIQUE,
  purchase_date INTEGER NOT NULL,
  price_milliunits INTEGER NOT NULL,
  currency TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  uploading_id TEXT,
  updated_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0
);
INSERT INTO sandbox_payment_conversions_next
  (subject_key,app_account_token,transaction_id,purchase_date,price_milliunits,currency,state,uploading_id,updated_at,attempts)
  SELECT subject_key,app_account_token,transaction_id,purchase_date,price_milliunits,currency,state,uploading_id,updated_at,attempts
  FROM sandbox_payment_conversions;
DROP TABLE sandbox_payment_conversions;
ALTER TABLE sandbox_payment_conversions_next RENAME TO sandbox_payment_conversions;
