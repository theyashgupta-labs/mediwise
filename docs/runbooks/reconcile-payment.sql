/* This requires the word of Yash for one order at a time.
   Confirm the environment and exclude prior compensation.
   In the Supabase SQL editor, replace $1 with the order UUID in single quotes.
   Expect exactly one inserted row. */
INSERT INTO jobs (kind, payload, run_after)
SELECT 'reconcile_payment', jsonb_build_object('orderId', id), now()
FROM payment_orders
WHERE id = $1::uuid
RETURNING id;
