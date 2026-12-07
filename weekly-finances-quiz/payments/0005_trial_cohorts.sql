/* Extend only the Apple-verified ledger. The Metrica queue/window is unchanged.
   NULL ownership/expiry on historical rows means unknown, never guessed. */
ALTER TABLE apple_transactions ADD COLUMN owned INTEGER CHECK (owned IN (0,1));
ALTER TABLE apple_transactions ADD COLUMN expires_date INTEGER;
UPDATE apple_transactions SET owned=1 WHERE initial_paid=1 OR free_trial=1;
