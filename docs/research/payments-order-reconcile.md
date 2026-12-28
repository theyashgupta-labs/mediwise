# MEDI-528 | Recover Cashfree orders

Commit the order and its checks together. Send one create request. Let the worker read Cashfree and repair the ledger. Only the buyer starts checkout. The worker never charges, issues refunds or debits credits.

Credit at most one pack per order after Cashfree confirms full payment. Recover purchases when a webhook never arrives.

Paths below use `A` for `apps/api/src`, `P` for `apps/api/src/modules/payments` and `W` for `apps/web/src/modules/payments`.
`SDK` means `api.ts` of the published `cashfree-pg` package. The API pins version 6.0.6 (`apps/api/package.json:47`).

## Why reconcile orders

- Cashfree can hold an order without a local row (`P/payments.service.ts:22-43`, `P/payments.cashfree.ts:59-63`).
- A paid order can miss its credits if the webhook never arrives (`P/payments.service.ts:52-69`).

### Release step

Before enabling jobs, update the manual repair instructions in `docs/RUNBOOK.md` and `docs/DEPLOY.md`.
Replace the manual credit steps with reconciliation. Use only one repair path for each order.

## Order states under this proposal

| Step or failure | Local result | Buyer sees | Money and credits |
| --- | --- | --- | --- |
| Payments off, invalid pack or deleted account | Reject before insert | Error or no Buy button | No checkout or credits |
| Order or job insert fails | Roll back both | Error | No create or credits |
| Commit outcome unclear, or process stops before create | No call. Any committed row stays `created` | Error or interrupted page | No checkout or credits |
| Create starts | `created` | Buy button waits | No checkout yet |
| Create fails, stalls, loses its reply or lacks a session | Keep `created` | Error | No payment through this flow |
| Browser misses the 201 reply | Keep row | Error or interrupted page | No session reaches checkout |
| Browser gets 201 | Keep row | Checkout, or error if the script fails | No credits for opening checkout |
| Buyer closes checkout or an attempt fails | Keep `created` | No status on close, or checkout error | No credits for that attempt |
| Checkout returns details or buyer returns with ID | Read row | Waiting, then late if still `created` | Payment possible. No credit from browser |
| Payment succeeds but webhook fails, arrives late or never arrives | Keep `created` until repair | Waiting or late | Buyer paid. Credits still missing |
| Bad signature | Reject webhook | No new confirmation | No new credits |
| Worker sees conflicting evidence, any refund or a refund list still unreadable after retries | Alert owner | No change | Worker adds and removes nothing |
| Owner confirms a blocked purchase after review | Record one purchase or investigate a conflict | Paid on next read if successful | No new charge. Debit only for a refund stored before the purchase |
| Read fails, finds nothing or shows pending, failed or expired | Keep row for later evidence | No change | No new charge or credits |
| First valid success, including late success | `paid` | Paid on next read | One pack price already paid. Add one pack |
| Ledger transaction fails | Roll back. Retry the check | Prior status | No additional charge or partial write |
| Duplicate delivery or concurrent check | Keep first purchase | No change | No additional charge or credits |
| Account deletion after commit | Clear ownership | No account access | Private review |
| Buyer selects Buy again | New UUID and independent order | New checkout if create succeeds | Check each order independently |

Checkout uses the session from the 201 reply (`P/payments.routes.ts:24-26`, `W/hooks/use-payments.ts:16-27`).
The web disables Buy during the mutation (`W/components/pack-list.tsx:21-29`). Closing without details stops this checkout flow (`W/containers/buy-credits-container.test.tsx:258-278`).
The web polls `created` every two seconds for about two minutes (`W/config/payments.ts:9-10`, `W/hooks/use-payments.ts:30-55`).

## Write before the call

1. Keep authentication, the payments flag and pack validation (`A/app.ts:67-102`, `P/payments.routes.ts:10-29`, `P/payments.schemas.ts:4-6`).
2. Generate one UUID per accepted request. Copy the server pack ID, credits and integer paise into the order. Treat every row as INR (`P/payments.config.ts:1-5`, `P/payments.service.ts:22-42`).
3. Extend `repo.insertOrder`. Keep `lockActiveAccount` and the deletion check inside its transaction.
   Insert the `created` row and the scheduled jobs below. Await commit before any provider call. See `P/payments.repo.ts:9-14` and `A/db/deleted-accounts.ts:11-29`.
4. Hold no database lock across network calls. Send the same UUID and price once via `PGCreateOrder`. Keep the 30 second deadline and no automatic retry.
   See `SDK:22931-22934,16570,6738-6786` and `P/payments.cashfree.ts:41-63`.
