# Production runbook

Set the [production API URL](DEPLOY.md#smoke-test) without a final slash.

`API_URL=https://mediwise-api-ij2v.onrender.com`

Use the `ADMIN_USER_ID` account for `/admin`.
Do not share your screen when you inspect settings, tokens or logs.
Never include secrets, signed URLs or user data in incident reports.
For unexpected access, follow the [breach procedure](runbooks/breach.md).
[Security](../SECURITY.md#report-a-vulnerability) gives a public contact for security reports.

GitHub emails the maintainer when Keep-alive fails.
GitHub can delay a scheduled run by several hours.
Worker alerts appear in the Render logs.
The paging service, page recipients, incident channel and other automatic alerts are UNKNOWN.
Response and recovery targets are UNKNOWN.
The retention period for Render logs is UNKNOWN.

### Supabase recovery

Read the Supabase logs on the same day. The Free plan keeps logs for 1 day.

1. Open Supabase → `mediwise-prod`.
2. If the project paused, restore it.
3. After a restore, ask the owner to redeploy `mediwise-api` and `mediwise-cms`.
4. After both deploys, follow the [Keep-alive verification steps](DEPLOY.md#keep-the-free-projects-awake).

## The API does not answer

### How to see it

`GET /health` normally returns HTTP 200 with `status` equal to `ok`.
A live deploy can sleep.

### First 3 checks

1. Open Render → `mediwise-api` → Deploys.
2. If you already sent a wake request, skip this step. Otherwise, run `curl -q -i -m 120 "$API_URL/health"` once.
3. Open Render → `mediwise-api` → Logs.

### Safe action

Never repeat the [wake request](DEPLOY.md#health-check-rule).

- If Render suspended the service, tell the owner. The workspace may have used all 750 free hours this month.
- Search for `api listening on` after the last deploy or wake request. Ignore earlier lines. If no new line exists, read the last error. An invalid or missing required variable prevents startup.
- For HTTP 429 with `x-render-routing: hibernate-rate-limited` or for `cf-mitigated: challenge`, follow [Render recovery](DEPLOY.md#render-refuses-to-wake-the-api).
- For a timeout, find the cause in the logs. If the logs show no cause, follow [Render recovery](DEPLOY.md#render-refuses-to-wake-the-api).
- Select “Deploy latest commit” only if the latest commit is the live commit.

### Never do without the owner

Do not deploy a different commit.

## A deploy stays in progress for more than 5 minutes

### How to see it

The Render deploy does not reach `Live` within 5 minutes.
The usual duration of an API deploy is UNKNOWN.
A web deploy can wait for another deploy.

### First 3 checks

1. Open Render → `mediwise-api` → Deploys.
2. Open Render → `mediwise-api` → Logs.
3. Open GitHub → Actions → `deploy-web` → the current run.

### Safe action

The earlier API deploy stays live until `/health` returns HTTP 200 for the new deploy.
Search for `api listening on` after the start time of the new deploy. Ignore earlier lines. If no new line exists, read the last error. If a new line exists, check the logs for `/health` errors. Report any failure to the owner.
A missing or invalid required variable prevents startup.
Remove private data from the last error line. Send the line to the owner.

After `api listening on`, the new instance logs `alive uptime=` each 30 seconds for 15 minutes. In the Render logs, select only the new instance.

- If the `alive` lines continue and there is no `GET /health` line, no health check got to the app. Tell the owner.
- If the `alive` lines stop or come late, the process stopped, had too little CPU or lost its logs. Send the last lines to the owner.

For the web, read the result of the [`check` job](DEPLOY.md#deploy-the-web).
If the job is in progress, wait. A wait of 5 minutes alone does not indicate failure. If the job failed, the web does not deploy. Send the name of the failed step to the owner.

### Never do without the owner

Do not cancel the deploy or start another deploy.

## Reads fail (/health/reads)

### How to see it

Keep-alive checks `GET /health/reads` twice a day.
Read the text after `API reads:` in the GitHub Actions summary.
The summary shows `HTTP 503` without the cause. In the API response, `Report reads need attention` means an abandoned read or a database query error. For another HTTP error or HTTP 503 without this title, use [API recovery](#the-api-does-not-answer).
For `Request timed out`, `Render refused the wake`, `Cloudflare challenge page` or `No answer`, use [API recovery](#the-api-does-not-answer).

### First 3 checks

1. Open Render → `mediwise-api` → Deploys.
2. Skip this step after a timeout, a refused wake request or a Cloudflare challenge. Otherwise, run `curl -q -i -m 120 "$API_URL/health/reads"` once. This request can wake the API.
3. Open Render → `mediwise-api` → Logs.

### Safe action

For `Read health check failed`, follow [Supabase recovery](#supabase-recovery).
Open Supabase → `mediwise-prod` → Logs → Logs Explorer → Postgres.

`alert kind=abandoned reports=<count> ids=` means the latest job failed.
The report remains queued, processing or paused.
Give the report IDs to the owner privately.
Ask the owner to follow the [held credit procedure](DEPLOY.md#return-a-held-credit).

The worker checks every 15 minutes while the API is awake.
Each API process keeps database results for 5 minutes, including HTTP 503 for abandoned reads.

### Never do without the owner

Do not release a credit or retry a read.

## Several report reads fail

The worker logs `alert kind=failed_reads failed=<n> total=<m>` when at least 5 reads fail in 30 minutes.
It checks every 15 minutes while the API is awake. The worker sleeps with the API.

The worker counts only `process_report` jobs.
`failed` counts jobs with status `failed`. `total` counts jobs with status `done` or `failed`.
Both counts use the job's last update time (`updatedAt`) in the past 30 minutes.
When a user deletes a report, profile or account, an unfinished job can close as `done` or `failed`.
It keeps its earlier `updatedAt`, so both counts are approximate.

A user's damaged file also counts as a failed read.
Check the labels in `/admin` → Failed reads.
In Render → `mediwise-api` → Logs, search for `kind=process_report` with `status=failed` or `status=abandoned`.
For `status=abandoned`, see [Reads fail](#reads-fail-healthreads) for the `alert kind=abandoned` instructions.

## The worker stops, or jobs stay paused (monthly cap or hard stop)

### How to see it

- `worker tick failed:` means a worker step failed. Read the error.
- `alert kind=queue` means an unfinished job is more than 30 minutes old. This includes paused jobs.
- `alert kind=spend` starts at 80% of the monthly cap.
- The report can show “Paused” when spending reaches the monthly cap or the owner activates the hard stop.

### First 3 checks

1. Open Render → `mediwise-api` → Logs.
2. Prepare `ADMIN_TOKEN` with [steps 1 to 7 only](DEPLOY.md#return-a-held-credit). Run `curl -q -fsS -H "Authorization: Bearer $ADMIN_TOKEN" "$API_URL/admin/spend" | jq '{costCents, capCents, hardStop}'`.
3. In Supabase → `mediwise-prod` → SQL Editor, run `SELECT status, count(*) FROM jobs WHERE kind = 'process_report' GROUP BY status`.

### Safe action

During a deploy, the new instance can log `worker started` before the old instance logs `worker stopped`.
The worker sleeps with the API. When the API wakes, it starts the worker if `RUN_WORKER` permits it.
Check `RUN_WORKER` in Render → `mediwise-api` → Environment.
The worker can claim an interrupted `running` job more than 10 minutes after its last update.

For `paused_budget`, check `hardStop` first.
If `hardStop` is `true`, the worker pauses queued reads and automatic retries even below the monthly cap.
The hard stop does not produce a `spend over cap` log line.
To resume, the owner sets `CLAUDE_HARD_STOP` to `false` in Render and the service restarts.

If `hardStop` is `false`, compare `costCents` with `capCents`. Search the logs for `spend over cap`.
The total starts again each calendar month.
The owner can raise `CLAUDE_MONTHLY_CAP_CENTS`. The owner must then restart the service.
The worker resumes jobs when the API is awake, the hard stop is off and spending is below the cap.

For user report reads, the worker checks each call and retry using estimated input and maximum output.
The limits are 200 cents in 24 hours and 400 cents in 30 days per user.
Unless the estimate is too low, the worker blocks any call that would reach either limit.
The check includes concurrent calls in the same job but cannot see calls in progress outside that job.
The worker can refuse a read after Claude charges for earlier calls.

1. Before the first classification, the worker checks for saved page classes or prior job usage.
   If neither exists, it estimates classification for the first file and adds a lab estimate.
   It estimates extraction without lab pages and mapping without a test list.
   It includes only the maximum output for the narrative and findings.
2. After classification, the worker checks again if any study, lab extraction or lab mapping remains incomplete.
   It includes only the most expensive remaining study call.
   If the report has lab pages, the worker also estimates the remaining lab work.
   It uses the actual lab pages for any missing extraction.
   It includes missing mapping if extraction is incomplete or the extracted tests need mapping.
   It includes the maximum output for any missing narrative and always includes the maximum output for findings.

If a classification or study batch would reach a limit, the worker tries one file at a time.

Assistant answers, Hindi translations, episode summaries and year review intros check only costs already counted toward the 400-cent limit.
These calls can exceed that limit.

The Claude SDK does not resend requests after HTTP 408, 500, 502, 503, 504 or 524.
It also skips retries if the connection fails after it sends the request.
It can resend requests after HTTP 429 and 529.

After HTTP 500, 502 or 503, report jobs retry only narrative and findings calls.
For these errors, all calls outside report jobs qualify, including assistant answers, translations, summaries, intros and script re-reads.
Each eligible call gets one retry after 1 second. Both attempts count toward the applicable spending limits.

The API removes the saved estimate when the call finishes.
If a crash interrupts the call, the estimate counts from 9 minutes after the call started.
If the API cannot delete the estimate, it counts from 9 minutes in addition to the recorded cost.

If a required call would reach either limit, the read fails without a pause.
The admin page shows “Daily read limit reached” or “30-day read limit reached”.
At the 30-day limit, new uploads and user retries return HTTP 429.
If the hard stop is active, both return HTTP 503 instead.
At the 30-day limit, a new question pack returns HTTP 503 and costs no credit.
A repeat request for an existing purchase returns the current balance.

Each upload can contain up to 100 pages. Each photo counts as one page.
Larger uploads and user retries return HTTP 422.
The worker also checks queued reports before a new read. It retries temporary page count failures.
The worker skips the count if the job already has a read result or records show that Claude already did paid work.
If the count exceeds 100 pages, the worker fails the read and returns the credit.
The admin page shows “Report exceeds 100 pages”.
Home and the report page ask for a smaller upload and hide Retry.
About one hour later, the cleanup of unchecked files replaces this message with its own message. Retry stays hidden.
If upload confirmation fails with a network error or HTTP 5xx, the web app sends the confirmation once more.
For study pages over 30,000 characters, the worker reduces runs of three or more spaces to two.
If any page still exceeds 30,000 characters, the worker stops before Claude reads any studies.
Operator retries and script re-reads have no page limit and do not count toward either user spending limit.
The hard stop and the global monthly cap still apply.
If the owner requests a Hindi translation after a re-read, its cost counts toward both of the owner's spending limits.

### Never do without the owner

Do not raise the cap, change `RUN_WORKER` or edit jobs.

## A paid call (Claude or other paid provider) fails for all users

### How to see it

Users report failures across accounts. Failed reads shows one of these labels for several reads:

- “Claude refused the API key or its access”
- “Claude billing or usage limit problem”
- “Claude put the organization on hold”
- “Upstream or network error”
- “Unexpected error”

The first three labels name Claude. The last two labels do not identify the provider.
For an organization hold, open the Claude Console. Follow the instructions in the hold notice.
The stored job error includes `appeal_url` when Anthropic sends one.

Failed reads lists the 50 newest failed reads and the 50 newest completed reports with a failed step.
The list shows the newest reports first.

- “Narrative step failed” means the narrative call failed or produced no valid text after a retry.
  The list shows this label only when the engine matched at least one marker.
- “Findings step failed” means the initial findings request or its retry failed. The report can still show fallback text.

The report status stays `done` in both cases. The admin page offers no Re-read action for these reports.
The findings label comes from the latest `process_report` job.
A re-read with `db:reread-reports` does not change this label. Read the script log for findings errors.
Cleanup deletes completed jobs after 30 days, once their month ends. A job that records which files of its report were already paid stays while that report exists.
The findings label disappears with the job. A narrative failure stays on the report.

### First 3 checks

1. Open the production web app → `/admin` → Failed reads.
2. Open Render → `mediwise-api` → Logs.
3. Open Render → `mediwise-api` → Environment. Check `CLAUDE_HARD_STOP` and the presence of `ANTHROPIC_API_KEY`.

### Safe action

Search for `kind=process_report` with `status=retry` or `status=failed`.
Read the text after `error=`. Compare failure times with Anthropic Console → Usage.
The dashboard for provider outages is UNKNOWN.

For HTTP 503, read the response before you decide that Claude caused the error.
A failed PDF download or page count returns HTTP 503.
At the user's 30-day limit, new questions that need Claude return HTTP 503.
The assistant can still deliver a matching answer that it wrote earlier.
If the stored question count has reached the daily limit, the assistant can save a kept answer. It checks the balance at save time and uses a question only if one remains and the answer is not prepaid.
Below the daily limit, the following checks apply.
At a spending limit, this delivery uses no question. The usual question balance check still applies.
At the failure limit, the assistant returns HTTP 503 even for an answer that it kept after a failed save.
A failed daily count or budget lookup still returns an error.
With `CLAUDE_HARD_STOP` active, new uploads return “We do not accept new reports at the moment. Try again later.”
The API also returns 503 for manual retries and new Hindi translations.
For a new question pack, `POST /me/question-packs` returns 503 without using a credit.
The same rule applies at the global monthly cap and the user's 30-day limit.
During the hard stop or at the global monthly cap, the credits page says that report reads are paused.
Users can still buy credits.
If the user retries a paid request, the API still returns 201.
If the user has questions left, the API also returns 201.
The assistant gives fixed emergency and treatment replies only when the question matches the fixed word check.
Other new questions that pass the access and rate limit checks return 503, even if the profile has no finished report.
The message includes emergency numbers.
The engine supplies new episode summaries and year review intros. Stored text stays available.
The worker pauses queued reads and automatic retries.
The monthly cap, the user's 30-day limit or the hourly failure limit can also block new Hindi translations.

### Never do without the owner

The owner can activate [`CLAUDE_HARD_STOP`](DEPLOY.md#api-render-service-environment) to stop new Claude calls.
Do not replace keys, change limits or select “Re-read”. A manual retry uses a report credit.

## A buyer cannot start a payment

Each limit applies to one buyer. Match the message to the limit.

| Limit                                             | Message                                                                                       | Longest wait |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------ |
| 5 orders without payment confirmation in 24 hours | We have no payment confirmation for 5 of your orders from the last 24 hours. Try again later. | 24 hours     |
| 10 orders of any status in 1 hour                 | You started 10 orders in one hour. Try again later.                                           | 1 hour       |

If Cashfree fails to create an order, the attempt counts toward the hourly limit and uses no unpaid slot.
MediWise skips scheduled payment checks for that order.
To find these attempts, search the logs for `payment order create failed`.

Support must not change order rows or credits.
If the buyer paid, follow [A payment webhook fails](#a-payment-webhook-fails).

A blocked Cashfree script shows “The payment window did not open. Try again.”
This attempt creates no order. Ask the buyer to allow the script.

## A payment webhook fails

### How to see it

If the order status remains `created` for about 2 minutes, the app shows this message.
“Your bank did not confirm the payment yet. Your credits show here when it does.”

An invalid signature causes HTTP 400.
`render.yaml` disables payments by default. The current production setting is UNKNOWN.
HTTP 404 is correct when `PAYMENTS_ENABLED` disables payments.

### First 3 checks

1. Open Cashfree Merchant Dashboard → Transactions.
2. Open Cashfree Merchant Dashboard → Developers → Webhooks.
3. Open Render → `mediwise-api` → Logs.

### Safe action

Search for `POST /payments/webhook`.
Check for `webhook event=`. `orderPaise=none` shows an unknown order.
Another `orderPaise` value shows a wrong payment amount.
If this message appears, give the order ID to the owner privately.
Check for `payment credited`, `refund debited` or `refund restored`.
For `payment credited`, `credits` shows the net change. A full refund of that payment before purchase gives `credits=0`.

Do not grant credits manually for a Cashfree order.
Checks run after 15 minutes, 60 minutes and 24 hours, or when the API next wakes.
If Cashfree fails to create the order, MediWise skips all scheduled checks for that order.
Follow step 3 below for a manual check of that order.
Keep the worker and Cashfree keys active during a payment pause.
Review `alert kind=reconcile_payment` in the private API logs each day.
A check also adds the purchase when each refund names a payment and a successful payment has no refund.

1. Compare the order, payment attempts and refunds in Cashfree with the order and credit history in the same environment.
2. Send the order ID privately to Yash for a missing order, deleted account, prior compensation or conflicting records.
3. For another check, get approval from Yash for one order. Bind its UUID to `$1` in [the single-order query](runbooks/reconcile-payment.sql).
4. For a blocked purchase, Yash must confirm that the buyer qualifies for the pack after all refunds.
   Yash must also confirm in Cashfree that the specific payment ID you will use has no refund.
   Use the API environment for the order. Verify `DATABASE_URL` and `CASHFREE_ENV` in `apps/api/.env`.
   Use the matching `CASHFREE_APP_ID` and `CASHFREE_SECRET_KEY`. Set `CASHFREE_STUB=false`.
   Copy the exact payment ID as text from Cashfree. In `apps/api`, run `pnpm payments:record-purchase <orderId> <paymentId>`.
   The command verifies the payment again and skips the refund check.
   It can add a purchase or restore credits on an existing purchase.
   Account deletion removes the payment ID from a stored refund that waits for its purchase.
   When the command adds a purchase, it also removes the credits of a stored refund that names no payment. A refund of a different payment removes no credits.
5. Check for `source=operator` and verify the ledger. If the command fails, investigate the original reference. Never substitute another ID.

After a pause, complete the private payment review with Yash.

If only refunds fail, compare the registered events with the [Cashfree checklist](DEPLOY.md#payments-go-live-checklist).
`PAYMENTS_WEBHOOK_URL` sends payment events only.

### Never do without the owner

Do not repeat a payment, issue a refund or change credits.

## Sign-in fails

### How to see it

- “Google sign-in is not available yet. Use your email and password.” indicates that Google sign-in is off.
- “We sent too many emails. Wait one hour. Then try again.” indicates the Supabase email limit.
- HTTP 401 on `GET /me` can indicate an invalid session. If all users receive HTTP 401, follow [Supabase recovery](#supabase-recovery).

### First 3 checks

1. Open Supabase → `mediwise-prod` → Logs → Logs Explorer → Auth.
2. Open Supabase → `mediwise-prod` → Authentication → URL Configuration.
3. Open Render → `mediwise-api` → Logs.

### Safe action

For HTTP 503, read the response. If it says “We cannot check your session. Try again later.”, search the logs for `Account deletion lookup failed`.
Follow [Supabase recovery](#supabase-recovery).
Compare redirect URLs with the [Google sign-in settings](DEPLOY.md#google-sign-in).
For missing messages, check the [email limits](DEPLOY.md#auth-email).

### Never do without the owner

Do not change redirect URLs, signing keys or user accounts.

## Storage fails

### How to see it

If Storage rejects a file, the app shows `<file> did not upload`.
For a network error, it shows `<file> did not upload. Check your connection.`
The error can affect only one user.

### First 3 checks

1. Open Supabase → `mediwise-prod` → Logs → Logs Explorer → Storage.
2. Open Render → `mediwise-api` → Logs.
3. Open GitHub → Actions → Keep-alive → the latest run summary.

### Safe action

Check the `mediwise-prod` result. The workflow checks the bucket list only.
Follow [Supabase recovery](#supabase-recovery).
For `storage deletion queue failed`, check the Postgres logs in Logs Explorer.
For `storage deletion failed count=`, wait for the next [hourly sweep](DEPLOY.md#storage-deletions).
The queue retains paths after a failure. The worker runs only while the API is awake.

### Never do without the owner

Do not delete files or clear the queue. Keep the `reports` bucket private.

## A bad release must be rolled back

### How to see it

The first errors start at the time of a new deploy.

### First 3 checks

1. Open Render → `mediwise-api` → Events.
2. Open Cloudflare Pages → `mediwise` → Deployments.
3. Open GitHub → Actions → `deploy-web` → the latest production run.

### Safe action

Identify the last good production deploy for the affected service.
Check that the earlier API supports the current database schema.
Replace `<commit>` with the proposed API commit.
Run `git log <commit> | grep "^commit e8e3c975"`.
If the command shows no MEDI-166 merge, do not use that commit.

After owner approval, follow the [rollback procedure](DEPLOY.md#roll-back).
The effect of a Render rollback on automatic deploys is UNKNOWN.
After a web rollback, do not publish in the CMS or merge web changes until `main` contains the fix.

### Never do without the owner

Do not reverse a migration. An API rollback leaves the database schema unchanged.
After field encryption starts, never deploy an API version from before MEDI-166.
When the owner deploys the newer API again, the owner must repeat [step 3 for migration 0035](DEPLOY.md#unlinked-billing-records-0035).

## Unknown, for the owner

1. Which service sends incident pages?
2. Who receives incident pages?
3. Which channel connects the operator to the owner during an incident?
4. What are the response and recovery targets?
5. How long does Render keep the logs?
6. Which other automatic alerts operate in production?
7. Which dashboard shows incidents at each paid provider?
8. Are payments active in production now?
9. Does a Render rollback disable automatic deploys?
10. How long does an API deploy usually take?
