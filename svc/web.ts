/**
 * Provides the OpenDota API and serves web requests
 * Also supports login through Steam
 * */
import compression from "compression";
import session from "cookie-session";
import express from "express";
import cors from "cors";
import keys from "./api/keyManagement.ts";
import api from "./api/api.ts";
import db, { getLogChannel, subscribeLogs, upsertPlayer } from "./store/db.ts";
import clickhouse from "./store/clickhouse.ts";
import redis, {
  getRedisCountDayHash,
  redisCount,
  redisCountHash,
} from "./store/redis.ts";
import config from "../config.ts";
import stripe, { SUBSCRIBER_PRICE_ID } from "./store/stripe.ts";
import { verifyCheckoutSession } from "./util/stripeCheckout.ts";
import { buildStatus } from "./util/buildStatus.ts";
import { getStartOfBlockMinutes, getStartOfMonth } from "./util/time.ts";
import { convert64to32 } from "./util/utility.ts";
import { detectAiTraffic } from "./util/aiTraffic.ts";

const admins = config.ADMIN_ACCOUNT_IDS.split(",").map((e) => Number(e));
export const app = express();
const host = config.ROOT_URL;
const sessOptions = {
  domain: config.COOKIE_DOMAIN,
  maxAge: 52 * 7 * 24 * 60 * 60 * 1000,
  secret: config.SESSION_SECRET,
};
const unlimitedPaths = [
  "/api", // OpenAPI spec
  "/api/metadata", // User metadata
];
// Express routing is case-insensitive, so path checks must be too, otherwise
// a differently-cased path reaches the same handler but is treated differently
function isUnlimitedPath(path: string) {
  return unlimitedPaths.includes(path.toLowerCase());
}

// Steam OpenID 2.0 auth helpers
const STEAM_OPENID_ENDPOINT = "https://steamcommunity.com/openid/login";
const STEAM_OPENID_NS = "http://specs.openid.net/auth/2.0";
const STEAM_OPENID_ID_SELECT = `${STEAM_OPENID_NS}/identifier_select`;
const STEAM_OPENID_SIGNED =
  "signed,op_endpoint,claimed_id,identity,return_to,response_nonce,assoc_handle";
const STEAM_OPENID_PROPS = [
  "openid.ns",
  "openid.mode",
  "openid.op_endpoint",
  "openid.claimed_id",
  "openid.identity",
  "openid.return_to",
  "openid.response_nonce",
  "openid.assoc_handle",
  "openid.signed",
  "openid.sig",
];

function getSteamLoginUrl(returnURL: string): string {
  const params = new URLSearchParams({
    "openid.mode": "checkid_setup",
    "openid.ns": STEAM_OPENID_NS,
    "openid.identity": STEAM_OPENID_ID_SELECT,
    "openid.claimed_id": STEAM_OPENID_ID_SELECT,
    "openid.return_to": returnURL,
  });
  return `${STEAM_OPENID_ENDPOINT}?${params.toString()}`;
}

async function verifySteamOpenId(
  query: Record<string, any>,
  returnURL: string,
): Promise<string | null> {
  const keys = Object.keys(query);
  if (keys.length !== STEAM_OPENID_PROPS.length) {
    return null;
  }
  for (const key of STEAM_OPENID_PROPS) {
    if (typeof query[key] !== "string" || !query[key]) {
      return null;
    }
  }
  if (
    query["openid.ns"] !== STEAM_OPENID_NS ||
    query["openid.mode"] !== "id_res" ||
    query["openid.op_endpoint"] !== STEAM_OPENID_ENDPOINT ||
    query["openid.claimed_id"] !== query["openid.identity"] ||
    query["openid.assoc_handle"] !== "1234567890" ||
    query["openid.signed"] !== STEAM_OPENID_SIGNED ||
    query["openid.return_to"] !== returnURL
  ) {
    return null;
  }
  const idMatch = query["openid.claimed_id"].match(
    /^https:\/\/steamcommunity\.com\/openid\/id\/(7656119[0-9]{10})\/?$/,
  );
  if (!idMatch) {
    return null;
  }
  const body = new URLSearchParams();
  for (const key of STEAM_OPENID_PROPS) {
    body.set(key, key === "openid.mode" ? "check_authentication" : query[key]);
  }
  const resp = await fetch(STEAM_OPENID_ENDPOINT, {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(10000),
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Origin: "https://steamcommunity.com",
      Referer: "https://steamcommunity.com",
    },
    body: body.toString(),
  });
  if (resp.status !== 200) {
    return null;
  }
  const text = await resp.text();
  if (text !== `ns:${STEAM_OPENID_NS}\nis_valid:true\n`) {
    return null;
  }
  return idMatch[1];
}