5. Require a session. Check ownership with `repo.findUserOrder` before the 201 (`P/payments.repo.ts:16-21`).
   On failure return an error without a session. Never store or log the session.
   Never reset status on a create reply or error. A webhook may already have changed it.
   A user retry starts step 1. Never reopen the earlier session.

## Reconcile with the existing worker

Register `reconcile_payment` beside `process_report`. Deploy the handler before any producer.
Schedule three jobs per real order at 15 minutes, 60 minutes and 24 hours after insertion.
Each job carries only `{orderId}` and a null job owner. Use `jobs.run_after` (`A/db/schema.ts:303-321`). A crash after commit cannot lose the schedule.

Use `PAYMENTS_ENABLED` to stop new orders (`P/payments.routes.ts:10-13,21-26`).
Continue worker reads for existing orders while both keys exist and `CASHFREE_STUB` is off.
Skip scheduling for stubs. If keys disappear or the stub activates, skip external calls and alert the owner (`A/config/env.ts:55-66,77-78`, `P/payments.service.ts:10-16`, `P/payments.cashfree.ts:15-29`).

Do not depend on a later scan of failed jobs. Retention clears errors after seven days.
Retention deletes done and failed jobs when their last update predates both this month and the 30-day cutoff (`A/modules/retention/retention.service.ts:33-34`, `A/modules/retention/retention.repo.ts:73-95`).

- `RUN_WORKER` starts the loop. It polls after five idle seconds and handles one job per tick.
  Sleep or busy reports delay checks (`A/index.ts:11`, `A/jobs/worker.ts:43-50,189-231`, `docs/DECISIONS.md:25-26`).
  Exempt this kind from Claude budget parking (`A/jobs/budget.ts:10-20`). Record no model spend.
- Keep claim checks, three attempts, 30 second retry delay and ten minute stale recovery. See `A/jobs/jobs.repo.ts:7-43,58-69` and `A/jobs/worker.ts:98-126,139-175`.
  Bound each GET to five seconds. Retry transport errors, 429, 5xx and unreadable replies for both payment and refund reads.
  Retry database errors too. Keep 429 retryable because the worker stops on 4xx AppErrors (`A/jobs/worker.ts:139-144`).
  Alert the owner privately after the last failed attempt. Include only the order ID and reason.
- Read the row again. Alert on a missing row. Never create one from a provider response.
  Extend the provider interface (`P/payments.provider.ts:15-22`). Use the existing client (`A/lib/cashfree.ts:1-3`, `P/payments.cashfree.ts:15-29`).
  Call `PGOrderFetchPayments(orderId, undefined, undefined, options)` for every status. This GET returns an array of PaymentEntity values (`SDK:23251-23254,17384-17398,17631-17637`).
  Inspect all attempts. Ignore failed attempts when another attempt succeeds.
  Collapse identical successes. If different payments qualify, prefer the existing purchase.
  Otherwise choose the smallest exact ID in lexical order. Credit once with the selected ID. Report the other payment IDs to the owner. Never add a second pack.
- Treat an apparent missing order as uncertain. Create may still run after our timeout. Empty results, pending attempts and provider expiry cannot disprove a later success.
  Keep later jobs unless the Cashfree create call fails. At the final check, finish silently for an empty list or only failed or abandoned attempts.
  These include `FAILED`, `USER_DROPPED` and `NOT_ATTEMPTED` (`SDK:7938-7947`). Alert on pending or conflicting evidence.
  Keep the row eligible for late webhooks. After the last check, the owner can queue another read.
- Before a worker purchase, call `PGOrderFetchRefunds(orderId, undefined, undefined, options)`. This GET returns a RefundEntity array (`SDK:23402-23405,17971-17985,18163`).
  Only a successful read with an empty array permits a purchase.
  Any entry, even pending or cancelled, blocks credit immediately. Alert the owner for review.
  If retries end without a readable list, withhold credit and alert the owner. Never call `recordRefund` from the worker.

### Keep admin numbers accurate

Exclude `reconcile_payment` from `findQueue`. Keep the existing statuses and creation time for other jobs (`A/modules/admin/admin.repo.ts:33,52-61`).
The API sleeps. On wake, `tick` calls `logAlerts` before `claimJob` (`docs/DECISIONS.md:26`, `A/jobs/worker.ts:189-195`).
Keep the 30 minute queue threshold for other jobs (`A/modules/admin/admin.service.ts:12,62-66`). Use the payment job's own alert after its last failed attempt.

