import type Stripe from "stripe";

export type CheckoutVerificationResult =
  | {
      ok: true;
      customerId: string;
      subscription: Stripe.Subscription;
    }
  | {
      ok: false;
      status: number;
      error: string;
    };

export function verifyCheckoutSession(
  session: Stripe.Checkout.Session,
  options: {
    accountId: string | number;
    expectedPriceId: string;
  },
): CheckoutVerificationResult {
  const expectedAccountId = String(options.accountId ?? "");
  if (!expectedAccountId) {
    return { ok: false, status: 400, error: "no account ID" };
  }
  if (session.mode !== "subscription") {
    return { ok: false, status: 400, error: "Invalid session mode" };
  }
  if (session.status !== "complete") {
    return { ok: false, status: 400, error: "Checkout session not complete" };
  }
  if (
    session.payment_status !== "paid" &&
    session.payment_status !== "no_payment_required"
  ) {
    return { ok: false, status: 402, error: "Checkout session not paid" };
  }
  if (session.client_reference_id !== expectedAccountId) {
    return { ok: false, status: 403, error: "Session account mismatch" };
  }
  const customerId =
    typeof session.customer === "string"
      ? session.customer
      : session.customer?.id;
  if (!customerId) {
    return { ok: false, status: 400, error: "Missing customer ID" };
  }
  const subscription = session.subscription;
  if (!subscription || typeof subscription === "string") {
    return { ok: false, status: 400, error: "Missing subscription" };
  }
  if (
    subscription.status !== "active" &&
    subscription.status !== "trialing"
  ) {
    return { ok: false, status: 400, error: "Subscription not active" };
  }
  if (String(subscription.metadata?.account_id ?? "") !== expectedAccountId) {
    return { ok: false, status: 403, error: "Subscription account mismatch" };
  }
  const hasExpectedPrice = subscription.items?.data?.some(
    (item) =>
      item.price?.id === options.expectedPriceId ||
      item.plan?.id === options.expectedPriceId,
  );
  if (!hasExpectedPrice) {
    return { ok: false, status: 400, error: "Invalid subscription plan" };
  }
  return {
    ok: true,
    customerId,
    subscription,
  };
}