// Do logging when requests finish
const onResFinish = async (
  req: express.Request,
  res: express.Response,
  timeStart: number,
) => {
  const timeEnd = Date.now();
  const elapsed = timeEnd - timeStart;
  if (elapsed > 2000 || config.NODE_ENV === "development") {
    console.log("[SLOWLOG] %s, %s", req.originalUrl, elapsed);
    redisCount("slow_api_hit");
  }
  if (
    res.statusCode !== 500 &&
    res.statusCode !== 429 &&
    res.statusCode !== 404 &&
    !isUnlimitedPath(req.originalUrl.split("?")[0]) &&
    elapsed < 15000
  ) {
    if (res.locals.isAPIRequest) {
      const apiKey = res.locals.usageIdentifier;
      const apiTimestamp = getStartOfMonth();
      const { rows } = await db.query(
        "SELECT * FROM api_keys WHERE api_key = $1",
        [apiKey],
      );
      const [apiRecord] = rows;
      if (apiRecord) {
        await db.query(
          `
        INSERT INTO api_key_usage
        (account_id, api_key, customer_id, timestamp, ip, usage_count) VALUES
        ($1, $2, $3, $4, $5, 1)
        ON CONFLICT ON CONSTRAINT api_key_usage_pkey DO UPDATE SET usage_count = api_key_usage.usage_count + 1
        `,
          [
            apiRecord.account_id,
            apiRecord.api_key,
            apiRecord.customer_id,
            apiTimestamp,
            "",
          ],
        );
      }
    }
  }
  redisCount("api_hits");
  if (req.headers.origin === config.UI_HOST) {
    redisCount("api_hits_ui");
  }
  const normPath = req.route?.path;
  redisCountHash("api_paths", req.method + " " + normPath);
  redisCountHash("api_status", String(res.statusCode));
  // Track traffic from self-identified AI crawlers/agents (based on User-Agent)
  const aiTraffic = detectAiTraffic(req.headers["user-agent"]);
  if (aiTraffic) {
    redisCount("ai_traffic");
    if (res.statusCode === 429) {
      redisCount("ai_traffic_limited");
    }
    redisCountHash("ai_traffic_bots", aiTraffic.name);
    redisCountHash("ai_traffic_categories", aiTraffic.category);
  }
  if (req.user && req.user.account_id) {
    await redis.zadd(
      "visitors",
      Math.floor(Date.now() / 1000),
      req.user.account_id,
    );
    await redis.zremrangebyscore(
      "visitors",
      "-inf",
      Math.floor(Date.now() / 1000) - 30 * 86400,
    );
  }
  await redis.lpush("load_times", elapsed);
  await redis.ltrim("load_times", 0, 9999);
};

// Dummy User ID for testing
if (config.NODE_ENV === "test") {
  app.use((req, res, next) => {
    if (req.query.loggedin) {
      req.user = {
        account_id: "1",
      };
    }
    next();
  });
}

// Session middleware
// req.user available after this
app.use(session(sessOptions));
app.use((req, _res, next) => {
  const accountId = req.session?.passport?.user;
  if (accountId !== undefined && accountId !== null && !req.user) {
    req.user = { account_id: String(accountId) };
  }
  next();
});

// CORS headers
// All endpoints accessed from UI should be after this
app.use(
  cors({
    origin: true,
    credentials: true,
  }),
);

