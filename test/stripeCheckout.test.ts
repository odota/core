import assert from "node:assert";
import { suite, test } from "node:test";
import type Stripe from "stripe";
import { verifyCheckoutSession } from "../svc/util/stripeCheckout.ts";

function makeSession(
  overrides: Partial<Stripe.Checkout.Session> = {},
  subOverrides: Partial<Stripe.Subscription> = {},
): Stripe.Checkout.Session {
  const subscription = {
    id: "sub_123",
    status: "active",
    metadata: { account_id: "12345" },
    items: {
      data: [
        {
          id: "si_123",
          price: { id: "plan_api_123" },
          plan: { id: "plan_api_123" },
        },
      ],
    },
    ...subOverrides,
  } as unknown as Stripe.Subscription;

  return {
    id: "cs_test_123",
    mode: "subscription",
    status: "complete",
    payment_status: "paid",
    client_reference_id: "12345",
    customer: "cus_123",
    subscription,
    ...overrides,
  } as unknown as Stripe.Checkout.Session;
}

suite("verifyCheckoutSession", () => {
  test("accepts a valid completed paid subscription session", () => {
    const res = verifyCheckoutSession(makeSession(), {
      accountId: 12345,
      expectedPriceId: "plan_api_123",
    });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.customerId, "cus_123");
      assert.equal(res.subscription.id, "sub_123");
    }
  });

  test("accepts no_payment_required when session is complete and subscription is active", () => {
    const res = verifyCheckoutSession(
      makeSession({ payment_status: "no_payment_required" }),
      {
        accountId: "12345",
        expectedPriceId: "plan_api_123",
      },
    );
    assert.equal(res.ok, true);
  });

  test("rejects open/unpaid checkout sessions", () => {
    const openRes = verifyCheckoutSession(
      makeSession({
        status: "open",
        payment_status: "unpaid",
        customer: null,
        subscription: null,
      }),
      {
        accountId: "12345",
        expectedPriceId: "plan_api_123",
      },
    );
    assert.deepEqual(openRes, {
      ok: false,
      status: 400,
      error: "Checkout session not complete",
    });

    const unpaidRes = verifyCheckoutSession(
      makeSession({ payment_status: "unpaid" }),
      {
        accountId: "12345",
        expectedPriceId: "plan_api_123",
      },
    );
    assert.deepEqual(unpaidRes, {
      ok: false,
      status: 402,
      error: "Checkout session not paid",
    });
  });

  test("rejects another user's session_id (client_reference_id mismatch)", () => {
    const res = verifyCheckoutSession(
      makeSession({ client_reference_id: "99999" }),
      {
        accountId: "12345",
        expectedPriceId: "plan_api_123",
      },
    );
    assert.deepEqual(res, {
      ok: false,
      status: 403,
      error: "Session account mismatch",
    });
  });

  test("rejects mismatched subscription metadata account_id", () => {
    const res = verifyCheckoutSession(
      makeSession({}, { metadata: { account_id: "99999" } }),
      {
        accountId: "12345",
        expectedPriceId: "plan_api_123",
      },
    );
    assert.deepEqual(res, {
      ok: false,
      status: 403,
      error: "Subscription account mismatch",
    });
  });

  test("rejects cross-plan sessions (e.g. subscriber price passed to API key success)", () => {
    const res = verifyCheckoutSession(
      makeSession(
        {},
        {
          items: {
            data: [
              {
                id: "si_sub",
                price: { id: "price_1LE5NqCHN72mG1oKg2Y9pqXb" },
                plan: { id: "price_1LE5NqCHN72mG1oKg2Y9pqXb" },
              },
            ],
          } as unknown as Stripe.ApiList<Stripe.SubscriptionItem>,
        },
      ),
      {
        accountId: "12345",
        expectedPriceId: "plan_api_123",
      },
    );
    assert.deepEqual(res, {
      ok: false,
      status: 400,
      error: "Invalid subscription plan",
    });
  });

  test("rejects canceled or incomplete subscriptions", () => {
    for (const status of ["canceled", "incomplete", "past_due", "unpaid"] as const) {
      const res = verifyCheckoutSession(makeSession({}, { status }), {
        accountId: "12345",
        expectedPriceId: "plan_api_123",
      });
      assert.deepEqual(res, {
        ok: false,
        status: 400,
        error: "Subscription not active",
      });
    }
  });

  test("rejects non-subscription mode, missing customer, or unexpanded subscription", () => {
    assert.equal(
      verifyCheckoutSession(makeSession({ mode: "payment" }), {
        accountId: "12345",
        expectedPriceId: "plan_api_123",
      }).ok,
      false,
    );
    assert.equal(
      verifyCheckoutSession(makeSession({ customer: null }), {
        accountId: "12345",
        expectedPriceId: "plan_api_123",
      }).ok,
      false,
    );
    assert.equal(
      verifyCheckoutSession(makeSession({ subscription: "sub_123" }), {
        accountId: "12345",
        expectedPriceId: "plan_api_123",
      }).ok,
      false,
    );
  });
});
