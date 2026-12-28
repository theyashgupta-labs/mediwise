/** @vitest-environment jsdom */
import { QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { startNewAccount } from "@/common/utils/account-generation";
import { queryClient } from "@/config/query-client";
import { fakeNetwork, resetApp } from "@/test/render-app";
import type { CashfreeCheckout } from "../types";
import { useBuyPack } from "./use-payments";

afterEach(resetApp);

test("a switch during SDK load, order creation or checkout stops the purchase", async () => {
  const checkout = vi.fn<CashfreeCheckout["checkout"]>().mockResolvedValue({ paymentDetails: {} });
  checkout.mockImplementationOnce(async () => {
    startNewAccount();
    return { paymentDetails: {} };
  });
  vi.stubGlobal("Cashfree", () => ({ checkout }));
  let switchOnOrder = false;
  const requests = fakeNetwork({
    "POST /payments/orders": () => {
      if (switchOnOrder) startNewAccount();
      return { sessionId: "session", id: "order" };
    },
  });
  const { result } = renderHook(useBuyPack, {
    wrapper: ({ children }) =>
      createElement(QueryClientProvider, { client: queryClient }, children),
  });
  await act(async () => {
    const buying = result.current.mutateAsync("pack");
    await vi.waitFor(() => expect(document.querySelector('script[src*="cashfree"]')).toBeTruthy());
    startNewAccount();
    document.querySelector('script[src*="cashfree"]')?.dispatchEvent(new Event("load"));
    await expect(buying).rejects.toMatchObject({ name: "AccountChangedError" });
    expect(requests).toHaveLength(0);
    switchOnOrder = true;
    await expect(result.current.mutateAsync("pack")).rejects.toMatchObject({
      name: "AccountChangedError",
    });
    expect(requests).toHaveLength(1);
    expect(checkout).not.toHaveBeenCalled();
    switchOnOrder = false;
    await expect(result.current.mutateAsync("pack")).rejects.toMatchObject({
      name: "AccountChangedError",
    });
    expect(checkout).toHaveBeenCalledOnce();
    await expect(result.current.mutateAsync("pack")).resolves.toBe("order");
    expect(requests).toHaveLength(3);
    expect(checkout).toHaveBeenCalledTimes(2);
    expect(checkout).toHaveBeenLastCalledWith({
      paymentSessionId: "session",
      redirectTarget: "_modal",
    });
  });
});