const MAX_LOG_READERS = 10;
let activeLogReaders = 0;

app.get("/logs{/:jobId}", async (req, res) => {
  if (activeLogReaders >= MAX_LOG_READERS) {
    return res.status(503).json({ error: "Too many log readers" });
  }
  let channels: string[];
  try {
    channels = req.params.jobId
      ? [getLogChannel(req.params.jobId)]
      : ["api", "parsed", "gcdata", "queue"];
  } catch (e) {
    return res.status(400).json({ error: "Invalid job ID" });
  }
  activeLogReaders += 1;
  let cleanedUp = false;
  let unsubscribe: (() => Promise<void>) | null = null;
  const cleanup = async () => {
    if (cleanedUp) {
      return;
    }
    cleanedUp = true;
    activeLogReaders = Math.max(0, activeLogReaders - 1);
    if (unsubscribe) {
      await unsubscribe();
    }
  };
  let ready = false;
  try {
    unsubscribe = await subscribeLogs(channels, (payload) => {
      if (!ready || res.writableEnded) {
        return;
      }
      // Write as a Server Sent Event
      res.write("data: " + payload + "\n\n");
      // Flush needed when using with compression
      // res.flush();
    });
  } catch (e) {
    await cleanup();
    throw e;
  }
  if (req.destroyed || res.writableEnded) {
    await cleanup();
    return;
  }
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  ready = true;
  req.once("close", cleanup);
});

// This is for passing the IP through if behind load balancer https://expressjs.com/en/guide/behind-proxies.html
// Cloudflare also sets the x-forwarded-for header
// However, setting to true allows clients to spoof the X-Forwarded-For header
// app.set("trust proxy", true);

// Compress everything after this
app.use(compression());

// Reject request if not GET and Origin header is present and not an approved domain (prevent CSRF)
app.use((req, res, next) => {
  if (
    req.method !== "GET" &&
    req.header("Origin") &&
    req.header("Origin") !== config.UI_HOST
  ) {
    // Make an exception for replay parse request
    if (
      req.method === "POST" &&
      req.originalUrl.toLowerCase().startsWith("/api/request/")
    ) {
      return next();
    }
    return res.status(403).json({ error: "Invalid Origin header" });
  }
  return next();
});

// Health check
app.get("/healthz", async (req, res) => {
  if (redis.status !== "ready") {
    throw new Error("redis not ready");
  }
  await Promise.all([db.query("SELECT 1"), clickhouse.query("SELECT 1")]);
  res.end("ok");
});

app.get("/ip", (req, res) => {
  // Echo back the client's ip
  const ip = req.headers['cf-connecting-ip'] || req.ip;
  res.end(ip);
});

app.post("/register/:service/:host", async (req, res, next) => {
  // check secret matches
  if (config.RETRIEVER_SECRET && config.RETRIEVER_SECRET !== req.query.key) {
    return res.status(403).end();
  }
  // zadd the given host and current time
  if (req.params.service && req.params.host) {
    const size = Number(req.query.size);
    const now = Date.now();
    const keys = [];
    if (size) {
      for (let i = 0; i < size; i++) {
        keys.push(now);
        keys.push(req.params.host + "?" + i);
      }
    } else {
      keys.push(now);
      keys.push(req.params.host);
    }
    const result = await redis.zadd(`registry:${req.params.service}`, ...keys);
    return res.send(result.toString());
  }
  return res.end();
});

