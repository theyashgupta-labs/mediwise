import { expect, test, vi } from "vitest";
import "../app.js";
import { loadCashfreeSdk } from "./cashfree.js";

const sdk = vi.hoisted(() => ({ loaded: false }));

vi.mock("cashfree-pg", (importOriginal) => {
  sdk.loaded = true;
  return importOriginal();
});

test("the app leaves Cashfree unloaded until loadCashfreeSdk is called", async () => {
  expect(sdk.loaded).toBe(false);
  const { Cashfree } = await loadCashfreeSdk();
  expect(sdk.loaded).toBe(true);
  expect(Cashfree).toBeTypeOf("function");
});
