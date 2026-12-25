/**
 * Gets data from the Steam GC.
 * Provides HTTP endpoints for other workers.
 * Approx limits: 100 per account per day, 500 per IP per day
 * */
import SteamClient from "./util/steamClient.ts";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import { gzip as gzipCb } from "node:zlib";
import { promisify } from "node:util";
import config from "../config.ts";
import { ProtoRoot } from "./util/protobuf.ts";

const gzip = promisify(gzipCb);

const clientMap = new Map<string, SteamClient>();
const matchAttempts = new Map<string, number>();
const failedLogin = new Map<string, string>();

const numAccounts = Number(config.RETRIEVER_NUM_ACCOUNTS);
const matchesPerAccount = 100;
const getMatchRequestInterval = () =>
  Math.max(1000 / Math.max(clientMap.size, 1), 250);
const port = config.PORT || config.RETRIEVER_PORT;
const noneReady = () => clientMap.size === 0;
let shuttingDown = false;
let lastMatchRequestTime: number | null = null;
let matchRequests = 0;
let matchSuccesses = 0;
let profileRequests = 0;
let profileSuccesses = 0;
let aliasRequests = 0;
let aliasSuccesses = 0;
const DOTA_APPID = 570;
let publicIP = "";

const builder = ProtoRoot.fromJSON(
  JSON.parse(fs.readFileSync("./proto/retriever.json", "utf8")),
);
const EGCBaseClientMsg = builder.lookupEnum("EGCBaseClientMsg");
const EDOTAGCMsg = builder.lookupEnum("EDOTAGCMsg");
const CMsgClientToGCGetProfileCard = builder.lookupType(
  "CMsgClientToGCGetProfileCard",
);
const CMsgDOTAProfileCard = builder.lookupType("CMsgDOTAProfileCard");
const CMsgGCMatchDetailsRequest = builder.lookupType(
  "CMsgGCMatchDetailsRequest",
);
const CMsgGCMatchDetailsResponse = builder.lookupType(
  "CMsgGCMatchDetailsResponse",
);

const heartbeatInterval = setInterval(() => {
  const shouldRestart =
    matchRequests >= clientMap.size * matchesPerAccount ||
    profileRequests - profileSuccesses > 100000 ||
    noneReady();
  if (config.NODE_ENV !== "development" && shouldRestart && getUptime() > 60) {
    return selfDestruct();
  }
  // Re-register ourselves as available
  if (config.SERVICE_REGISTRY_HOST && !noneReady() && publicIP) {
    const registerUrl = `https://${config.SERVICE_REGISTRY_HOST}/register/retriever/${publicIP}?key=${config.RETRIEVER_SECRET}`;
    console.log("registerUrl: %s", registerUrl);
    fetch(registerUrl, {
      method: "POST",
      signal: AbortSignal.timeout(4000),
    }).catch((err) => {
      console.error("register error:", err);
    });
  }
}, 5000);