app.get("/retrieverData", async (req, res, next) => {
  // check secret matches
  if (config.RETRIEVER_SECRET && config.RETRIEVER_SECRET !== req.query.key) {
    return res.status(403).end();
  }
  const accountCount = Number(req.query.count) || 5;
  if ((await redis.scard("retrieverDataSet")) < accountCount) {
    // Refill the set if running out of logins
    const resp = await fetch(config.STEAM_ACCOUNT_DATA);
    if (!resp.ok) {
      throw new Error(`Failed to fetch account data: ${resp.status}`);
    }
    const text = await resp.text();
    const accountData = text.split(/\r\n|\r|\n/g);
    // Store in redis set
    const idReqs = await getRedisCountDayHash("retrieverSteamIDs");
    for (let line of accountData) {
      const accountName = line.split(/:|\t/)[0];
      const reqs = idReqs[accountName] || 0;
      // const reqs = Number(await redis.hget('retrieverSteamIDs', accountName));
      // const success = Number(
      //   await redis.hget('retrieverSuccessSteamIDs', accountName),
      // );
      // const ratio = success / reqs;
      // const isLowRatio = reqs > 25 && ratio <= 0;
      // Don't add high usage logons or high fail logons
      if (reqs < 180) {
        await redis.sadd("retrieverDataSet", line);
      }
    }
  }
  // Pop random elements
  const pop = await redis.spop("retrieverDataSet", accountCount);
  const logins = pop.map((login) => {
    const accountName = login.split(/:|\t/)[0];
    const password = login.split(/:|\t/)[1];
    return { accountName, password };
  });
  return res.json(logins);
});

app.get("/status", async (req, res, next) => {
  const isAdmin = Boolean(
    req.user && admins.includes(Number(req.user.account_id)),
  );
  if (!isAdmin) {
    return res.status(403).json({ error: "Admin access required" });
  }
  const status = await buildStatus();
  return res.json(status);
});

app.get("/login", (_req, res) => {
  return res.redirect(getSteamLoginUrl(`${host}/return`));
});

app.get("/return", async (req, res) => {
  const returnURL = `${host}/return`;
  if (req.query["openid.mode"] !== "id_res") {
    return res.redirect(getSteamLoginUrl(returnURL));
  }
  const steamid = await verifySteamOpenId(req.query, returnURL);
  if (!steamid) {
    return res.status(401).json({ error: "Steam OpenID verification failed" });
  }
  redisCount("login");
  const player = {
    steamid,
    account_id: Number(convert64to32(steamid)),
    last_login: new Date(),
  };
  await upsertPlayer(db, player);
  req.session = { passport: { user: player.account_id } };
  req.user = { account_id: String(player.account_id) };
  if (config.UI_HOST) {
    return res.redirect(`${config.UI_HOST}/players/${player.account_id}`);
  }
  return res.redirect("/api");
});

app.get("/logout", (req, res) => {
  req.session = null;
  if (config.UI_HOST) {
    return res.redirect(config.UI_HOST);
  }
  return res.redirect("/api");
});

// req.body available after this
app.use(express.json());

app.post("/subCheckout", async (req, res, next) => {
  if (!req.user?.account_id) {
    return res.status(403).json({ error: "Authentication required" });
  }
  const accountId = String(req.user.account_id);
  const session = await stripe.checkout.sessions.create({
    mode: "subscription",
    client_reference_id: accountId,
    line_items: [
      {
        price: SUBSCRIBER_PRICE_ID,
        quantity: 1,
      },
    ],
    subscription_data: {
      metadata: {
        account_id: accountId,
      },
    },
    success_url: `${config.ROOT_URL}/subSuccess?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${config.UI_HOST}/subscribe`,
    allow_promotion_codes: true,
  });
  return res.json({ url: session.url });
});

app.get("/subSuccess", async (req, res, next) => {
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
    expectedPriceId: SUBSCRIBER_PRICE_ID,
  });
  if (!verification.ok) {
    return res.status(verification.status).json({ error: verification.error });
  }
  const accountId = Number(req.user.account_id);
  // associate the customer id with the steam account ID (req.user.account_id)
  // NOTE: This may not be hit if the customer loses connection. Either integrate with Stripe webhooks or rely on syncSubs to reconcile
  await db.query(
    "INSERT INTO subscriber(account_id, customer_id, status) VALUES ($1, $2, $3) ON CONFLICT(account_id) DO UPDATE SET account_id = EXCLUDED.account_id, customer_id = EXCLUDED.customer_id, status = EXCLUDED.status",
    [accountId, verification.customerId, "active"],
  );
  // Send the user back to the subscribe page
  return res.redirect(`${config.UI_HOST}/subscribe`);
});

