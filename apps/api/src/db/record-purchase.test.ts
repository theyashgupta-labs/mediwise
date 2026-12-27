import { afterEach, expect, test, vi } from "vitest";
import { log } from "../middleware/logger.js";
import { PaymentFailure, recordReviewedPurchase } from "../modules/payments/index.js";

vi.mock("../modules/payments/index.js", async (original) => ({
  ...(await original<typeof import("../modules/payments/index.js")>()),
  recordReviewedPurchase: vi.fn(),
}));
vi.mock("../middleware/logger.js", () => ({ log: { error: vi.fn() } }));

const id = "6f1c2d3e-4b5a-4c6d-8e7f-901234567890";
const argv = process.argv;

afterEach(() => {
  process.argv = argv;
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.resetModules();
});

async function run(...args: string[]) {
  process.argv = [...argv.slice(0, 2), ...args];
  const exit = vi.spyOn(process, "exit").mockImplementation(() => {
    throw new Error("exit");
  });
  await expect(import("./record-purchase.js")).rejects.toThrow("exit");
  return exit;
}

test("the operator command keeps the exact dashboard payment ID", async () => {
  const ref = "9007199254740993";
  expect(await run(id, ref)).toHaveBeenCalledWith(0);
  expect(recordReviewedPurchase).toHaveBeenCalledExactlyOnceWith(id, ref);
});

test.each([
  ["bad", "1"],
  [id, ""],
  [id, "1", "extra"],
])("invalid arguments stop before review for %s and %s", async (...args) => {
  expect(await run(...args)).toHaveBeenCalledWith(1);
  expect(recordReviewedPurchase).not.toHaveBeenCalled();
  expect(log.error).toHaveBeenCalledExactlyOnceWith(
    "payment review reason=mismatch usage=payments:record-purchase <orderId> <paymentId>",
  );
});

test("a blocked purchase exits with an error", async () => {
  vi.mocked(recordReviewedPurchase).mockRejectedValueOnce(new Error("conflict"));
  expect(await run(id, "1")).toHaveBeenCalledWith(1);
  expect(log.error).toHaveBeenCalledExactlyOnceWith(`payment review order=${id} reason=ledger`);
});

test.each(["configuration", "provider", "mismatch", "ledger"] as const)(
  "the command reports only the order and %s category",
  async (category) => {
    vi.mocked(recordReviewedPurchase).mockRejectedValueOnce(new PaymentFailure(category));
    expect(await run(id, "1")).toHaveBeenCalledWith(1);
    expect(log.error).toHaveBeenCalledExactlyOnceWith(
      `payment review order=${id} reason=${category}`,
    );
  },
);
