/** @vitest-environment jsdom */
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, describe, expect, test, vi } from "vitest";
import { messages } from "@/test/messages";
import type { CheckoutResult } from "../types";

/** Each test renders the whole app, and the first one loads its route, which can pass 5 s on a loaded 8 GB Mac. */
vi.setConfig({ testTimeout: 15_000 });

/**
 * Loads the app with the payments flag on, whatever `apps/web/.env` says.
 *
 * @remarks
 * The payments module reads the flag once when it loads, so the app is imported only after the flag is set.
 */
async function loadAppWithPayments() {
  vi.stubEnv("VITE_PAYMENTS_ENABLED", "true");
  return import("@/test/render-app");
}

const app = await loadAppWithPayments();
const { orderPollMs } = await import("../config/payments");

const orderId = "00000000-0000-4000-8000-0000000000c3";

const packs = [
  { id: "pack_1", credits: 1, amount: 4900, label: "1 report credit" },
  { id: "pack_5", credits: 5, amount: 19950, label: "5 report credits" },
];

let checkout: (options: { paymentSessionId: string }) => Promise<CheckoutResult>;
let observer: MutationObserver | undefined;

/**
 * Stands in for Cashfree's checkout script, the third-party edge of the checkout.
 *
 * @remarks
 * jsdom never fetches the script, so the fake fires `load` or `error`.
 * The app caches the client after success, so test the load failure first.
 */
function fakeCashfree(event: "load" | "error" = "load") {
  const sessions: string[] = [];
  checkout = async ({ paymentSessionId }) => {
    sessions.push(paymentSessionId);
    return { paymentDetails: { paymentMessage: "Payment finished" } };
  };
  observer = new MutationObserver(() => {
    const script = document.head.querySelector<HTMLScriptElement>("script[src*='cashfree']");
    if (!script) return;
    script.remove();
    if (event === "load") window.Cashfree = () => ({ checkout: (options) => checkout(options) });
    script.dispatchEvent(new Event(event));
  });
  observer.observe(document.head, { childList: true });
  return sessions;
}

const sentences = (text: string) => text.split(/(?<=[.।?])\s+/).filter(Boolean);

const checkOrder = `GET /payments/orders/${orderId}`;

function createdOrderResponse(id = orderId, sessionId = "session_test_1") {
  return Response.json({ id, sessionId, amount: 19950, currency: "INR" }, { status: 201 });
}

function pendingResponse() {
  let finish: () => void = () => undefined;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  return { pending, finish };
}

function orderNetwork(check: (attempt: number) => object, balance = () => app.me.credits) {
  let attempts = 0;
  const requests = app.fakeNetwork({
    "GET /me": () => ({ ...app.me, credits: balance() }),
    "GET /profiles": () => [app.selfProfile],
    "GET /payments/packs": () => packs,
    "POST /payments/orders": () => createdOrderResponse(),
    [checkOrder]: () => check(++attempts),
  });
  return () =>
    requests
      .filter(({ path }) => path.startsWith("/payments/orders"))
      .map(({ method, path }) => `${method} ${path}`);
}

async function advancePoll() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(orderPollMs);
  });
}

/** Native AbortSignal.timeout can use a clock outside Vitest's fake timers. */
function useRequestClock() {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.stubGlobal(
    "AbortSignal",
    class extends AbortSignal {
      static override timeout(ms: number) {
        const controller = new AbortController();
        setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), ms);
        return controller.signal;
      }
    },
  );
}

afterEach(() => {
  observer?.disconnect();
  vi.restoreAllMocks();
  app.resetApp();
  vi.useRealTimers();
});

afterAll(() => {
  vi.unstubAllEnvs();
});

test("a failed Cashfree script load shows an error and sends no order request", async () => {
  fakeCashfree("error");
  const orders = orderNetwork(app.never);
  await app.renderApp("/credits");
  await userEvent.click(
    await screen.findByRole("button", {
      name: messages.en.payments.buy.buyPack("1 report credit"),
    }),
  );
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toBe(messages.en.payments.buy.checkoutError);
  expect(orders()).toEqual([]);
});