app.post("/subManage", async (req, res, next) => {
  if (!req.user?.account_id) {
    return res.status(400).json({ error: "no account ID" });
  }
  const result = await db.query(
    "SELECT customer_id FROM subscriber where account_id = $1 AND status = 'active'",
    [Number(req.user.account_id)],
  );
  const customer = result?.rows?.[0];
  if (!customer) {
    return res.status(400).json({ error: "customer not found" });
  }
  const session = await stripe.billingPortal.sessions.create({
    customer: customer.customer_id,
    return_url: req.body?.return_url,
  });
  return res.json(session);
});

// CORS Preflight for API keys
// NB: make sure UI_HOST is set e.g. http://localhost:3000 otherwise CSRF check above will stop preflight from working
app.options("/keys", cors());
app.use("/keys", keys);

// Rate limiter and API key middleware
// Everything after this is rate limited
app.use(async (req, res, next) => {
  const timeStart = Date.now();
  res.once("finish", () => onResFinish(req, res, timeStart));
  // The auth scheme is case-insensitive, and API keys are UUIDs (hex digits
  // and hyphens), which Postgres compares case-insensitively but the Redis
  // rate-limit buckets below do not. Normalize to lowercase canonical form
  // so the same key cannot get a separate (increased-limit) bucket per casing.
  const apiKey = (
    req.headers.authorization?.replace(/^Bearer\s+/i, "") ||
    (req.query.api_key ? String(req.query.api_key) : "")
  )
    .trim()
    .toLowerCase();
  if (
    apiKey &&
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      apiKey,
    )
  ) {
    return res.status(400).json({ error: "Invalid API key format" });
  }
  if (config.ENABLE_API_LIMIT && apiKey) {
    let isValidKey = Boolean(await redis.get("apiKeyCache:" + apiKey));
    if (!isValidKey) {
      // Check DB for key
      const { rows } = await db.query(
        "select api_key from api_keys where api_key = $1 and is_canceled IS NOT TRUE",
        [apiKey],
      );
      if (rows[0]) {
        await redis.setex("apiKeyCache:" + apiKey, 60, "1");
        isValidKey = true;
      }
    }
    if (!isValidKey) {
      return res.status(400).json({
        error:
          "API key invalid. Please check the API dashboard or email support@opendota.com.",
      });
    }
    res.locals.isAPIRequest = true;
  }
  // Lowercase so IPv6 hex casing cannot split the per-IP rate-limit bucket
  const ip = String(
    req.headers["cf-connecting-ip"] || req.ip || "",
  ).toLowerCase();
  let rateLimit: number | string = "";
  if (res.locals.isAPIRequest) {
    res.locals.usageIdentifier = apiKey;
    rateLimit = config.API_KEY_PER_MIN_LIMIT;
  } else {
    res.locals.usageIdentifier = ip;
    rateLimit = config.NO_API_KEY_PER_MIN_LIMIT;
  }
  if (
    config.ENABLE_API_LIMIT &&
    !isUnlimitedPath(req.originalUrl.split("?")[0])
  ) {
    let rateCost = 1;
    // NOTE: req.route is not set yet in app-level middleware (routing happens later in the /api router),
    // so match on the method and path instead. Express routing is
    // case-insensitive, so match on the lowercased path too, otherwise
    // e.g. POST /API/REQUEST/123 or /Api/Explorer would reach the handler
    // while dodging the increased (10x) rate-limit cost below.
    const lowerPath = req.path.toLowerCase();
    if (req.method === "POST" && /^\/api\/request\/[^/]+\/?$/.test(lowerPath)) {
      rateCost = 10;
    }
    // Explorer and natural-language /query requests can occupy one of the few
    // explorer connections for up to 15 seconds (and /query may call an LLM),
    // so count them as more than a cheap cached request
    const isQueryPath = lowerPath === "/api/query" || lowerPath === "/api/query/";
    if (
      lowerPath === "/api/explorer" ||
      lowerPath === "/api/explorer/" ||
      isQueryPath
    ) {
      rateCost = 10;
    }
    const minuteStart = getStartOfBlockMinutes(1, 0);
    const minuteKey = `rate_limit:${minuteStart}`;
    const minuteExpire = Number(minuteStart) + 60;
    const dayStart = getStartOfBlockMinutes(60 * 24, 0);
    const dayKey = `daily_rate_limit:${dayStart}`;
    const dayExpire = Number(dayStart) + 60 * 60 * 24;
    const command = redis.multi();
    command
      .hincrby(minuteKey, res.locals.usageIdentifier, rateCost)
      .expireat(minuteKey, minuteExpire);
    if (!res.locals.isAPIRequest) {
      command
        .hincrby(dayKey, res.locals.usageIdentifier, rateCost)
        .expireat(dayKey, dayExpire);
    }
    const resp = await command.exec();
    const incrValue = resp?.[0]?.[1];
    const dailyIncrValue = !res.locals.isAPIRequest
      ? resp?.[2]?.[1]
      : undefined;
    if (config.NODE_ENV === "development" || config.NODE_ENV === "test") {
      // console.log(resp);
      console.log(
        "[WEB] %s, minute: %s, day: %s",
        req.originalUrl,
        incrValue,
        dailyIncrValue,
      );
    }
    const remMinute = Number(rateLimit) - Number(incrValue);
    const remDay = !res.locals.isAPIRequest
      ? Number(config.API_FREE_LIMIT) - Number(dailyIncrValue)
      : undefined;
    res.set({
      "X-Rate-Limit-Remaining-Minute": remMinute,
      "X-IP-Address": ip,
    });
    if (remDay !== undefined) {
      res.set({
        "X-Rate-Limit-Remaining-Day": remDay,
      });
    }
    if (remMinute < 0) {
      return res.status(429).json({
        error: "minute rate limit exceeded",
      });
    }
    if (remDay !== undefined && remDay < 0) {
      return res.status(429).json({
        error: "daily api limit exceeded",
      });
    }
    // Dedicated daily cap for anonymous POST /api/query requests to bound LLM spend
    const anonQueryLimit = Number(config.QUERY_ANON_DAILY_LIMIT);
    if (
      isQueryPath &&
      req.method === "POST" &&
      !res.locals.isAPIRequest &&
      anonQueryLimit > 0
    ) {
      const qCmd = redis.multi();
      qCmd
        .hincrby("query_anon_daily_limit", res.locals.usageIdentifier, 1)
        .expireat("query_anon_daily_limit", getEndOfDay());
      const qResp = await qCmd.exec();
      const qCount = Number(qResp?.[0]?.[1] ?? 0);
      const qRem = anonQueryLimit - qCount;
      res.set({ "X-Query-Limit-Remaining-Day": qRem });
      if (qRem < 0) {
        return res.status(429).json({
          error: "daily query limit exceeded",
        });
      }
    }
  }
  return next();
});

// API data endpoints
app.use("/api", api);

if (config.NODE_ENV === "test") {
  app.get("/gen429", (req, res) => res.status(429).end());
  app.get("/gen500", (req, res) => res.status(500).end());
}

// 404 route
app.use((req, res) =>
  res.status(404).json({
    error: "Not Found",
  }),
);

// 500 route
app.use(
  (err: Error, req: express.Request, res: express.Response, next: ErrorCb) => {
    console.log("[ERR]", req.originalUrl, err);
    redisCount("500_error");
    if (config.NODE_ENV === "development" || config.NODE_ENV === "test") {
      // default express handler
      return next(err?.message || JSON.stringify(err));
    }
    return res.status(500).json({
      error: "Internal Server Error",
    });
  },
);

// Start the server
const port = config.PORT || config.FRONTEND_PORT;
const server = app.listen(port, () => {
  console.log("[WEB] listening on %s", port);
});

process.on("exit", (code) => {
  if (code > 0) {
    redisCount("web_crash");
  }
});
