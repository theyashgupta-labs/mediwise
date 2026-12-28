type LedgerRow = {
  reason: string;
  paymentRef: string | null;
  note: string | null;
  delta: number;
};

export function refundPaymentId(note: string | null) {
  if (!note) return undefined;
  const separator = note.indexOf(":");
  return separator < 0 ? undefined : note.slice(separator + 1) || undefined;
}

export function paymentRule(
  order: { amount: number; credits: number },
  rows: LedgerRow[],
  successId?: string,
  creditsOwed = (paise: number) =>
    Math.min(order.credits, Math.round((order.credits * paise) / order.amount)),
) {
  const purchase = rows.find((row) => row.reason === "purchase");
  const extras: Record<string, number> = purchase?.note ? JSON.parse(purchase.note) : {};
  const covered = new Map(Object.entries(extras));
  const purchaseNotes: string[] = [];
  if (
    purchase &&
    successId &&
    successId !== purchase.paymentRef &&
    covered.get(successId) !== order.amount
  ) {
    covered.set(successId, order.amount);
    purchaseNotes.push(JSON.stringify(Object.fromEntries(covered)));
  }
  const byPayment = new Map<string, number>();
  let total = 0;
  let debited = 0;
  let missing = false;
  let hasRefund = false;
  for (const row of rows) {
    if (row.reason !== "refund") continue;
    hasRefund = true;
    if (row.note === null) missing = true;
    const paise = Number(row.note?.split(":", 1)[0] ?? 0);
    total += paise;
    debited -= row.delta;
    const id = refundPaymentId(row.note);
    if (id && id !== purchase?.paymentRef) {
      byPayment.set(id, (byPayment.get(id) ?? 0) + paise);
    }
  }
  let hasUnconfirmedRefund = false;
  for (const [id, paise] of byPayment) {
    if (!covered.has(id) && paise !== order.amount) hasUnconfirmedRefund = true;
    if (!purchase) continue;
    const stored = covered.get(id) ?? 0;
    covered.set(id, stored >= order.amount ? Math.max(stored, paise) : stored + paise);
  }
  const extra = [...covered.values()].reduce((sum, value) => sum + value, 0);
  const owed = creditsOwed(Math.max(0, total - extra));
  const status: "paid" | "refunded" =
    !hasRefund || (!missing && extra > 0 && total <= extra) ? "paid" : "refunded";
  const partialRefund = status === "refunded" && !missing && total < order.amount + extra;
  const doubt =
    hasUnconfirmedRefund ||
    total > order.amount + extra ||
    Object.values(extras).some((paise) => paise < order.amount) ||
    (missing && (extra > 0 || total > 0 || debited !== order.credits));
  const refundUnclear = status === "refunded" && doubt && (!purchase || !partialRefund);
  const debit = !purchase ? 0 : missing ? Math.max(0, owed - debited) : owed - debited;
  const adjustments =
    successId && debit !== 0 ? [{ reason: "refund" as const, note: "0", delta: -debit }] : [];
  return {
    purchase,
    purchaseNotes,
    adjustments,
    debit,
    status,
    statusWrites: missing ? [] : [status],
    partialRefund,
    refundUnclear,
  } as const;
}
