export type PaymentEvent =
  | { kind: "paid"; orderId: string; paymentId: string; amount: number }
  | { kind: "refunded"; orderId: string; refundId: string; paymentId?: string; amount: number }
  | { kind: "ignored"; type: string };

export type CreateProviderOrder = {
  orderId: string;
  amount: number;
  userId: string;
  email: string;
  packId: string;
  label: string;
};

export type PaymentProvider = {
  createOrder: (order: CreateProviderOrder) => Promise<{ sessionId: string }>;
  fetchPayments: (orderId: string) => Promise<unknown[] | undefined>;
  fetchRefunds: (orderId: string) => Promise<unknown[]>;
  fetchPayment: (orderId: string, paymentId: string) => Promise<unknown>;
  verifyWebhook: (
    rawBody: string,
    header: (name: string) => string | undefined,
  ) => Promise<boolean>;
  parseEvent: (rawBody: string) => PaymentEvent;
};