describe.each(["en", "hi"] as const)("the checkout in %s", (locale) => {
  const t = messages[locale];
  const checkError =
    locale === "en"
      ? "We could not check your payment. Check the payment status again before you pay again."
      : "हम आपके पेमेंट की जाँच नहीं कर सके। फिर से पेमेंट करने से पहले पेमेंट की स्थिति दोबारा जाँचें।";
  const refunded =
    locale === "en"
      ? "The payment provider returned your money."
      : "पेमेंट सेवा देने वाली कंपनी ने आपके पैसे लौटा दिए।";

  async function retryButton() {
    await screen.findByText(checkError);
    const alert = within(screen.getByRole("alert"));
    expect(alert.getByText(checkError)).toBeTruthy();
    return alert.getByRole("button", { name: t.common.retry });
  }

  function retryFor(message: string) {
    const alert = screen.getByText(message).closest<HTMLElement>('[role="alert"]');
    if (!alert) throw new Error(`Missing alert for ${message}`);
    return within(alert).getByRole("button", { name: t.common.retry });
  }

  test.each(["first check", "poll"])(
    "a stalled %s aborts after ten seconds and retry checks the same order",
    async (phase) => {
      useRequestClock();
      const stalledAttempt = phase === "poll" ? 2 : 1;
      let startedAt = 0;
      let abortedAt: number | undefined;
      const orders = orderNetwork((attempt) => {
        if (attempt < stalledAttempt) return { id: orderId, status: "created", credits: 5 };
        if (attempt > stalledAttempt) return { id: orderId, status: "paid", credits: 5 };

        const signal = fetchSpy.mock.lastCall?.[1]?.signal;
        startedAt = Date.now();
        return new Promise<never>((_, reject) => {
          const abort = () => {
            abortedAt = Date.now();
            reject(signal?.reason);
          };
          if (signal?.aborted) abort();
          else signal?.addEventListener("abort", abort, { once: true });
        });
      });
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      await app.renderApp(`/credits?order=${orderId}`, { locale });
      if (phase === "poll") {
        await screen.findByText(t.payments.status.waiting);
        await advancePoll();
      }
      await waitFor(() => expect(startedAt).toBeGreaterThan(0));
      const main = within(screen.getByRole("main"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(startedAt + 9_900 - Date.now());
      });
      expect(abortedAt).toBeUndefined();
      expect(main.queryByText(checkError)).toBeNull();
      expect(
        main.getByText(phase === "poll" ? t.payments.status.waiting : t.common.loading),
      ).toBeTruthy();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(abortedAt).toBeDefined();
      expect(abortedAt).toBeLessThanOrEqual(startedAt + 10_000);
      const retry = await retryButton();
      expect(main.queryByText(t.payments.status.waiting)).toBeNull();
      expect(main.queryByText(t.payments.status.late)).toBeNull();
      const checks = phase === "poll" ? [checkOrder, checkOrder] : [checkOrder];
      expect(orders()).toEqual(checks);

      await userEvent.click(retry);
      expect(await main.findByText(t.payments.status.paid(5))).toBeTruthy();
      expect(main.queryByText(checkError)).toBeNull();
      expect(orders()).toEqual([...checks, checkOrder]);
    },
  );

  test("creating an order sends no timeout signal", async () => {
    const sessions = fakeCashfree();
    const orders = orderNetwork(() => ({ id: orderId, status: "paid", credits: 5 }));
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await app.renderApp("/credits", { locale });
    await userEvent.click(
      await screen.findByRole("button", { name: t.payments.buy.buyPack("5 report credits") }),
    );

    await screen.findByText(t.payments.status.paid(5));
    expect(orders()).toEqual(["POST /payments/orders", checkOrder]);
    expect(sessions).toEqual(["session_test_1"]);
    const posts = fetchSpy.mock.calls.filter(
      ([url, init]) => init?.method === "POST" && String(url).endsWith("/payments/orders"),
    );
    expect(posts).toHaveLength(1);
    expect(posts[0]?.[1]?.signal ?? null).toBeNull();
  });

  describe.each(["loading", "failed"])("when the pack request is %s", (packState) => {
    test.each(["failed", "paid", "refunded"])(
      "the page still shows the %s order check result",
      async (status) => {
        let packAttempts = 0;
        let checks = 0;
        const requests = app.fakeNetwork({
          "GET /me": () => app.me,
          "GET /profiles": () => [app.selfProfile],
          "GET /payments/packs": () => {
            if (packState === "loading") return app.never();
            return ++packAttempts === 1 ? app.problem(500) : packs;
          },
          [checkOrder]: () => {
            checks++;
            if (status === "failed" && checks === 1) return app.problem(500);
            return { id: orderId, status: status === "failed" ? "paid" : status, credits: 5 };
          },
        });
        await app.renderApp(`/credits?order=${orderId}`, { locale });
        const main = within(screen.getByRole("main"));
        const paid = t.payments.status.paid(5);
        const message = status === "failed" ? checkError : status === "paid" ? paid : refunded;
        await main.findByText(message);
        expect(main.queryByRole("button", { name: /report credit/ })).toBeNull();
        if (packState === "loading") {
          expect(main.getByText(t.common.loading)).toBeTruthy();
        } else {
          await main.findByText(t.payments.buy.loadError);
          expect(retryFor(t.payments.buy.loadError)).toBeTruthy();
        }

        if (status === "failed") {
          await userEvent.click(retryFor(checkError));
          expect(await main.findByText(paid)).toBeTruthy();
          expect(main.queryByText(checkError)).toBeNull();
          expect(main.queryByRole("button", { name: /report credit/ })).toBeNull();
        }
        if (packState === "failed") {
          await userEvent.click(retryFor(t.payments.buy.loadError));
          await main.findByRole("button", { name: t.payments.buy.buyPack("5 report credits") });
          expect(main.getByText(status === "failed" ? paid : message)).toBeTruthy();
        } else {
          expect(main.getByText(t.common.loading)).toBeTruthy();
        }
        expect(checks).toBe(status === "failed" ? 2 : 1);
        expect(requests.some(({ path }) => path === "/payments/orders")).toBe(false);
      },
    );
  });

  test.each([
    { status: "failed", message: checkError },
    { status: "created", message: t.payments.status.waiting },
    { status: "loading", message: t.common.loading },
  ])(
    "closing a second checkout preserves the first order in the $status state",
    async ({ status, message }) => {
      const secondId = "00000000-0000-4000-8000-0000000000c4";
      const sessions = fakeCashfree();
      const firstCheck = pendingResponse();
      let purchases = 0;
      let checks = 0;
      const requests = app.fakeNetwork({
        "GET /me": () => app.me,
        "GET /profiles": () => [app.selfProfile],
        "GET /payments/packs": () => packs,
        "POST /payments/orders": () =>
          ++purchases === 1
            ? createdOrderResponse()
            : createdOrderResponse(secondId, "session_test_2"),
        [checkOrder]: async () => {
          if (++checks > 1) return { id: orderId, status: "paid", credits: 5 };
          if (status === "loading") await firstCheck.pending;
          return status === "created" ? { id: orderId, status, credits: 5 } : app.problem(500);
        },
      });
      vi.useFakeTimers({ shouldAdvanceTime: true });
      await app.renderApp("/credits", { locale });
      const buy = await screen.findByRole("button", {
        name: t.payments.buy.buyPack("5 report credits"),
      });
      await userEvent.click(buy);
      const main = within(screen.getByRole("main"));
      await main.findByText(message);

      const secondCheckout = pendingResponse();
      checkout = async ({ paymentSessionId }) => {
        sessions.push(paymentSessionId);
        await secondCheckout.pending;
        return {};
      };
      await userEvent.click(buy);
      await waitFor(() => expect(sessions).toEqual(["session_test_1", "session_test_2"]));
      await waitFor(() => expect(buy).toHaveProperty("disabled", true));
      secondCheckout.finish();
      await waitFor(() => expect(buy).toHaveProperty("disabled", false));
      expect(main.getByText(message)).toBeTruthy();
      expect(checks).toBe(1);
      if (status === "created") {
        await advancePoll();
      } else {
        firstCheck.finish();
        await userEvent.click(await retryButton());
      }
      expect(await screen.findByText(t.payments.status.paid(5))).toBeTruthy();
      expect(
        requests
          .filter(({ path }) => path.startsWith("/payments/orders"))
          .map(({ method, path }) => `${method} ${path}`),
      ).toEqual(["POST /payments/orders", checkOrder, "POST /payments/orders", checkOrder]);
      expect(sessions).toEqual(["session_test_1", "session_test_2"]);
    },
  );

  test.each(["created", "failed"])(
    "retry after a failed poll shows progress before the %s result",
    async (result) => {
      const retry = pendingResponse();
      const orders = orderNetwork(async (attempt) => {
        if (attempt === 2) return app.problem(500);
        if (attempt === 3) {
          await retry.pending;
          if (result === "failed") return app.problem(500);
        }
        return { id: orderId, status: attempt > 3 ? "paid" : "created", credits: 5 };
      });
      vi.useFakeTimers({ shouldAdvanceTime: true });
      await app.renderApp(`/credits?order=${orderId}`, { locale });
      await screen.findByText(t.payments.status.waiting);
      await advancePoll();
      await userEvent.click(await retryButton());

      const main = within(screen.getByRole("main"));
      expect(await main.findByText(t.common.loading)).toBeTruthy();
      expect(main.queryByText(checkError)).toBeNull();
      expect(main.queryByText(t.payments.status.waiting)).toBeNull();
      expect(main.queryByText(t.payments.status.late)).toBeNull();
      expect(orders()).toEqual([checkOrder, checkOrder, checkOrder]);
      retry.finish();

      if (result === "failed") {
        await retryButton();
        expect(main.queryByText(t.payments.status.waiting)).toBeNull();
        expect(orders()).toEqual([checkOrder, checkOrder, checkOrder]);
      } else {
        expect(await main.findByText(t.payments.status.waiting)).toBeTruthy();
        expect(main.queryByText(checkError)).toBeNull();
        await advancePoll();
        expect(await main.findByText(t.payments.status.paid(5))).toBeTruthy();
        expect(orders()).toEqual([checkOrder, checkOrder, checkOrder, checkOrder]);
      }
      expect(main.queryByText(t.common.loading)).toBeNull();
    },
  );

  test.each(["created", "failed"])(
    "retry checks the returned order without a purchase when the result is %s",
    async (result) => {
      const sessions = fakeCashfree();
      let finishRetry: () => void = () => undefined;
      const pending = new Promise<void>((resolve) => {
        finishRetry = resolve;
      });
      const orders = orderNetwork(async (attempt) => {
        if (attempt === 1) return app.problem(500);
        await pending;
        if (result === "failed") return app.problem(500);
        return { id: orderId, status: attempt === 2 ? "created" : "paid", credits: 5 };
      });
      vi.useFakeTimers({ shouldAdvanceTime: true });
      await app.renderApp(`/credits?order=${orderId}`, { locale });

      const retry = await retryButton();
      expect(orders()).toEqual([checkOrder]);
      await userEvent.click(retry);
      expect(await within(screen.getByRole("main")).findByText(t.common.loading)).toBeTruthy();
      expect(screen.queryByText(checkError)).toBeNull();
      expect(orders()).toEqual([checkOrder, checkOrder]);
      finishRetry();

      if (result === "failed") {
        await retryButton();
        expect(orders()).toEqual([checkOrder, checkOrder]);
      } else {
        expect(await screen.findByText(t.payments.status.waiting)).toBeTruthy();
        expect(screen.queryByText(checkError)).toBeNull();
        await advancePoll();
        expect(await screen.findByText(t.payments.status.paid(5))).toBeTruthy();
        expect(orders()).toEqual([checkOrder, checkOrder, checkOrder]);
      }
      expect(sessions).toEqual([]);
    },
  );

  test("retry after Buy checks the same order without opening checkout again", async () => {
    const sessions = fakeCashfree();
    const orders = orderNetwork((attempt) =>
      attempt === 1 ? app.problem(500) : { id: orderId, status: "paid", credits: 5 },
    );
    await app.renderApp("/credits", { locale });
    await userEvent.click(
      await screen.findByRole("button", { name: t.payments.buy.buyPack("5 report credits") }),
    );

    const retry = await retryButton();
    expect(orders()).toEqual(["POST /payments/orders", checkOrder]);
    await userEvent.click(retry);
    expect(await screen.findByText(t.payments.status.paid(5))).toBeTruthy();
    expect(screen.queryByText(checkError)).toBeNull();
    expect(orders()).toEqual(["POST /payments/orders", checkOrder, checkOrder]);
    expect(sessions).toEqual(["session_test_1"]);
  });

  test("a failed poll replaces the waiting message with the error and retry button", async () => {
    const orders = orderNetwork((attempt) =>
      attempt === 1 ? { id: orderId, status: "created", credits: 5 } : app.problem(500),
    );
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await app.renderApp(`/credits?order=${orderId}`, { locale });
    await screen.findByText(t.payments.status.waiting);

    await advancePoll();
    await retryButton();
    expect(screen.queryByText(t.payments.status.waiting)).toBeNull();
    expect(screen.queryByText(t.payments.status.late)).toBeNull();
    expect(orders()).toEqual([checkOrder, checkOrder]);
  });

  test.each(["paid", "refunded"])(
    "a poll shows the %s message while the balance refresh stalls",
    async (status) => {
      let balanceRequests = 0;
      let checks = 0;
      app.fakeNetwork({
        "GET /me": () => (++balanceRequests === 1 ? app.me : app.never()),
        "GET /profiles": () => [app.selfProfile],
        "GET /payments/packs": () => packs,
        [checkOrder]: () => ({
          id: orderId,
          status: ++checks === 1 ? "created" : status,
          credits: 5,
        }),
      });
      vi.useFakeTimers({ shouldAdvanceTime: true });
      await app.renderApp(`/credits?order=${orderId}`, { locale });
      await screen.findByText(t.payments.status.waiting);
      expect(balanceRequests).toBe(1);

      await advancePoll();
      await waitFor(() => expect(balanceRequests).toBe(2));
      const message = status === "paid" ? t.payments.status.paid(5) : refunded;
      expect(await screen.findByText(message)).toBeTruthy();
      expect(screen.queryByText(t.payments.status.waiting)).toBeNull();
    },
  );

  test.each(["paid", "refunded"])(
    "a failed refresh keeps the %s message without an error",
    async (status) => {
      const orders = orderNetwork((attempt) =>
        attempt === 1 ? { id: orderId, status, credits: 5 } : app.problem(500),
      );
      vi.useFakeTimers({ shouldAdvanceTime: true });
      await app.renderApp(`/credits?order=${orderId}`, { locale });
      const message = status === "paid" ? t.payments.status.paid(5) : refunded;
      await screen.findByText(message);

      vi.setSystemTime(Date.now() + 30_001);
      expect(orders()).toEqual([checkOrder]);
      await act(async () => {
        window.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(orders()).toEqual([checkOrder, checkOrder]);
      expect(screen.getByText(message)).toBeTruthy();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.queryByText(checkError)).toBeNull();
    },
  );

  test.each([true, false])(
    "an unclear refund directs the buyer to their bank statement when partialRefund is %s",
    async (partialRefund) => {
      orderNetwork(() => ({
        id: orderId,
        status: "refunded",
        credits: 5,
        partialRefund,
        refundUnclear: true,
      }));
      await app.renderApp(`/credits?order=${orderId}`, { locale });
      const message =
        locale === "en"
          ? "The payment provider returned money for this order. Check your bank statement for the amount."
          : "पेमेंट सेवा देने वाली कंपनी ने इस ऑर्डर के लिए पैसे लौटाए। रकम के लिए अपना बैंक स्टेटमेंट देखें।";
      const status = await screen.findByTestId("purchase-status-refunded");
      expect(status.textContent).toBe(message);
      expect(screen.queryByText(refunded)).toBeNull();
      expect(screen.queryByText(t.payments.status.partialRefund)).toBeNull();
    },
  );

  test("a partial refund says the provider returned only part of the money", async () => {
    orderNetwork(() => ({ id: orderId, status: "refunded", credits: 5, partialRefund: true }));
    await app.renderApp(`/credits?order=${orderId}`, { locale });
    const message =
      locale === "en"
        ? "The payment provider returned part of your money."
        : "पेमेंट सेवा देने वाली कंपनी ने आपके कुछ पैसे लौटा दिए।";
    expect(await screen.findByText(message)).toBe(screen.getByTestId("purchase-status-refunded"));
    expect(screen.queryByText(refunded)).toBeNull();
  });

  test.each([true, false])(
    "the pack list shows one notice only when reads are paused (%s)",
    async (readsPaused) => {
      const notice =
        locale === "en"
          ? "We cannot read reports at the moment. Your credits stay in your account."
          : "अभी हम रिपोर्ट नहीं पढ़ सकते। आपके क्रेडिट आपके खाते में रहते हैं।";
      const modal = pendingResponse();
      fakeCashfree();
      checkout = async () => {
        await modal.pending;
        return { paymentDetails: {} };
      };
      app.fakeNetwork({
        "GET /me": () => app.me,
        "GET /profiles": () => [app.selfProfile],
        "GET /payments/packs": () => packs.map((pack) => ({ ...pack, readsPaused })),
        "POST /payments/orders": () => createdOrderResponse(),
        [checkOrder]: () => ({ id: orderId, status: "paid", credits: 5 }),
      });
      await app.renderApp("/credits", { locale });
      const buy = await screen.findByRole("button", {
        name: t.payments.buy.buyPack("5 report credits"),
      });
      const checkNotice = () =>
        expect(screen.queryAllByText(notice)).toHaveLength(readsPaused ? 1 : 0);
      checkNotice();
      await userEvent.click(buy);
      await screen.findByText(t.payments.buy.opening);
      checkNotice();
      modal.finish();
      await screen.findByText(t.payments.status.paid(5));
      checkNotice();
    },
  );

  describe.each(["closed", "failed"])("when checkout is %s", (outcome) => {
    test.each([
      { state: "refunded", before: refunded, after: null },
      { state: "loading", before: t.common.loading, after: null },
      { state: "loading until an error", before: t.common.loading, after: refunded },
      { state: "failed", before: checkError, after: refunded },
      { state: "paid", before: t.payments.status.paid(5), after: t.payments.status.paid(5) },
      { state: "created", before: t.payments.status.waiting, after: t.payments.status.waiting },
    ])("the old order was $state when Buy was pressed", async ({ state, before, after }) => {
      const nextId = "00000000-0000-4000-8000-0000000000c4";
      const notice = t.payments.buy.readsPaused;
      const firstCheck = pendingResponse();
      const modal = pendingResponse();
      let checks = 0;
      fakeCashfree();
      checkout = async () => {
        await modal.pending;
        if (outcome === "failed") throw new Error("offline");
        return {};
      };
      app.fakeNetwork({
        "GET /me": () => app.me,
        "GET /profiles": () => [app.selfProfile],
        "GET /payments/packs": () => packs.map((pack) => ({ ...pack, readsPaused: true })),
        "POST /payments/orders": () => createdOrderResponse(nextId),
        [checkOrder]: async () => {
          if (state === "loading until an error") {
            if (++checks === 1) {
              await firstCheck.pending;
              return app.problem(500);
            }
            return { id: orderId, status: "refunded", credits: 5 };
          }
          if (state === "failed" && ++checks === 1) return app.problem(500);
          if (state === "loading") await firstCheck.pending;
          const status = state === "loading" || state === "failed" ? "refunded" : state;
          return { id: orderId, status, credits: 5 };
        },
      });
      await app.renderApp(`/credits?order=${orderId}`, { locale });
      const main = within(screen.getByRole("main"));
      const buy = await main.findByRole("button", {
        name: t.payments.buy.buyPack("5 report credits"),
      });
      await main.findByText(before);
      expect(main.getByText(notice)).toBeTruthy();
      await userEvent.click(buy);
      await main.findByText(t.payments.buy.opening);
      expect(main.getByText(notice)).toBeTruthy();
      if (state === "loading") {
        firstCheck.finish();
        await waitFor(() => expect(main.queryByText(t.common.loading)).toBeNull());
      }
      if (state === "loading until an error") {
        firstCheck.finish();
        await main.findByText(checkError);
      }
      modal.finish();
      if (outcome === "failed") await main.findByText(t.payments.buy.checkoutError);
      await waitFor(() => expect(buy).toHaveProperty("disabled", false));
      if (state === "failed" || state === "loading until an error") {
        await userEvent.click(retryFor(checkError));
        await waitFor(() => expect(checks).toBe(2));
      }
      if (after === null) expect(main.queryByTestId(/^purchase-status-/)).toBeNull();
      else expect(await main.findByText(after)).toBeTruthy();
      expect(main.getByText(notice)).toBeTruthy();
    });
  });

  test("checkout hides the old refund and then shows the new order status", async () => {
    const nextId = "00000000-0000-4000-8000-0000000000c4";
    const modal = pendingResponse();
    fakeCashfree();
    checkout = async () => {
      await modal.pending;
      return { paymentDetails: {} };
    };
    app.fakeNetwork({
      "GET /me": () => app.me,
      "GET /profiles": () => [app.selfProfile],
      "GET /payments/packs": () => packs,
      "POST /payments/orders": () => createdOrderResponse(nextId),
      [checkOrder]: () => ({ id: orderId, status: "refunded", credits: 5, partialRefund: false }),
      [`GET /payments/orders/${nextId}`]: () => ({ id: nextId, status: "paid", credits: 5 }),
    });
    await app.renderApp(`/credits?order=${orderId}`, { locale });
    await screen.findByText(refunded);
    await userEvent.click(
      await screen.findByRole("button", { name: t.payments.buy.buyPack("5 report credits") }),
    );
    await screen.findByText(t.payments.buy.opening);
    expect(screen.queryByTestId(/^purchase-status-/)).toBeNull();
    modal.finish();
    expect(await screen.findByText(t.payments.status.paid(5))).toBeTruthy();
    expect(screen.queryByText(refunded)).toBeNull();
  });

  test("a refunded order updates the balance and stops polling", async () => {
    let credits = 7;
    const orders = orderNetwork(
      () => {
        credits = 2;
        return { id: orderId, status: "refunded", credits: 5 };
      },
      () => credits,
    );
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await app.renderApp(`/credits?order=${orderId}`, { locale });

    expect(await screen.findByText(refunded)).toBe(screen.getByTestId("purchase-status-refunded"));
    expect(screen.queryByText(t.payments.status.waiting)).toBeNull();
    expect(await screen.findByText(t.credits.left(2))).toBeTruthy();
    await advancePoll();
    expect(orders()).toEqual([checkOrder]);
  });

  test("a poll replaces the waiting message with the refund message", async () => {
    const orders = orderNetwork((attempt) => ({
      id: orderId,
      status: attempt === 1 ? "created" : "refunded",
      credits: 5,
    }));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await app.renderApp(`/credits?order=${orderId}`, { locale });
    await screen.findByText(t.payments.status.waiting);

    await advancePoll();
    expect(await screen.findByText(refunded)).toBeTruthy();
    expect(screen.queryByText(t.payments.status.waiting)).toBeNull();
    expect(orders()).toEqual([checkOrder, checkOrder]);
  });

  test("the packs show a loading state while they load", async () => {
    app.fakeNetwork({
      "GET /me": () => app.me,
      "GET /profiles": () => [app.selfProfile],
      "GET /payments/packs": app.never,
    });
    await app.renderApp("/credits", { locale });

    const main = screen.getByRole("main");
    expect(await within(main).findByText(t.credits.left(2))).toBeTruthy();
    expect(within(main).getByText(t.common.loading)).toBeTruthy();
    expect(within(main).queryByRole("heading", { name: t.payments.buy.title })).toBeNull();
  });

  test("the pack list shows each pack the API sends, with its price and a Buy button", async () => {
    app.fakeNetwork({
      "GET /me": () => app.me,
      "GET /profiles": () => [app.selfProfile],
      "GET /payments/packs": () => packs,
    });
    await app.renderApp("/credits", { locale });

    expect(await screen.findByRole("heading", { name: t.payments.buy.title })).toBeTruthy();
    const buttons = screen.getAllByRole("button", { name: /report credit/ });
    expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual(
      packs.map((pack) => t.payments.buy.buyPack(pack.label)),
    );
    const cards = buttons.map((button) => button.closest("li")?.textContent);
    expect(cards[0]).toContain("1 report credit₹49");
    expect(cards[1]).toContain("5 report credits₹199.50");
  });

  test("an account with no credits and no packs shows the empty balance and no Buy button", async () => {
    app.fakeNetwork({
      "GET /me": () => ({ ...app.me, credits: 0 }),
      "GET /profiles": () => [app.selfProfile],
      "GET /payments/packs": () => [],
    });
    await app.renderApp("/credits", { locale });

    expect(await screen.findByText(t.credits.none)).toBeTruthy();
    const empty = locale === "en" ? "No credit packs are available." : "कोई क्रेडिट पैक उपलब्ध नहीं है।";
    expect(await screen.findByText(empty)).toBeTruthy();
    expect(await screen.findByRole("heading", { name: t.payments.buy.title })).toBeTruthy();
    expect(screen.queryByRole("button", { name: t.payments.buy.buy })).toBeNull();
  });

  test("a failed pack load shows the error, and retry loads the packs", async () => {
    let failing = true;
    app.fakeNetwork({
      "GET /me": () => app.me,
      "GET /profiles": () => [app.selfProfile],
      "GET /payments/packs": () => (failing ? app.problem(500) : packs),
    });
    await app.renderApp("/credits", { locale });

    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText(t.payments.buy.loadError)).toBeTruthy();

    failing = false;
    await userEvent.click(within(alert).getByRole("button", { name: t.common.retry }));

    expect(
      await screen.findByRole("button", { name: t.payments.buy.buyPack("1 report credit") }),
    ).toBeTruthy();
  });

  test("a Buy click creates an order, opens checkout and shows the pending state", async () => {
    const sessions = fakeCashfree();
    const requests = app.fakeNetwork({
      "GET /me": () => app.me,
      "GET /profiles": () => [app.selfProfile],
      "GET /payments/packs": () => packs,
      "POST /payments/orders": () => createdOrderResponse(),
      [`GET /payments/orders/${orderId}`]: () => ({ id: orderId, status: "created", credits: 5 }),
    });
    await app.renderApp("/credits", { locale });

    await userEvent.click(
      await screen.findByRole("button", { name: t.payments.buy.buyPack("5 report credits") }),
    );

    expect(await screen.findByText(t.payments.status.waiting)).toBeTruthy();
    expect(sessions).toEqual(["session_test_1"]);
    expect(requests).toContainEqual({
      method: "POST",
      path: "/payments/orders",
      body: { packId: "pack_5" },
    });
  });

  test("a paid order shows the credits it added and the new balance", async () => {
    let credits = 2;
    app.fakeNetwork({
      "GET /me": () => ({ ...app.me, credits }),
      "GET /profiles": () => [app.selfProfile],
      "GET /payments/packs": () => packs,
      [`GET /payments/orders/${orderId}`]: () => {
        credits = 7;
        return { id: orderId, status: "paid", credits: 5 };
      },
    });
    await app.renderApp(`/credits?order=${orderId}`, { locale });

    expect(await screen.findByText(t.payments.status.paid(5))).toBeTruthy();
    expect(await screen.findByText(t.credits.left(7))).toBeTruthy();
  });

  test("a checkout that does not open shows a short message that says what to do", async () => {
    fakeCashfree();
    checkout = async () => {
      throw new Error("The checkout window was blocked");
    };
    app.fakeNetwork({
      "GET /me": () => app.me,
      "GET /profiles": () => [app.selfProfile],
      "GET /payments/packs": () => packs,
      "POST /payments/orders": () =>
        Response.json({ id: orderId, sessionId: "session_test_1", amount: 4900, currency: "INR" }),
    });
    await app.renderApp("/credits", { locale });

    const buy = await screen.findByRole("button", {
      name: t.payments.buy.buyPack("1 report credit"),
    });
    await userEvent.click(buy);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(t.payments.buy.checkoutError);
    expect(alert.textContent).not.toContain(";");
    for (const sentence of sentences(t.payments.buy.checkoutError)) {
      expect(sentence.split(/\s+/).length).toBeLessThanOrEqual(20);
    }
    expect(buy).toHaveProperty("disabled", false);
  });
});

