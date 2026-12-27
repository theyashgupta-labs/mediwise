import { expect, test, vi } from "vitest";
import { log } from "../middleware/logger.js";
import { failReconcilePayment, handleReconcilePayment } from "./reconcile-payment.job.js";

test("an invalid order ID cannot reach a payment read", async () => {
  await expect(handleReconcilePayment({ orderId: "invalid" }, new Date())).rejects.toThrow();
});

test("exhaustion reports only the order and a fixed reason", async () => {
  const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
  try {
    const orderId = "6f1c2d3e-4b5a-4c6d-8e7f-901234567890";
    await failReconcilePayment({ orderId, other: "private" });
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      `alert kind=reconcile_payment order=${orderId} reason=attempts_exhausted`,
    );
  } finally {
    warn.mockRestore();
  }
});
