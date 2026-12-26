import { beforeEach, expect, test, vi } from "vitest";
import { handleWebhook } from "./payments.service.js";

const refunds = vi.hoisted(() => new Map<string, { amount: number; debit: number }>());

vi.mock("./payments.cashfree.js", () => ({
  cashfreeProvider: {
    verifyWebhook: async () => true,
    parseEvent: (body: string) => JSON.parse(body),
  },
}));

vi.mock("./payments.repo.js", () => ({
  findOrderById: async () => ({ id: "one", credits: 5, amount: 19900 }),
  recordRefund: async (
    _order: unknown,
    refundId: string,
    amount: number,
    creditsOwed?: (totalPaise: number) => number,
  ) => {
    if (refunds.has(refundId)) return undefined;
    let total = amount;
    let debited = 0;
    for (const row of refunds.values()) {
      total += row.amount;
      debited += row.debit;
    }
    const debit = creditsOwed ? Math.max(0, creditsOwed(total) - debited) : amount;
    refunds.set(refundId, { amount, debit });
    return debit;
  },
}));

beforeEach(() => refunds.clear());

async function refund(amount: number, refundId = String(refunds.size)) {
  const body = JSON.stringify({ kind: "refunded", orderId: "one", refundId, amount });
  await handleWebhook(body, () => undefined);
}

function totalDebited() {
  return [...refunds.values()].reduce((sum, row) => sum + row.debit, 0);
}

test("two half refunds debit three credits and then two", async () => {
  await refund(9950);
  await refund(9950);
  expect([...refunds.values()].map((row) => row.debit)).toEqual([3, 2]);
  expect([...refunds.values()].map((row) => row.amount)).toEqual([9950, 9950]);
});

test("eleven small refunds that cover the full price debit all five credits", async () => {
  for (let i = 0; i < 10; i++) await refund(1800);
  await refund(1900);
  expect(refunds.size).toBe(11);
  expect(totalDebited()).toBe(5);
});

test("a repeated notification does not count its amount toward the next refund", async () => {
  await refund(1800, "first");
  await refund(1800, "first");
  await refund(100, "second");
  expect(refunds.size).toBe(2);
  expect(totalDebited()).toBe(0);
});

test.each([
  [1800, 1900],
  [1900, 1800],
])("refunds of %i and %i paise debit one credit in either order", async (first, second) => {
  await refund(first);
  await refund(second);
  expect(totalDebited()).toBe(1);
});

test("one full refund debits five credits", async () => {
  await refund(19900);
  expect(totalDebited()).toBe(5);
});

test("a refund beyond the full price cannot debit more than the pack contains", async () => {
  await refund(9950);
  await refund(19900);
  expect(totalDebited()).toBe(5);
});