test("a pending order turns to paid when the next check finds the payment", async () => {
  fakeCashfree();
  let status = "created";
  app.fakeNetwork({
    "GET /me": () => app.me,
    "GET /profiles": () => [app.selfProfile],
    "GET /payments/packs": () => packs,
    [`GET /payments/orders/${orderId}`]: () => {
      const order = { id: orderId, status, credits: 1 };
      status = "paid";
      return order;
    },
  });
  vi.useFakeTimers({ shouldAdvanceTime: true });
  await app.renderApp(`/credits?order=${orderId}`);

  expect(await screen.findByText(messages.en.payments.status.waiting)).toBeTruthy();
  await vi.advanceTimersByTimeAsync(orderPollMs);
  expect(await screen.findByText(messages.en.payments.status.paid(1))).toBeTruthy();
});

test("an order the API refuses shows the API message and opens no checkout", async () => {
  const sessions = fakeCashfree();
  app.fakeNetwork({
    "GET /me": () => app.me,
    "GET /profiles": () => [app.selfProfile],
    "GET /payments/packs": () => packs,
    "POST /payments/orders": () => app.problem(503, "Payments are paused. Try again later"),
  });
  await app.renderApp("/credits");

  await userEvent.click(
    await screen.findByRole("button", {
      name: messages.en.payments.buy.buyPack("1 report credit"),
    }),
  );

  expect((await screen.findByRole("alert")).textContent).toBe(
    "Payments are paused. Try again later",
  );
  expect(sessions).toEqual([]);
});

