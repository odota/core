import express from "express";
import stripe from "../store/stripe.ts";
import db from "../store/db.ts";
import config from "../../config.ts";
import { redisCount } from "../store/redis.ts";
import { getEndOfMonth, getStartOfMonth } from "../util/time.ts";
import { verifyCheckoutSession } from "../util/stripeCheckout.ts";

const stripeAPIPlan = config.STRIPE_API_PLAN;
const keys = express.Router();
keys.use(express.json());
keys.use(
  express.urlencoded({
    extended: true,
  }),
);
keys.use((req, res, next) => {
  if (!req.user) {
    return res.status(403).json({
      error: "Authentication required",
    });
  }
  return next();
});
keys.use(async (req, res, next) => {
  const { rows } = await db.query(
    "SELECT * FROM api_keys WHERE account_id = $1",
    [req.user?.account_id],
  );
  res.locals.keyRecord = getActiveKey(rows);
  res.locals.allKeyRecords = rows;
  return next();
});
// @param rows - query result from api_keys table
function getActiveKey(rows: any[]) {
  const notCanceled = rows.filter((row) => row.is_canceled != true);
  return notCanceled.length > 0 ? notCanceled[0] : null;
}
function hasActiveKey(getActiveKeyResult: any) {
  return getActiveKeyResult !== null;
}
async function getOpenInvoices(customerId: string) {
  const invoices = await stripe.invoices.list({
    customer: customerId,
    limit: 100,
    status: "open",
  });
  return invoices.data;
}
/**
 * Invariant: A Stripe subscription and an API key is a 1 to 1 mapping. canceled sub = deleted key and vice versa a single user can have multiple subs but only one active at a given time (others have is_canceled = true).
 */
keys
  .route("/")
  .get(async (req, res, next) => {
    const { keyRecord, allKeyRecords } = res.locals;
    if (!hasActiveKey(keyRecord) && allKeyRecords.length === 0) {
      return res.json({});
    }
    const getCustomer = async () => {
      if (!keyRecord) {
        return;
      }
      const { api_key, customer_id, subscription_id } = keyRecord;
      const toReturn: any = {
        api_key,
      };
      const sub = await stripe.subscriptions.retrieve(subscription_id);
      toReturn.current_period_end = sub.current_period_end;
      return toReturn;
    };
    const getInvoices = async () => {
      if (allKeyRecords.length === 0) {
        return;
      }
      const customer_id = allKeyRecords[0].customer_id;
      const invoices = await getOpenInvoices(customer_id);
      const processed = invoices.map((i: any) => ({
        id: i.id,
        amountDue: i.amount_due,
        paymentLink: i.hosted_invoice_url,
        created: i.created,
      }));
      return processed;
    };
    const getUsage = async () => {
      const { rows } = await db.query(
        `
              SELECT
                account_id,
                month,
                SUM(usage_count) as usage_count,
                ARRAY_AGG(api_key) as api_keys
              FROM (  
                SELECT
                  account_id,
                  api_key,
                  ip,
                  concat(date_part('year', timestamp), '-', date_part('month', timestamp)) as month,
                  date_trunc('month', timestamp) as month_start,
                  MAX(usage_count) as usage_count
                FROM api_key_usage
                WHERE
                  timestamp >= $1
                  AND timestamp <= $2
                  AND account_id = $3
                GROUP BY account_id, api_key, ip, month, month_start
              ) as T1
              GROUP BY account_id, month, month_start
              -- "month" is an unpadded string (e.g. 2026-9), which sorts lexicographically (2026-9 > 2026-10), so order by the real date
              ORDER BY month_start DESC
            `,
        [
          getStartOfMonth(-5),
          getEndOfMonth(),
          req.user?.account_id,
        ],
      );
      return rows;
    };
    const [customer, openInvoices, usage] = await Promise.all([
      getCustomer(),
      getInvoices(),
      getUsage(),
    ]);
    return res.json({ customer, openInvoices, usage });
  })
  .delete(async (req, res, next) => {
    // Deletes the key and subscription.
    const { keyRecord } = res.locals;
    if (!hasActiveKey(keyRecord)) {
      return res.sendStatus(200);
    }
    const { api_key, subscription_id } = keyRecord;
    // Immediately bill the customer for any unpaid usage
    await stripe.subscriptions.del(subscription_id, { invoice_now: true });
    await db.query(
      "UPDATE api_keys SET is_canceled = true WHERE account_id = $1 AND subscription_id = $2",
      [req.user?.account_id, subscription_id],
    );
    res.sendStatus(200);
  });

/**
 * Creates a Stripe-hosted Checkout Session for a new API key subscription.
 * Mirrors the pattern used for the /subscribeSuccess + /manageSub flow in web.ts:
 * the client is redirected to a Stripe-hosted page instead of collecting card
 * details itself (see https://docs.stripe.com/payments/checkout/migration).
 */
