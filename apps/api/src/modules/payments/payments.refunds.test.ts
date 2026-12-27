import { expect, test } from "vitest";
import { paymentRule, refundPaymentId } from "./payments.refunds.js";

test.each([
  { note: "19900", id: undefined },
  { note: "19900:P2", id: "P2" },
  { note: null, id: undefined },
])("the payment ID for refund note $note is $id", ({ note, id }) => {
  expect(refundPaymentId(note)).toBe(id);
});

const order = { amount: 19900, credits: 5 };
const purchase = { reason: "purchase", paymentRef: "P1", note: null, delta: 5 };
const refund = { reason: "refund", paymentRef: "R1", note: "19900", delta: 0 };

test.each([
  { notes: ["9950"], partialRefund: true, refundUnclear: false },
  { notes: ["9950:P1"], partialRefund: true, refundUnclear: true },
  { notes: ["19900:P1"], partialRefund: false, refundUnclear: false },
  { notes: ["9950:P1", "9950:P1"], partialRefund: false, refundUnclear: false },
  { notes: ["9950:P1", "9950:P2"], partialRefund: false, refundUnclear: true },
  { notes: ["19900:P1", "100:Pw"], partialRefund: false, refundUnclear: true },
])("refunds of $notes wait for a purchase", ({ notes, partialRefund, refundUnclear }) => {
  const rows = notes.map((note, index) => ({ ...refund, paymentRef: `R${index}`, note }));
  expect(paymentRule(order, rows)).toMatchObject({
    status: "refunded",
    partialRefund,
    refundUnclear,
    debit: 0,
    adjustments: [],
  });
});

test.each([
  { note: "9950:P1", debit: 3 },
  { note: "19900:P1", debit: 5 },
  { note: "9950", debit: 3 },
])("the first purchase applies the stored refund $note", ({ note, debit }) => {
  expect(paymentRule(order, [{ ...refund, note }, purchase], "P1")).toMatchObject({
    status: "refunded",
    partialRefund: debit === 3,
    refundUnclear: false,
    debit,
    adjustments: [{ reason: "refund", note: "0", delta: -debit }],
  });
});

test("a partial refund of the purchase takes priority over an unconfirmed payment", () => {
  const rows = [
    purchase,
    { ...refund, note: "9950:P2" },
    { ...refund, note: "9950:P1", paymentRef: "R2" },
  ];
  expect(paymentRule(order, rows)).toMatchObject({
    status: "refunded",
    partialRefund: true,
    refundUnclear: false,
    debit: 3,
  });
});

test("a success in the purchase note confirms a second payment", () => {
  const rows = [
    { ...purchase, note: '{"P2":19900}' },
    { ...refund, note: "9950:P2" },
    { ...refund, note: "29850", paymentRef: "R2" },
  ];
  expect(paymentRule(order, rows)).toMatchObject({
    status: "refunded",
    partialRefund: false,
    refundUnclear: false,
    debit: 5,
  });
});

test.each([
  { stored: null, note: "29900:P2" },
  { stored: '{"P2":19900}', note: "29900:P2" },
  { stored: '{"P2":9950}', note: "9950:P2" },
])("a purchase with $stored covers the named refund $note", ({ stored, note }) => {
  const rows = [
    { ...purchase, note: stored },
    { ...refund, note },
  ];
  expect(paymentRule(order, rows)).toMatchObject({ status: "paid", debit: 0 });
  const half = { ...refund, paymentRef: "R2", note: "9950:P1" };
  expect(paymentRule(order, [...rows, half])).toMatchObject(
    stored === '{"P2":9950}'
      ? { status: "paid", debit: 0 }
      : { status: "refunded", debit: 3, partialRefund: true },
  );
});

test.each([
  {
    name: "an amount-only refund applies to the purchase",
    refunds: [refund],
    successId: undefined,
    status: "refunded",
    debit: 5,
    purchaseNotes: [],
    adjustments: [],
  },
  {
    name: "a named refund on another payment keeps the pack",
    refunds: [{ ...refund, note: "19900:P2" }],
    successId: undefined,
    status: "paid",
    debit: 0,
    purchaseNotes: [],
    adjustments: [],
  },
  {
    name: "a missing amount preserves the earlier debit",
    refunds: [{ ...refund, note: null, delta: -3 }],
    successId: undefined,
    status: "refunded",
    debit: 0,
    purchaseNotes: [],
    adjustments: [],
  },
  {
    name: "a named refund after a cleared amount reports a refund without a purchase status write",
    refunds: [
      { ...refund, note: null },
      { ...refund, paymentRef: "R2", note: "19900:P2" },
    ],
    successId: undefined,
    status: "refunded",
    debit: 0,
    purchaseNotes: [],
    adjustments: [],
  },
  {
    name: "the first purchase restores five credits after another payment was refunded",
    refunds: [{ ...refund, note: "19900:P2", delta: -5 }],
    successId: "P1",
    status: "paid",
    debit: -5,
    purchaseNotes: [],
    adjustments: [{ reason: "refund", note: "0", delta: 5 }],
  },
  {
    name: "another success records the price and restores a half refund",
    refunds: [{ ...refund, note: "9950:P1", delta: -3 }],
    successId: "P2",
    status: "paid",
    debit: -3,
    purchaseNotes: ['{"P2":19900}'],
    adjustments: [{ reason: "refund", note: "0", delta: 3 }],
  },
  {
    name: "a ₹1 refund on an unconfirmed payment leaves the total unclear",
    refundUnclear: true,
    refunds: [
      { ...refund, note: "100:Pw" },
      { ...refund, paymentRef: "R2", note: "19900:P1" },
    ],
    successId: undefined,
    status: "refunded",
    debit: 5,
    purchaseNotes: [],
    adjustments: [],
  },
])("$name", (scenario) => {
  const { refunds, successId, status, debit, purchaseNotes, adjustments } = scenario;
  expect(paymentRule(order, [purchase, ...refunds], successId)).toEqual({
    purchase,
    status,
    statusWrites: refunds.some((row) => row.note === null) ? [] : [status],
    partialRefund: false,
    refundUnclear: scenario.refundUnclear ?? false,
    debit,
    purchaseNotes,
    adjustments,
  });
});