Select the job kind for `getSpendSummary` (`A/modules/spend/spend.repo.ts:43-55`, `A/modules/spend/spend.service.ts:149-154,193-208,219-228`).
Count a read only when `kind = 'process_report'` and `status = 'done'`. Keep all actual costs.

## Worker checks and unchanged webhooks

Require the exact order UUID, `payment_status = SUCCESS` and `payment_currency = INR` on worker reads.
Require a finite numeric `payment_amount` equal to the stored paise divided by 100. Never round a mismatch into a match.
Ignore order totals, checkout messages and order status as proof.
PaymentEntity declares optional string IDs and currency, an optional numeric amount and an optional status enum (`SDK:7809-7821,7857-7881,7938-7949`). RefundEntity declares both `cf_payment_id` and `cf_refund_id` as optional strings (`SDK:9526-9538`).

Accept a nonempty string payment ID unchanged. Convert a numeric ID to text only if `Number.isSafeInteger` passes.
Otherwise alert the owner and skip credit. The worker never writes refund IDs.

Keep webhook handling unchanged. It verifies the signature and preserves numeric payment and refund IDs as raw text (`SDK:22213-22221`, `P/payments.cashfree.ts:66-85`). Bad signatures get 400.
The refund webhook uses `repo.recordRefund` (`P/payments.service.ts:71-74`).

### Why a replay cannot add a second purchase

The worker, webhook and proposed operator command call `repo.recordPurchase` with the payment ID and stored pack.
Both ledger methods lock the order first. Only successful inserts update status (`P/payments.repo.ts:35-91`).
`credits_ledger_one_purchase_per_order_idx` permits one purchase per order even with different payment IDs.
`credits_ledger_payment_ref_unique` covers both reasons across orders.
`payment_orders_provider_payment_id_unique` also protects the payment ID (`A/db/migrations/0013_payment_orders.sql:8-19`, `A/db/migrations/0014_one_purchase_per_order.sql:1`).
The shared reference constraint prevents a second debit for the same refund ID.

`recordPurchase` returns false for a missing row or any ledger conflict (`P/payments.repo.ts:45-60`).
Read the ledger again by order ID and reason `purchase`. An existing purchase prevents any further credit.
If none exists, alert the owner. Never invent a replacement key.

### Owner review for blocked orders

Propose `payments:record-purchase <orderId> <paymentId>` for refund entries, unsafe numeric IDs and suspected collisions.
Review the order, payments, refunds and prior credits in the dashboard and local ledger. Confirm the buyer still qualifies for the pack.
Copy the exact dashboard payment ID as text. Never convert it to a number.
Load the local row. Fetch that payment again with `PGOrderFetchPayment(orderId, paymentId)` (`SDK:23227-23230,17313-17330,17613`).
Use the dashboard text as the key. Stop on any verifiable ID mismatch.
Require the same order UUID, `SUCCESS`, INR and full amount. Stop if the read fails or any check fails.
Skip only the refund guard. Call `repo.recordPurchase(order, paymentId)`. The purchase index blocks a late webhook.
Investigate any false result manually. Never substitute another ID. The command debits only for a refund that MediWise stored before the purchase. The owner decides any other refund debit.

### Deletion and export

Deletion locks the account, clears order owners, then clears ledger owners. It records deletion before removing sign-in.
If an order has a refund but no purchase, the refund note keeps only the amount in paise.
The row has no account ID and the note has no payment ID. A later purchase applies that amount.
Deletion clears all other ledger notes.
See `A/modules/me/me.service.ts:42-47`, `A/modules/me/me.repo.ts:93-124,144-149,165-176` and `A/db/migrations/0035_unlink_deleted_accounts.sql:1-12`.
Keep order-only jobs. Both ledger methods use the owner from the locked row (`P/payments.repo.ts:130-195,198-228`).
If deletion wins, record the financial event with null owner. If the writer wins, deletion clears its link.
Never restore the owner. Refer any payment for a deleted account to Yash for private review.
The owner export includes even unsuccessful local attempts. Keep its fields unchanged and exclude jobs and sessions (`A/modules/me/me.routes.ts:30-32`, `A/modules/me/me.repo.ts:253-280,356-370`).

## Migration SQL | NEEDS APPROVAL OF YASH

No schema migration. Keep `created` for local intent. Purchase writes `paid`. Refund writes `refunded` (`P/payments.repo.ts:60-90`).
Drop proposed pending, failed and expired states. None changes eligibility.
Reuse UUID, owner, pack, price, credits, timestamps and provider ID. INR needs no column until currencies vary.
Jobs hold timing and attempts. Omit session, error, expiry, retry and idempotency columns. Keep existing indexes (`A/db/schema.ts:303-321,330-372`, `A/db/migrations/0013_payment_orders.sql:1-20`).

