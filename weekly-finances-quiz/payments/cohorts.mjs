const DAY=86400000;

// Only aggregate results leave D1. No UUID, ClientID, yclid or transaction IDs.
// This report reads the Apple-verified ledger, independently of Metrica export.
export function paymentReportQueries({now=Date.now(),environment='Production',observationDays=7}={}) {
  if(!['Production','Sandbox'].includes(environment))throw new Error('Unsupported environment');
  if(!Number.isSafeInteger(now)||now<=0||!Number.isSafeInteger(observationDays)||observationDays<0||observationDays>365)throw new Error('Invalid report period');
  const until=observationDays*DAY;
  const common=`WITH ledger AS (
    SELECT * FROM apple_transactions WHERE environment='${environment}' AND purchase_date<=${now}
  ), charges AS (
    SELECT * FROM ledger WHERE owned=1 AND price_milliunits>0 AND currency IS NOT NULL
  ), trials AS (
    SELECT *,ROW_NUMBER() OVER (PARTITION BY original_transaction_id ORDER BY purchase_date,transaction_id) AS trial_order
    FROM ledger WHERE owned=1 AND free_trial=1
  ), trial_starts AS (SELECT * FROM trials WHERE trial_order=1),
  ranked_charges AS (
    SELECT *,ROW_NUMBER() OVER (PARTITION BY original_transaction_id ORDER BY purchase_date,transaction_id) AS charge_order FROM charges
  )`;
  return {
    cohorts:`${common}, details AS (
      SELECT t.*,p.purchase_date AS first_charge_date,p.revoked AS first_charge_refunded,
        CASE WHEN a.app_account_token IS NOT NULL THEN 1 ELSE 0 END AS quiz_trial,
        CASE WHEN a.app_account_token IS NOT NULL AND p.app_account_token=t.app_account_token THEN 1 ELSE 0 END AS quiz_charge,
        CASE WHEN a.app_account_token IS NOT NULL AND p.app_account_token=t.app_account_token AND p.purchase_date>a.expires_at THEN 1 ELSE 0 END AS late_quiz_charge,
        CASE WHEN t.expires_date IS NULL THEN 'unknown_trial_end'
          WHEN t.expires_date+${until}<=${now} THEN 'mature' ELSE 'immature' END AS maturity
      FROM trial_starts t
      LEFT JOIN ranked_charges p ON p.original_transaction_id=t.original_transaction_id AND p.charge_order=1 AND p.purchase_date>=t.purchase_date
      LEFT JOIN payment_attribution a ON a.app_account_token=t.app_account_token AND a.created_at<=t.purchase_date
    ) SELECT date(purchase_date/1000,'unixepoch') AS trial_day_utc,product_id,maturity,
      COUNT(*) AS trials,SUM(quiz_trial) AS quiz_linked_trials,
      SUM(CASE WHEN first_charge_date IS NOT NULL THEN 1 ELSE 0 END) AS first_charges_to_date,
      SUM(CASE WHEN first_charge_date<=expires_date+${until} THEN 1 ELSE 0 END) AS first_charges_in_observation,
      SUM(CASE WHEN first_charge_date IS NOT NULL THEN quiz_charge ELSE 0 END) AS quiz_linked_first_charges,
      SUM(late_quiz_charge) AS first_charges_after_metrica_window,
      SUM(COALESCE(first_charge_refunded,0)) AS refunded_first_charges,
      CASE WHEN maturity='mature' THEN 1.0*SUM(CASE WHEN first_charge_date<=expires_date+${until} THEN 1 ELSE 0 END)/COUNT(*) ELSE NULL END AS trial_to_first_charge_rate
    FROM details GROUP BY trial_day_utc,product_id,maturity ORDER BY trial_day_utc,product_id,maturity`,
    charges:`${common}, details AS (
      SELECT t.*,CASE WHEN a.app_account_token IS NOT NULL THEN 'quiz_linked'
        WHEN t.app_account_token IS NULL THEN 'missing_token' ELSE 'unknown_or_later_quiz' END AS link_status,
        CASE WHEN (t.initial_paid=1 OR EXISTS (SELECT 1 FROM trial_starts z WHERE z.original_transaction_id=t.original_transaction_id AND z.purchase_date<t.purchase_date))
          AND NOT EXISTS (SELECT 1 FROM charges p WHERE (p.original_transaction_id=t.original_transaction_id
            OR (t.app_account_token IS NOT NULL AND p.app_account_token=t.app_account_token)
            OR (t.app_transaction_id IS NOT NULL AND p.app_transaction_id=t.app_transaction_id))
            AND (p.purchase_date<t.purchase_date OR (p.purchase_date=t.purchase_date AND p.transaction_id<t.transaction_id)))
          THEN 1 ELSE 0 END AS is_first_payment,
        CASE WHEN a.app_account_token IS NOT NULL AND t.purchase_date>a.expires_at THEN 1 ELSE 0 END AS outside_metrica_window
      FROM charges t LEFT JOIN payment_attribution a ON a.app_account_token=t.app_account_token AND a.created_at<=t.purchase_date
    ) SELECT currency,link_status,COUNT(*) AS verified_charges,SUM(is_first_payment) AS first_payments,
      SUM(price_milliunits)/1000.0 AS gross_charged_amount,
      SUM(CASE WHEN revoked=1 THEN price_milliunits ELSE 0 END)/1000.0 AS revoked_charge_amount,
      SUM(revoked) AS revoked_charges,SUM(outside_metrica_window) AS charges_after_metrica_window
      FROM details GROUP BY currency,link_status ORDER BY currency,link_status`,
    diagnostics:`SELECT '${environment}' AS environment,
      (SELECT COUNT(*) FROM apple_transactions WHERE environment='${environment}' AND purchase_date<=${now} AND owned IS NULL) AS apple_rows_with_unknown_ownership,
      (SELECT COUNT(*) FROM apple_transactions WHERE environment='${environment}' AND purchase_date<=${now} AND owned=0) AS apple_rows_excluded_from_owned_charges,
      (SELECT COUNT(*) FROM apple_transactions WHERE environment='${environment}' AND purchase_date<=${now} AND owned=1 AND (price_milliunits IS NULL OR currency IS NULL)) AS apple_rows_with_missing_price_or_currency,
      (SELECT COUNT(*) FROM appsflyer_purchases WHERE environment='${environment}' AND purchase_date<=${now}) AS appsflyer_client_reports,
      (SELECT COUNT(*) FROM sandbox_payment_conversions WHERE state='processed') AS processed_qa_conversions`
  };
}

export async function paymentReport(db,options={}) {
  const entries=Object.entries(paymentReportQueries(options));
  const results=await Promise.all(entries.map(async([key,sql])=>[key,(await db.prepare(sql).all()).results]));
  return Object.fromEntries(results);
}