keys.post("/checkout", async (req, res, next) => {
  const { keyRecord, allKeyRecords } = res.locals;
  if (hasActiveKey(keyRecord)) {
    // Already has an active key/subscription, nothing to do
    return res.sendStatus(200);
  }
  // Optionally verify the account_id
  if (req.user?.account_id && Number(config.API_KEY_GEN_THRESHOLD)) {
    const {
      rows: [threshold],
    } = await db.query(
      "SELECT account_id FROM players ORDER BY account_id DESC LIMIT 1",
    );
    const fail =
      Number(req.user?.account_id) >
      threshold.account_id - Number(config.API_KEY_GEN_THRESHOLD);
    if (fail) {
      redisCount("gen_api_key_invalid");
      return res.status(400).json({ error: "Failed validation" });
    }
  }
  // Check if we already have a customer ID (using account_id to look up from keys)
  // If so, reuse the existing ID and block on unpaid invoices
  let customerId = allKeyRecords?.[0]?.customer_id;
  if (customerId) {
    const invoices = await getOpenInvoices(customerId);
    if (invoices.length > 0) {
      console.log(
        "Open invoices exist for",
        req.user?.account_id,
        "customer",
        customerId,
      );
      return res.status(402).json({ error: "Open invoice" });
    }
  }
  const session = await stripe.checkout.sessions.create({
    mode: "subscription",
    customer: customerId,
    client_reference_id: String(req.user?.account_id ?? ""),
    line_items: [
      {
        price: stripeAPIPlan,
      },
    ],
    subscription_data: {
      billing_cycle_anchor: getStartOfMonth(1).getTime() / 1000,
      metadata: {
        account_id: req.user?.account_id ?? "",
      },
    },
    // Land back on this service (not the UI) so we can persist the new key
    // before bouncing the user to the UI, same as /subscribeSuccess does.
    success_url: `${config.ROOT_URL}/keys/success?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${config.UI_HOST}/api-keys`,
  });
  return res.json({ url: session.url });
});

/**
 * Stripe redirects here after a successful Checkout Session (see /checkout above).
 * Equivalent of /subscribeSuccess in web.ts, but provisions an API key/subscription
 * pair instead of a subscriber row.
 */
keys.get("/success", async (req, res, next) => {
  if (typeof req.query.session_id !== "string" || !req.query.session_id) {
    return res.status(400).json({ error: "no session ID" });
  }
  if (!req.user?.account_id) {
    return res.status(400).json({ error: "no account ID" });
  }
  // look up the checkout session id: https://stripe.com/docs/payments/checkout/custom-success-page
  const session = await stripe.checkout.sessions.retrieve(
    req.query.session_id,
    { expand: ["subscription"] },
  );
  const verification = verifyCheckoutSession(session, {
    accountId: req.user.account_id,
    expectedPriceId: stripeAPIPlan,
  });
  if (!verification.ok) {
    return res.status(verification.status).json({ error: verification.error });
  }
  const { customerId, subscription } = verification;
  const { keyRecord, allKeyRecords } = res.locals;
  const existingForSub = allKeyRecords.find(
    (row: any) => row.subscription_id === subscription.id,
  );
  if (existingForSub) {
    // Idempotent: already provisioned for this subscription, do not rotate api_key
    return res.redirect(`${config.UI_HOST}/api-keys`);
  }
  if (hasActiveKey(keyRecord)) {
    return res.status(409).json({ error: "Active key already exists" });
  }
  const apiKey = crypto.randomUUID();
  const { rows } = await db.query(
    `
          INSERT INTO api_keys (account_id, api_key, customer_id, subscription_id)
          VALUES ($1, $2, $3, $4)
          ON CONFLICT (account_id, subscription_id) DO NOTHING
          RETURNING api_key
        `,
    [req.user.account_id, apiKey, customerId, subscription.id],
  );
  if (rows.length > 0) {
    // Store the generated key on the subscription for reference/debugging
    await stripe.subscriptions.update(subscription.id, {
      metadata: { apiKey },
    });
  }
  // Send the user back to the API key management page
  return res.redirect(`${config.UI_HOST}/api-keys`);
});

/**
 * Creates a Stripe Billing Portal session so the customer can update their
 * payment method, replacing the old client-side "update billing" card token
 * flow. Mirrors /manageSub in web.ts.
 */
keys.post("/manage", async (req, res, next) => {
  const { keyRecord } = res.locals;
  if (!hasActiveKey(keyRecord)) {
    return res.status(400).json({ error: "No active key found" });
  }
  const session = await stripe.billingPortal.sessions.create({
    customer: keyRecord.customer_id,
    return_url: req.body?.return_url || `${config.UI_HOST}/api-keys`,
  });
  return res.json({ url: session.url });
});

export default keys;
