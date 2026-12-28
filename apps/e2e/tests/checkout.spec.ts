import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { apiEnv, apiPort } from "../local-env";

const email = `e2e-checkout-${Date.now()}@example.com`;
const password = "e2e-Password-1";
const paymentSuccess = new URL("../../api/fixtures/cashfree/payment-success.json", import.meta.url);

const checkoutScript = `window.Cashfree = ({ mode }) => ({
  checkout: ({ paymentSessionId, redirectTarget }) => {
    window.checkoutRequest = { mode, paymentSessionId, redirectTarget };
    return Promise.resolve({ paymentDetails: { paymentMessage: "e2e" } });
  },
});`;

/**
 * Sends the Cashfree payment webhook for one order, signed with the e2e secret key as Cashfree signs it.
 *
 * @remarks
 * Each call gets a new payment id, because the ledger credits one payment id once and the local database keeps old runs.
 */
async function sendPaidWebhook(orderId: string, rupees: number) {
  const event = JSON.parse(await readFile(paymentSuccess, "utf8")) as {
    data: {
      order: { order_id: string };
      payment: { cf_payment_id: string; payment_amount: number };
    };
  };
  event.data.order.order_id = orderId;
  event.data.payment.cf_payment_id = String(Date.now());
  event.data.payment.payment_amount = rupees;
  const body = JSON.stringify(event);
  const timestamp = String(Date.now());
  const signature = createHmac("sha256", apiEnv.CASHFREE_SECRET_KEY)
    .update(timestamp + body)
    .digest("base64");
  return fetch(`http://localhost:${apiPort}/payments/webhook`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-webhook-timestamp": timestamp,
      "x-webhook-signature": signature,
    },
    body,
  });
}

test("a pack bought through the stubbed Cashfree checkout adds its credits after the webhook", async ({
  page,
}) => {
  const cashfreeCalls: string[] = [];
  await page.route(/cashfree\.com/, (route) => {
    cashfreeCalls.push(route.request().url());
    return route.fulfill({ contentType: "text/javascript", body: checkoutScript });
  });

  await page.goto("/signup");
  await page.getByTestId("auth-email").fill(email);
  await page.getByTestId("auth-password").fill(password);
  await page.getByTestId("auth-consent-terms").check();
  await page.getByTestId("auth-consent-health_data").check();
  await page.getByTestId("auth-submit").click();
  await expect(page.getByTestId("profile-menu")).toBeVisible();

  await page.goto("/credits");
  await expect(page.getByTestId("credits-balance")).toBeVisible();
  const balance = page.getByTestId("credits-balance");
  await expect(balance).toHaveText("You have no report credits left.");
  const [order] = await Promise.all([
    page.waitForResponse(
      (res) =>
        res.request().method() === "POST" && res.url().endsWith("/payments/orders") && res.ok(),
    ),
    page.getByTestId("pack-buy-pack_5").click(),
  ]);
  expect(order.status()).toBe(201);
  expect(order.request().postDataJSON()).toMatchObject({ packId: "pack_5" });
  const { id, sessionId, amount, currency } = (await order.json()) as {
    id: string;
    sessionId: string;
    amount: number;
    currency: string;
  };
  expect(amount).toBe(19900);
  expect(currency).toBe("INR");
  expect(sessionId).toBe(`session_stub_${id}`);
  await expect(page.getByTestId("purchase-status-waiting")).toBeVisible();

  expect(await page.evaluate(() => Reflect.get(window, "checkoutRequest"))).toEqual({
    mode: "sandbox",
    paymentSessionId: sessionId,
    redirectTarget: "_modal",
  });
  await expect(balance).toHaveText("You have no report credits left.");
  expect((await sendPaidWebhook(id, amount / 100)).status).toBe(200);

  await expect(page.getByTestId("purchase-status-paid")).toBeVisible();
  await expect(balance).toHaveText("5 report credits left");
  expect(cashfreeCalls).toEqual(["https://sdk.cashfree.com/js/v3/cashfree.js"]);
});
