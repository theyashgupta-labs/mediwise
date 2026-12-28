/* Read only. Safe to run in the Supabase SQL editor.
   Run before payments go live. */
SELECT
  count(*) AS orders,
  coalesce(sum(-net_credits), 0) AS credits_taken,
  count(*) FILTER (WHERE user_id IS NOT NULL) AS orders_with_account,
  count(*) FILTER (WHERE user_id IS NULL) AS orders_without_account
FROM (
  SELECT po.user_id, sum(cl.delta) AS net_credits
  FROM payment_orders AS po
  JOIN credits_ledger AS cl ON cl.payment_order_id = po.id
  GROUP BY po.id, po.user_id
  HAVING count(*) FILTER (WHERE cl.reason = 'purchase') = 0
    AND sum(cl.delta) < 0
) AS debited_orders;
