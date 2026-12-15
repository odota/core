import { Stripe } from "stripe";
import config from "../../config.ts";

export const SUBSCRIBER_PRICE_ID =
  process.env.NODE_ENV === "development"
    ? "price_1LE6FHCHN72mG1oK4E4NdERI"
    : "price_1LE5NqCHN72mG1oKg2Y9pqXb";

export const stripe = new Stripe(config.STRIPE_SECRET, {
  apiVersion: "2022-11-15",
});
export default stripe;