const server = createServer(async (req, res) => {
  try {
    const url = new URL("http://localhost" + (req.url || "/"));
    if (url.pathname === "/") {
      const data = {
        matchRequests,
        matchSuccesses,
        // profileRequests,
        // profileSuccesses,
        uptime: getUptime(),
        osUptime: getOSUptime(),
        hostname: os.hostname(),
        numReadyAccounts: clientMap.size,
        failedLogin: Object.fromEntries(failedLogin),
      };
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(data));
    } else if (url.pathname === "/healthz") {
      res.end("ok");
    } else {
      if (shuttingDown) {
        res.statusCode = 503;
        res.end("shutting down");
        return;
      }
      if (
        config.RETRIEVER_SECRET &&
        config.RETRIEVER_SECRET !== url.searchParams.get("key")
      ) {
        // reject request if it doesn't have key
        res.statusCode = 403;
        res.end("invalid key");
        return;
      }
      if (noneReady()) {
        res.statusCode = 500;
        res.end("not ready");
        return;
      }
      const matchRequestInterval = getMatchRequestInterval();
      console.log(
        "numReady: %s, matches: %s/%s, profiles: %s/%s, aliases: %s/%s, uptime: %s, matchRequestDelay: %s",
        clientMap.size,
        matchSuccesses,
        matchRequests,
        profileSuccesses,
        profileRequests,
        aliasSuccesses,
        aliasRequests,
        getUptime(),
        matchRequestInterval,
      );
      if (url.pathname.startsWith("/profile")) {
        const accountId = url.pathname.split("/")[2];
        const keys = Array.from(clientMap.keys());
        const rKey = keys[Math.floor(Math.random() * keys.length)];
        const client = clientMap.get(rKey)!;
        profileRequests += 1;
        const timeout = setTimeout(() => {
          if (!res.headersSent) {
            res.statusCode = 504;
            res.end("timeout");
          }
        }, 4000);
        client.sendToGC(
          DOTA_APPID,
          EDOTAGCMsg.values.k_EMsgClientToGCGetProfileCard,
          {},
          CMsgClientToGCGetProfileCard.encode({
            account_id: Number(accountId),
          }),
          (appid, msgType, payload) => {
            clearTimeout(timeout);
            if (!res.headersSent) {
              // console.log(appid, msgType, payload);
              profileSuccesses += 1;
              const profileCard = CMsgDOTAProfileCard.decode(payload);
              res.setHeader("Content-Type", "application/json");
              res.end(JSON.stringify(profileCard));
            }
          },
        );
      } else if (url.pathname.startsWith("/match")) {
        // Don't allow requests coming in too fast
        const curTime = Date.now();
        if (
          lastMatchRequestTime &&
          curTime - lastMatchRequestTime < matchRequestInterval
        ) {
          res.statusCode = 429;
          res.end("too many requests");
          return;
        }
        lastMatchRequestTime = curTime;
        const keys = Array.from(clientMap.keys());
        // Round robin request to spread load evenly
        const rKey = keys[matchRequests % keys.length];
        const matchId = url.pathname.split("/")[2];
        const client = clientMap.get(rKey)!;
        matchRequests += 1;
        // If the selected client has multiple consecutive failures, skip the request
        // if ((matchAttempts.get(rKey) ?? 0) >= accountAttemptMax) {
        //   res.statusCode = 500;
        //   res.end("too many attempts");
        //   return;
        // }
        res.setHeader("x-match-request-steamid", rKey);
        res.setHeader("x-match-request-ip", publicIP);
        matchAttempts.set(rKey, (matchAttempts.get(rKey) ?? 0) + 1);
        const start = Date.now();
        const timeout = setTimeout(() => {
          // Respond to send back header info even if no response from GC
          // Use a 204 status code to avoid exception, we'll check the response body after and read headers
          if (!res.headersSent) {
            res.statusCode = 204;
            res.end();
          }
        }, 4000);
        client.sendToGC(
          DOTA_APPID,
          EDOTAGCMsg.values.k_EMsgGCMatchDetailsRequest,
          {},
          CMsgGCMatchDetailsRequest.encode({
            match_id: Number(matchId),
          }),
          async (appid, msgType, payload) => {
            clearTimeout(timeout);
            // Check if we already sent the response to avoid double-sending on slow requests
            if (!res.headersSent) {
              const end = Date.now();
              console.log("match %s: %dms", matchId, end - start);
              const matchData: any = CMsgGCMatchDetailsResponse.decode(payload);
              // Community prediction match or other reason valve is blocking
              const isBlockedByValve = matchData.result === 15;
              const isExtremelyOldMatch =
                // DOTA_GAMEMODE_NONE, the original response is a number even though the returned response is a string after JSON.stringify()
                matchData.match?.game_mode === 0 &&
                matchData.match?.replay_salt === 0;
              const isMatchNotFound = matchData.result === 2;
              if (isBlockedByValve || isExtremelyOldMatch || isMatchNotFound) {
                let reason = "";
                if (isBlockedByValve) {
                  reason =
                    "Blocked by Valve (maybe community prediction match)";
                } else if (isExtremelyOldMatch) {
                  reason =
                    "Extremely old GC response format without replay salt";
                } else if (isMatchNotFound) {
                  reason = "Match ID not found";
                }
                // Send back 204 success with a specific header that tells us not to retry
                console.log(
                  "match %s: non-retryable reason: %s",
                  matchId,
                  reason,
                );
                res.setHeader("x-match-noretry", matchData.result);
                res.setHeader("x-noretry-reason", reason);
                res.statusCode = 204;
                res.end();
                return;
              }
              matchSuccesses += 1;
              // Reset on success
              matchAttempts.delete(rKey);
              // Compress and send
              try {
                const compressed = await gzip(JSON.stringify(matchData));
                res.setHeader("Content-Encoding", "gzip");
                res.end(compressed);
              } catch (e) {
                console.log(e);
                if (!res.headersSent) {
                  res.statusCode = 500;
                  res.end("error");
                }
              }
            }
          },
        );
      } else if (url.pathname.startsWith("/aliases")) {
        // example: 76561198048632981
        const keys = Array.from(clientMap.keys());
        const rKey = keys[Math.floor(Math.random() * keys.length)];
        const client = clientMap.get(rKey)!;
        aliasRequests += 1;
        const timeout = setTimeout(() => {
          if (!res.headersSent) {
            res.statusCode = 504;
            res.end("timeout");
          }
        }, 4000);
        client.getAliases(
          url.pathname.split("/")[2]?.split(","),
          async (err, aliases) => {
            clearTimeout(timeout);
            if (res.headersSent) {
              return;
            }
            if (err) {
              res.statusCode = 500;
              res.end(err.message || err);
              return;
            }
            aliasSuccesses += 1;
            try {
              const compressed = await gzip(JSON.stringify(aliases));
              if (!res.headersSent) {
                res.setHeader("Content-Encoding", "gzip");
                res.end(compressed);
              }
            } catch (e) {
              console.log(e);
              if (!res.headersSent) {
                res.statusCode = 500;
                res.end("error");
              }
            }
          },
        );
      } else {
        res.statusCode = 404;
        res.end("not found");
      }
    }
  } catch (e) {
    console.log(e);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.end("error");
    }
  }
});
server.listen(port, () => {
  console.log("[RETRIEVER] listening on %s", port);
});

