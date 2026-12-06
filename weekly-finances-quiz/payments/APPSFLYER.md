# AppsFlyer purchase delivery

Receiver: `POST https://weekly-finances-quiz.muchosun.workers.dev/api/appsflyer/events`.
App: `id6756235224`. The existing OneLink passes only the server-issued quiz UUID;
the app supplies it as StoreKit `appAccountToken` and AppsFlyer Customer User ID.
The receiver uses the token on the actual transaction, never the latest quiz visit.

## Cloudflare and AppsFlyer setup

1. Apply `0003_appsflyer_purchases.sql` and then `0004_sandbox_transaction_conversions.sql`
   to an existing payments D1 database. The latter preserves QA delivery state
   while allowing multiple distinct test transactions for one quiz UUID.
2. Deploy the Worker with `APPSFLYER_PAYMENTS_ENABLED=1`; preserve current bindings,
   Turnstile and Metrica secrets. Without the new push secret the receiver returns 503.
3. The owner enters `APPSFLYER_PUSH_SECRET` directly in Cloudflare Secrets: a random
   64-character hexadecimal value, not a password reused elsewhere. Do not send it
   through chat, GitHub, URL parameters, source files, screenshots or logs.
4. For one-time remote auth setup the owner enters their AppsFlyer API V2 token
   directly as Cloudflare Secret `APPSFLYER_API_V2_TOKEN`. The five-minute cron calls
   the official Push API token endpoint with `token_name: Authorization`. D1 retains
   only a SHA-256 configuration fingerprint and timestamp. Check the sanitized
   `appsflyer_auth_setup` status and the `appsflyer_setup` row; then remove the
   temporary Cloudflare copy of `APPSFLYER_API_V2_TOKEN`. Keep the push secret.
   A 402 means the current AppsFlyer plan does not include this API: do not upgrade
   or activate a paid plan automatically.
5. In AppsFlyer > API Access > Push API add the receiver as POST. Enable organic
   and non-organic **Install in-app events**. Include mandatory fields, **Event
   Value**, **Customer User ID** only. Initially select all in-app events if
   `af_purchase` is not listed; the receiver ignores other event names. After the
   first SDK purchase arrives, restrict the selection to `af_purchase`.
6. Save and reopen the endpoint to verify persistence. AppsFlyer's **Send test**
   does not send its configured Authorization token; a 401 for this unauthenticated
   probe is expected and is not an end-to-end purchase test.

## Event contract and trust boundary

`event_value` can be a JSON string or object. iOS supplies:

- `af_content_id` (allowed subscription SKU), `af_order_id`, `af_currency`;
- `af_revenue`: exact StoreKit price / 1000 in Production, **0 in Sandbox**;
- `wf_environment`: `Production` or `Sandbox` from the exact transaction;
- `wf_transaction_id`, `wf_original_transaction_id`, `wf_purchase_time_ms`;
- `wf_price_milliunits`: exact StoreKit price even for a test purchase;
- `wf_storekit_verified: true`, `wf_user_initiated: true`;
- `wf_initial_purchase`: true only for the initial paid, owned transaction;
- optional `wf_app_account_token`: UUID on that transaction.

The receiver authenticates the push, validates app/SKU/metadata, stores only these
normalized fields in `appsflyer_purchases` with source `appsflyer_storekit_client`,
and discards raw postbacks, device IDs and network attribution. This is a report
from an on-device StoreKit-verified purchase, **not server-side Apple JWS validation**.
Signed Apple notifications remain a separate ledger and retain their existing
verification path. Both sources share conversion uniqueness by transaction.
Production additionally allows only one first payment per quiz UUID.

Unmatched purchases remain unattributed. In Production, restores, unknown renewals, zero-priced
trials and subscriptions already purchased before this integration do not create
a new first-payment conversion. Trial-to-paid and refund handling still depend
on the existing signed Apple notification path; this SDK event is not a full
subscription lifecycle replacement.

For `qa_testflight_payment` only, every accepted, linked Sandbox AppsFlyer purchase
can be exported, even when `wf_initial_purchase` is false or the transaction ID
differs from the original transaction ID. Distinct test transactions may reuse
the same quiz UUID; repeated delivery of the same transaction is ignored. Existing
accepted purchases are picked up by cron without resending the app event. The
UUID/time window, positive price, user-initiated StoreKit metadata, refund veto
and no-revenue export checks remain in place. Production rules are unchanged.

## Verification

Build the companion iOS changes, publish a new TestFlight build, then:

1. Start a fresh QA quiz visit in Safari; complete it and follow its OneLink.
2. Confirm that the app received the same UUID. An unlinked TestFlight **Open**
   button alone does not prove deferred attribution.
3. Perform a paid test subscription; a fresh sandbox purchase history is not required.
4. Check `af_purchase` in AppsFlyer, its accepted normalized D1 row and matching
   `sandbox_payment_conversions` row. Do not publish UUIDs, IDs or receipts.
5. After cron and Metrica processing, verify `qa_testflight_payment` in counter
   `114081987` and its QA visit association. It exports no Price/Currency.
6. Production purchases use `app_first_payment` with amount/currency. Advertising
   optimization remains on `quiz_complete`; no campaign settings change here.

The old installed build cannot emit the new event retroactively. A Premium badge
or local StoreKit success is not proof of AppsFlyer delivery or Metrica attribution.

References: [Push API](https://support.appsflyer.com/hc/en-us/articles/207034356-Push-API-streaming-raw-data),
[Authorization setup](https://dev.appsflyer.com/hc/reference/put_tokens-app-app-id).