Optional data migration only. Bind one reviewed historical UUID as $1. Confirm the environment. Confirm that the order has no earlier repair.

```sql
INSERT INTO jobs (kind, payload, run_after)
SELECT 'reconcile_payment', jsonb_build_object('orderId', id), now()
FROM payment_orders
WHERE id = $1::uuid;
```

## Test plan

Use fake time, fake SDK replies and real test database races. Each case must fail if its guard disappears.

| Fault to inject | Required observation |
| --- | --- |
| Disable payments, delete account, forge price or submit unknown pack | No forbidden create. Server price wins |
| Fail each insert or lose commit acknowledgement | No create. Order and schedule commit together or neither commits |
| Pause create and inspect from another connection | Row and three jobs visible. No open order lock. Same UUID and amount |
| Crash before call, abort at 30 seconds, omit session, delete before 201 or lose 201 | No automatic second call or checkout. Checks survive |
| Deliver webhook before create returns, then fail create | No status regression. One purchase |
| Retry Buy | Distinct IDs. Check each order independently |
| Stop worker, restart under budget cap or race stale claims | Due checks resume safely. No model spend |
| Advance time from insertion | Checks become due only at 15 minutes, 60 minutes and 24 hours |
| Disable new orders with keys present and stub off | Worker continues checks for existing orders |
| Remove keys or enable stub | No external calls. Alert on pending real work. Stub orders schedule nothing |
| Wake after an hour with overdue and future payment jobs | Queue depth zero. No queue alert. Add a report waiting 31 minutes and expect depth one and an alert |
| Finish three checks and one report | One read globally and for the report owner. No reads for the checks. Costs stay accurate |
| Fail payment reads with 429, 500 or timeout or fail ledger commit | Bounded retries. Alert on exhaustion. Later schedule survives |
| Return missing, empty, failed or expired then success after last check | No early credit. Late webhook or owner check credits once |
| End with an empty list or only failed, dropped or unattempted payments | No alert or credit. Pending or conflicting evidence must alert |
| Drop webhook after payment. Put failure first in list | Check finds success. Fresh page shows updated balance |
| Send a webhook with a bad signature | Expect 400 and no ledger entry |
| Change worker status, currency or UUID. Vary the amount by a fraction of a paise | No worker purchase |
| Supply a string ID, safe integer, missing ID or unsafe numeric 9007199254740993 | Accept first two. Alert and skip last two |
| Race a webhook with a check, then replay with another payment ID | One purchase. Verify the ledger after false. Flag distinct successes |
| Reuse another order's payment ID or a refund reference | False with no purchase for this order triggers an alert |
| Fail refund reads with timeout, 429, 500, null or malformed data | Retry. An empty list on attempt three permits credit without alert. Three failures trigger review without credit |
| Return any refund entry | Block immediately and alert. Worker never debits |
| Review a blocked payment with a large dashboard ID, then send a late webhook | Fetch by exact text. One purchase, no debit. Reject wrong order, status, currency or amount. Investigate false results |
| Delete the account during reconciliation | Never restore the owner. Refer the payment for private review. Active owners see only their own rows |

## Open decisions for Yash

- **UNVERIFIED** Cashfree create idempotency, key lifetime and other payment paths. Keep one create per Buy and no automatic retry.
- **UNVERIFIED** missing-order response, visibility delay, expiry and finality. Keep late success eligible indefinitely.
- **UNVERIFIED** webhook retry limits. Keep independent checks.
- **UNVERIFIED** list completeness, refund visibility, ID stability, currency fields and SDK runtime types.
  Verify these in sandbox before activation. Include dashboard refund delivery. The prior check used a local signature (`docs/research/payments-go-live.md:18-28`).
- **UNVERIFIED** provider quotas and production settings. Confirm capacity for three checks per order.
  Review alerts daily. Keep new orders off until worker coverage and dashboard events pass.
- Approve continued worker reads for existing orders while payments are off. Recommend keeping keys available.
- Approve the operator command for reviewed purchases. Recommend requiring a fresh payment read and a separate decision for any debit.
- Approve historical orders individually. Assume one Cashfree environment per database. Exclude uncertain records and review payments after deletion privately.

### Rejected options

- Skip raw-token parsing and `transformResponse` in the worker. Alert on unsafe numeric payment IDs.
- A second queue or external scheduler adds infrastructure for three delayed reads.
- A new ledger or event store duplicates the existing transaction and uniqueness rules.
