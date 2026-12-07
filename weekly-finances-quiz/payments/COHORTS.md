# Trial → first charge, independently of Metrica

The Apple-verified transaction ledger is the source for this report. The Metrica
conversion queue is a separate export: its 21-day limit never removes a ledger
transaction or its exact quiz UUID relationship.

Apply `0005_trial_cohorts.sql` before deploying the Worker that records `owned`
and `expires_date`. This additive migration preserves existing records and
delivery states. Historical trial expiry stays NULL; no 30-day assumption is made.
Only ownership already proven by an existing initial-payment/free-trial flag is
backfilled. Other legacy ownership stays unknown and is listed in diagnostics.

## Run a private aggregate report

```sh
npm run report:payments -- --remote --observation-days 7 --out ../artifacts/payments-report
npm run report:payments -- --remote --environment Sandbox --observation-days 7 --out ../artifacts/payments-qa-report
```

The script uses the project's authenticated Wrangler and existing D1. All queries
are SELECTs. JSON and Markdown contain aggregates only, with no user, click,
transaction identifiers, receipts or secrets. No public payment-report endpoint
is created. The observation period is an explicit report parameter (default 7
days after actual trial expiry), not a change to Apple's trial or billing terms.

## Definitions

- A trial is the earliest owned, Apple-verified free-trial transaction per
  subscription chain. Cancellation does not delete it from the denominator.
- Cohorts use the trial start date in UTC and subscription SKU. A cohort is
  mature only after actual `expiresDate` + the same observation period. An
  unknown trial end receives no final conversion rate.
- `trial_to_first_charge_rate` is first positive charges by that observation
  cutoff / trial starts. It is not net subscriber retention. Refund/revocation
  counts remain separate; refunded first charges are not replaced with a later
  renewal. Subsequent charges do not create another first payment.
- A quiz-linked trial/charge needs an exact issued `appAccountToken` and a quiz
  created before that event. A trial's paid charge must carry the same token
  to count as a quiz-linked conversion of that trial. Expired Metrica export
  eligibility does not invalidate this internal match.
- Missing/unknown tokens remain separate. No link is inferred from device IDs,
  the last visitor, or a token missing from the actual payment transaction.
- Charge totals are split by currency and link status. Gross is Apple's
  transaction price, not developer proceeds after fees/taxes. Unknown old
  renewals may be verified charges but are not declared first payments.
- AppsFlyer client reports are diagnostic counts only; their metadata does not
  become server-verified Apple revenue. Production and Sandbox are isolated.
- Paywall variants are not currently supplied by the app. No variant is guessed
  from subscription SKU or from the behaviour of paying users. This report must
  not be presented as a completed paywall A/B comparison. If variants are tested,
  record assignment at exposure/trial start, including users who never pay.

## Verification

`tests/cohorts.test.mjs` verifies day-31 attribution outside the Metrica queue,
out-of-order/duplicate delivery, renewal, refund, missing/changed tokens, immature
and unknown trial ends, migration, family sharing and source/environment isolation.
The existing production first-payment export and QA-only export rules remain.

A local fixture proves calculation logic. Live completion also needs a signed
Apple transaction to arrive at the receiver. An AppsFlyer QA goal alone does not
prove the Apple notification route. No actual payment or signed notification
should be manufactured in production to make this report look populated.