let logOns: { accountName: string; password: string }[] | null = null;
if (config.SERVICE_REGISTRY_HOST) {
  // Fetch logons from remote
  while (!logOns?.length) {
    const logOnUrl =
      "https://" +
      config.SERVICE_REGISTRY_HOST +
      "/retrieverData?key=" +
      config.RETRIEVER_SECRET +
      "&count=" +
      numAccounts;
    console.log("logOnUrl: %s", logOnUrl);
    try {
      const resp = await fetch(logOnUrl, { signal: AbortSignal.timeout(5000) });
      if (resp.ok) {
        logOns = await resp.json();
        continue;
      }
      console.error("logOnUrl failed with status %s", resp.status);
    } catch (err) {
      console.error("logOnUrl fetch error:", err);
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
} else {
  // Generate logons from config
  let users = config.STEAM_USER.split(",");
  let passes = config.STEAM_PASS.split(",");
  logOns = users.map((u, i) => ({
    accountName: u,
    password: passes[i],
  }));
}
// Some logins may fail, and sometimes the Steam CM never returns a response
// So don't block on successful login and we'll just make sure we have at least one working with noneReady
logOns.forEach((logOnDetails) => {
  const client = new SteamClient();
  let relogTimeout: NodeJS.Timeout | undefined;
  client.on("loggedOn", () => {
    console.log("%s: loggedOn", logOnDetails.accountName);
    // Get our public IP from Steam
    publicIP = client.publicIP;
    // Launch Dota 2
    client.gamesPlayed(DOTA_APPID, true);
    clearTimeout(relogTimeout);
    relogTimeout = setTimeout(() => {
      // Relog if we don't successfully finish connecting
      console.log("%s: relogging", logOnDetails.accountName);
      client.relog();
    }, 5000);
  });
  client.on("appLaunched", (appid) => {
    client.sendToGC(
      appid,
      EGCBaseClientMsg.values.k_EMsgGCClientHello,
      {},
      Buffer.alloc(0),
    );
  });
  client.on("receivedFromGC", (appid, msgType, payload) => {
    // We'll get Hello response here
    console.log(
      `${logOnDetails.accountName}: Received message ${msgType} from GC ${appid} with ${payload.length} bytes`,
    );
    if (msgType === EGCBaseClientMsg.values.k_EMsgGCClientWelcome) {
      if (!client.steamID) {
        console.log("%s: client not connected", logOnDetails.accountName);
        return;
      }
      clearTimeout(relogTimeout);
      console.log(
        "%s: ready",
        logOnDetails.accountName,
        // client.steamID.toString(),
      );
      clientMap.set(logOnDetails.accountName, client);
    }
    // We can also handle other GC responses here if not using callbacks
  });
  client.on("steamGuard", (domain, callback) => {
    clearTimeout(relogTimeout);
    clientMap.delete(logOnDetails.accountName);
    console.log("Steam Guard code needed from email ending in " + domain);
    failedLogin.set(logOnDetails.accountName, "steamGuard");
    // callback(code);
  });
  client.on("disconnected", (eresult, msg) => {
    clearTimeout(relogTimeout);
    clientMap.delete(logOnDetails.accountName);
    console.log(
      "%s: disconnected (%s%s)",
      logOnDetails.accountName,
      SteamClient.EResult[eresult] ?? eresult,
      msg ? `: ${msg}` : "",
    );
  });
  client.on("error", (err: any) => {
    clearTimeout(relogTimeout);
    clientMap.delete(logOnDetails.accountName);
    console.error(err);
    failedLogin.set(
      logOnDetails.accountName,
      SteamClient.EResult[err.eresult] ?? err.message ?? String(err),
    );
  });
  client.logOn(logOnDetails);
});

function selfDestruct() {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  clearInterval(heartbeatInterval);
  console.log("shutting down");
  server.close(() => {
    process.exit(0);
  });
  setTimeout(() => {
    process.exit(0);
  }, 5000).unref();
}
process.on("SIGTERM", selfDestruct);
process.on("SIGINT", selfDestruct);
function getUptime() {
  return process.uptime();
}
function getOSUptime() {
  return os.uptime();
}