test("a closed checkout shows no status and lets the user buy again", async () => {
  fakeCashfree();
  checkout = async () => ({});
  const requests = app.fakeNetwork({
    "GET /me": () => app.me,
    "GET /profiles": () => [app.selfProfile],
    "GET /payments/packs": () => packs,
    "POST /payments/orders": () =>
      Response.json({ id: orderId, sessionId: "session_test_1", amount: 4900, currency: "INR" }),
  });
  await app.renderApp("/credits");

  const buy = await screen.findByRole("button", {
    name: messages.en.payments.buy.buyPack("1 report credit"),
  });
  await userEvent.click(buy);

  await waitFor(() => expect(buy).toHaveProperty("disabled", false));
  expect(screen.queryByRole("status")).toBeNull();
  expect(requests.some((r) => r.path.startsWith("/payments/orders/"))).toBe(false);
});

test("the page shows progress while it checks a returned order", async () => {
  app.fakeNetwork({
    "GET /me": () => app.me,
    "GET /profiles": () => [app.selfProfile],
    "GET /payments/packs": () => packs,
    [`GET /payments/orders/${orderId}`]: app.never,
  });
  await app.renderApp(`/credits?order=${orderId}`);
  await screen.findByRole("heading", { name: messages.en.payments.buy.title });
  expect(within(screen.getByRole("main")).getByText(messages.en.common.loading)).toBeTruthy();
});
