/**
 * Minimal Steam WebSocket CM + IAuthenticationService + Game Coordinator client.
 * Zero external dependencies — uses only Node built-ins and svc/util/protobuf.ts.
 */
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import os from "node:os";
import zlib from "node:zlib";
import { ProtoRoot, type ProtoType } from "./protobuf.ts";

const PROTO_MASK = 0x80000000;
const JOBID_NONE = "18446744073709551615";
const PROTOCOL_VERSION = 65580;
const CLIENT_OS_TYPE_WIN11 = 20;

const EMsg = {
  Multi: 1,
  ServiceMethodResponse: 147,
  ServiceMethodCallFromClient: 151,
  ClientHeartBeat: 703,
  ClientLogOff: 706,
  ClientLogOnResponse: 751,
  ClientLoggedOff: 757,
  ClientGamesPlayedWithDataBlob: 5410,
  ClientToGC: 5452,
  ClientFromGC: 5453,
  ClientLogon: 5514,
  ClientAMGetPersonaNameHistory: 5570,
  ClientAMGetPersonaNameHistoryResponse: 5571,
  ServiceMethodCallFromClientNonAuthed: 9804,
  ClientHello: 9805,
} as const;

const EResultEntries: [string, number][] = [
  ["Invalid", 0],
  ["OK", 1],
  ["Fail", 2],
  ["NoConnection", 3],
  ["InvalidPassword", 5],
  ["LoggedInElsewhere", 6],
  ["InvalidProtocolVer", 7],
  ["InvalidParam", 8],
  ["FileNotFound", 9],
  ["Busy", 10],
  ["InvalidState", 11],
  ["InvalidName", 12],
  ["InvalidEmail", 13],
  ["DuplicateName", 14],
  ["AccessDenied", 15],
  ["Timeout", 16],
  ["Banned", 17],
  ["AccountNotFound", 18],
  ["InvalidSteamID", 19],
  ["ServiceUnavailable", 20],
  ["NotLoggedOn", 21],
  ["Pending", 22],
  ["EncryptionFailure", 23],
  ["InsufficientPrivilege", 24],
  ["LimitExceeded", 25],
  ["Revoked", 26],
  ["Expired", 27],
  ["AlreadyRedeemed", 28],
  ["DuplicateRequest", 29],
  ["AlreadyOwned", 30],
  ["IPNotFound", 31],
  ["PersistFailed", 32],
  ["LockingFailed", 33],
  ["LogonSessionReplaced", 34],
  ["ConnectFailed", 35],
  ["HandshakeFailed", 36],
  ["IOFailure", 37],
  ["RemoteDisconnect", 38],
  ["ShoppingCartNotFound", 39],
  ["Blocked", 40],
  ["Ignored", 41],
  ["NoMatch", 42],
  ["AccountDisabled", 43],
  ["ServiceReadOnly", 44],
  ["AccountNotFeatured", 45],
  ["AdministratorOK", 46],
  ["ContentVersion", 47],
  ["TryAnotherCM", 48],
  ["PasswordRequiredToKickSession", 49],
  ["AlreadyLoggedInElsewhere", 50],
  ["Suspended", 51],
  ["Cancelled", 52],
  ["DataCorruption", 53],
  ["DiskFull", 54],
  ["RemoteCallFailed", 55],
  ["PasswordUnset", 56],
  ["ExternalAccountUnlinked", 57],
  ["PSNTicketInvalid", 58],
  ["ExternalAccountAlreadyLinked", 59],
  ["RemoteFileConflict", 60],
  ["IllegalPassword", 61],
  ["SameAsPreviousValue", 62],
  ["AccountLogonDenied", 63],
  ["CannotUseOldPassword", 64],
  ["InvalidLoginAuthCode", 65],
  ["AccountLogonDeniedNoMail", 66],
  ["HardwareNotCapableOfIPT", 67],
  ["IPTInitError", 68],
  ["ParentalControlRestricted", 69],
  ["FacebookQueryError", 70],
  ["ExpiredLoginAuthCode", 71],
  ["IPLoginRestrictionFailed", 72],
  ["AccountLockedDown", 73],
  ["AccountLogonDeniedVerifiedEmailRequired", 74],
  ["NoMatchingURL", 75],
  ["BadResponse", 76],
  ["RequirePasswordReEntry", 77],
  ["ValueOutOfRange", 78],
  ["UnexpectedError", 79],
  ["Disabled", 80],
  ["InvalidCEGSubmission", 81],
  ["RestrictedDevice", 82],
  ["RegionLocked", 83],
  ["RateLimitExceeded", 84],
  ["AccountLoginDeniedNeedTwoFactor", 85],
  ["ItemDeleted", 86],
  ["AccountLoginDeniedThrottle", 87],
  ["TwoFactorCodeMismatch", 88],
  ["TwoFactorActivationCodeMismatch", 89],
  ["AccountAssociatedToMultiplePartners", 90],
  ["NotModified", 91],
  ["NoMobileDevice", 92],
  ["TimeNotSynced", 93],
  ["SMSCodeFailed", 94],
  ["AccountLimitExceeded", 95],
  ["AccountActivityLimitExceeded", 96],
  ["PhoneActivityLimitExceeded", 97],
  ["RefundToWallet", 98],
  ["EmailSendFailure", 99],
  ["NotSettled", 100],
  ["NeedCaptcha", 101],
  ["GSLTDenied", 102],
  ["GSOwnerDenied", 103],
  ["InvalidItemType", 104],
  ["IPBanned", 105],
  ["GSLTExpired", 106],
  ["InsufficientFunds", 107],
  ["TooManyPending", 108],
  ["NoSiteLicensesFound", 109],
  ["WGNetworkSendExceeded", 110],
  ["AccountNotFriends", 111],
  ["LimitedUserAccount", 112],
  ["CantRemoveItem", 113],
  ["AccountDeleted", 114],
  ["ExistingUserCancelledLicense", 115],
  ["CommunityCooldown", 116],
  ["NoLauncherSpecified", 117],
  ["MustAgreeToSSA", 118],
  ["LauncherMigrated", 119],
  ["SteamRealmMismatch", 120],
  ["InvalidSignature", 121],
  ["ParseFailure", 122],
  ["NoVerifiedPhone", 123],
  ["InsufficientBattery", 124],
  ["ChargerRequired", 125],
  ["CachedCredentialInvalid", 126],
  ["PhoneNumberIsVOIP", 127],
];

export const EResult: Record<string | number, any> = {};
for (const [name, code] of EResultEntries) {
  EResult[name] = code;
  EResult[code] = name;
}

const steamProtoRoot = ProtoRoot.fromJSON({
  nested: {
    CMsgIPAddress: {
      fields: {
        v4: { type: "fixed32", id: 1 },
        v6: { type: "bytes", id: 2 },
      },
    },
    CMsgProtoBufHeader: {
      fields: {
        steamid: { type: "fixed64", id: 1 },
        client_sessionid: { type: "int32", id: 2 },
        routing_appid: { type: "uint32", id: 3 },
        jobid_source: { type: "fixed64", id: 10 },
        jobid_target: { type: "fixed64", id: 11 },
        target_job_name: { type: "string", id: 12 },
        eresult: { type: "int32", id: 13 },
        error_message: { type: "string", id: 14 },
        realm: { type: "uint32", id: 32 },
      },
    },
    CMsgMulti: {
      fields: {
        size_unzipped: { type: "uint32", id: 1 },
        message_body: { type: "bytes", id: 2 },
      },
    },
    CMsgClientHello: {
      fields: {
        protocol_version: { type: "uint32", id: 1 },
      },
    },
    CMsgClientHeartBeat: {
      fields: {},
    },
    CMsgClientLogOff: {
      fields: {},
    },
    CMsgClientLoggedOff: {
      fields: {
        eresult: { type: "int32", id: 1 },
      },
    },
    CMsgClientLogon: {
      fields: {
        protocol_version: { type: "uint32", id: 1 },
        cell_id: { type: "uint32", id: 3 },
        client_language: { type: "string", id: 6 },
        client_os_type: { type: "uint32", id: 7 },
        should_remember_password: { type: "bool", id: 8 },
        obfuscated_private_ip: { type: "CMsgIPAddress", id: 11 },
        machine_id: { type: "bytes", id: 30 },
        chat_mode: { type: "uint32", id: 33 },
        machine_name: { type: "string", id: 96 },
        supports_rate_limit_response: { type: "bool", id: 102 },
        access_token: { type: "string", id: 108 },
      },
    },
    CMsgClientLogonResponse: {
      fields: {
        eresult: { type: "int32", id: 1 },
        legacy_out_of_game_heartbeat_seconds: { type: "int32", id: 2 },
        heartbeat_seconds: { type: "int32", id: 3 },
        cell_id: { type: "uint32", id: 7 },
        email_domain: { type: "string", id: 8 },
        public_ip: { type: "CMsgIPAddress", id: 15 },
        client_supplied_steamid: { type: "fixed64", id: 20 },
        client_instance_id: { type: "uint64", id: 27 },
      },
    },
    CMsgClientGamesPlayed: {
      fields: {
        games_played: { rule: "repeated", type: "GamePlayed", id: 1 },
      },
      nested: {
        GamePlayed: {
          fields: {
            game_id: { type: "fixed64", id: 2 },
          },
        },
      },
    },
    CMsgGCClient: {
      fields: {
        appid: { type: "uint32", id: 1 },
        msgtype: { type: "uint32", id: 2 },
        payload: { type: "bytes", id: 3 },
        steamid: { type: "fixed64", id: 4 },
      },
    },
    CMsgClientAMGetPersonaNameHistory: {
      fields: {
        id_count: { type: "int32", id: 1 },
        Ids: { rule: "repeated", type: "IdInstance", id: 2 },
      },
      nested: {
        IdInstance: {
          fields: {
            steamid: { type: "fixed64", id: 1 },
          },
        },
      },
    },
    CMsgClientAMGetPersonaNameHistoryResponse: {
      fields: {
        responses: { rule: "repeated", type: "NameTableInstance", id: 2 },
      },
      nested: {
        NameTableInstance: {
          fields: {
            eresult: { type: "int32", id: 1 },
            steamid: { type: "fixed64", id: 2 },
            names: { rule: "repeated", type: "NameInstance", id: 3 },
          },
          nested: {
            NameInstance: {
              fields: {
                name_since: { type: "fixed32", id: 1 },
                name: { type: "string", id: 2 },
              },
            },
          },
        },
      },
    },
    CAuthentication_GetPasswordRSAPublicKey_Request: {
      fields: {
        account_name: { type: "string", id: 1 },
      },
    },
    CAuthentication_GetPasswordRSAPublicKey_Response: {
      fields: {
        publickey_mod: { type: "string", id: 1 },
        publickey_exp: { type: "string", id: 2 },
        timestamp: { type: "uint64", id: 3 },
      },
    },
    CAuthentication_DeviceDetails: {
      fields: {
        device_friendly_name: { type: "string", id: 1 },
        platform_type: { type: "int32", id: 2 },
        os_type: { type: "int32", id: 3 },
        machine_id: { type: "bytes", id: 6 },
      },
    },
    CAuthentication_AllowedConfirmation: {
      fields: {
        confirmation_type: { type: "int32", id: 1 },
        associated_message: { type: "string", id: 2 },
      },
    },
    CAuthentication_BeginAuthSessionViaCredentials_Request: {
      fields: {
        account_name: { type: "string", id: 2 },
        encrypted_password: { type: "string", id: 3 },
        encryption_timestamp: { type: "uint64", id: 4 },
        remember_login: { type: "bool", id: 5 },
        persistence: { type: "int32", id: 7 },
        website_id: { type: "string", id: 8 },
        device_details: { type: "CAuthentication_DeviceDetails", id: 9 },
      },
    },
    CAuthentication_BeginAuthSessionViaCredentials_Response: {
      fields: {
        client_id: { type: "uint64", id: 1 },
        request_id: { type: "bytes", id: 2 },
        interval: { type: "float", id: 3 },
        allowed_confirmations: {
          rule: "repeated",
          type: "CAuthentication_AllowedConfirmation",
          id: 4,
        },
        steamid: { type: "uint64", id: 5 },
      },
    },
    CAuthentication_PollAuthSessionStatus_Request: {
      fields: {
        client_id: { type: "uint64", id: 1 },
        request_id: { type: "bytes", id: 2 },
      },
    },
    CAuthentication_PollAuthSessionStatus_Response: {
      fields: {
        new_client_id: { type: "uint64", id: 1 },
        refresh_token: { type: "string", id: 3 },
        access_token: { type: "string", id: 4 },
      },
    },
  },
}).resolveAll();

const P = {
  Header: steamProtoRoot.lookupType("CMsgProtoBufHeader"),
  Multi: steamProtoRoot.lookupType("CMsgMulti"),
  ClientHello: steamProtoRoot.lookupType("CMsgClientHello"),
  ClientHeartBeat: steamProtoRoot.lookupType("CMsgClientHeartBeat"),
  ClientLogOff: steamProtoRoot.lookupType("CMsgClientLogOff"),
  ClientLoggedOff: steamProtoRoot.lookupType("CMsgClientLoggedOff"),
  ClientLogon: steamProtoRoot.lookupType("CMsgClientLogon"),
  ClientLogonResponse: steamProtoRoot.lookupType("CMsgClientLogonResponse"),
  ClientGamesPlayed: steamProtoRoot.lookupType("CMsgClientGamesPlayed"),
  GCClient: steamProtoRoot.lookupType("CMsgGCClient"),
  GetPersonaNameHistory: steamProtoRoot.lookupType(
    "CMsgClientAMGetPersonaNameHistory",
  ),
  GetPersonaNameHistoryResponse: steamProtoRoot.lookupType(
    "CMsgClientAMGetPersonaNameHistoryResponse",
  ),
  GetRsaKeyReq: steamProtoRoot.lookupType(
    "CAuthentication_GetPasswordRSAPublicKey_Request",
  ),
  GetRsaKeyResp: steamProtoRoot.lookupType(
    "CAuthentication_GetPasswordRSAPublicKey_Response",
  ),
  BeginAuthReq: steamProtoRoot.lookupType(
    "CAuthentication_BeginAuthSessionViaCredentials_Request",
  ),
  BeginAuthResp: steamProtoRoot.lookupType(
    "CAuthentication_BeginAuthSessionViaCredentials_Response",
  ),
  PollAuthReq: steamProtoRoot.lookupType(
    "CAuthentication_PollAuthSessionStatus_Request",
  ),
  PollAuthResp: steamProtoRoot.lookupType(
    "CAuthentication_PollAuthSessionStatus_Response",
  ),
};

type CMServer = {
  endpoint: string;
  type: string;
  wtd_load: number;
};

let cachedCMList: { servers: CMServer[]; fetchedAt: number } | null = null;
let cmListInFlight: Promise<CMServer[]> | null = null;

async function getWebSocketCMServers(): Promise<CMServer[]> {
  if (cachedCMList && Date.now() - cachedCMList.fetchedAt < 5 * 60 * 1000) {
    return cachedCMList.servers;
  }
  if (!cmListInFlight) {
    cmListInFlight = (async () => {
      const resp = await fetch(
        "https://api.steampowered.com/ISteamDirectory/GetCMListForConnect/v1/?cmtype=websockets&format=json",
        { signal: AbortSignal.timeout(10000) },
      );
      if (!resp.ok) {
        throw new Error(`GetCMListForConnect failed: ${resp.status}`);
      }
      const json: any = await resp.json();
      const servers: CMServer[] = (json?.response?.serverlist ?? [])
        .filter((s: any) => s.type === "websockets" && s.endpoint)
        .sort((a: CMServer, b: CMServer) => a.wtd_load - b.wtd_load);
      if (!servers.length) {
        throw new Error("No WebSocket CM servers returned by Steam");
      }
      cachedCMList = { servers, fetchedAt: Date.now() };
      return servers;
    })().finally(() => {
      cmListInFlight = null;
    });
  }
  return cmListInFlight;
}

function hexToBase64Url(hex: string): string {
  const normalized = hex.length % 2 ? "0" + hex : hex;
  let buf = Buffer.from(normalized, "hex");
  while (buf.length > 1 && buf[0] === 0) {
    buf = buf.subarray(1);
  }
  return buf.toString("base64url");
}

function rsaEncryptPassword(
  password: string,
  modHex: string,
  expHex: string,
): string {
  const key = crypto.createPublicKey({
    key: {
      kty: "RSA",
      n: hexToBase64Url(modHex),
      e: hexToBase64Url(expHex),
    },
    format: "jwk",
  });
  return crypto
    .publicEncrypt(
      { key, padding: crypto.constants.RSA_PKCS1_PADDING },
      Buffer.from(password, "utf8"),
    )
    .toString("base64");
}

function sha1Hex(input: string): string {
  return crypto.createHash("sha1").update(input, "utf8").digest("hex");
}

function createMachineId(seed: string): Buffer {
  // BinaryKV MessageObject with BB3, FF2, 3B3 SHA-1 hashes (155 bytes)
  const parts: Buffer[] = [
    Buffer.from([0]),
    Buffer.from("MessageObject\0", "utf8"),
    Buffer.from([1]),
    Buffer.from("BB3\0", "utf8"),
    Buffer.from(sha1Hex(`bb3:${seed}`) + "\0", "utf8"),
    Buffer.from([1]),
    Buffer.from("FF2\0", "utf8"),
    Buffer.from(sha1Hex(`ff2:${seed}`) + "\0", "utf8"),
    Buffer.from([1]),
    Buffer.from("3B3\0", "utf8"),
    Buffer.from(sha1Hex(`3b3:${seed}`) + "\0", "utf8"),
    Buffer.from([8, 8]),
  ];
  return Buffer.concat(parts);
}

function intToIpv4(num: number): string {
  return [
    (num >>> 24) & 0xff,
    (num >>> 16) & 0xff,
    (num >>> 8) & 0xff,
    num & 0xff,
  ].join(".");
}

function makeEResultError(eresult: number, message?: string): Error & {
  eresult: number;
} {
  const err = new Error(
    message || EResult[eresult] || `EResult ${eresult}`,
  ) as Error & { eresult: number };
  err.eresult = eresult;
  return err;
}

export type LogOnDetails = {
  accountName: string;
  password: string;
};

type JobHandler = (body: Buffer, header: Record<string, any>) => void;
type GCJobHandler = (appid: number, msgType: number, payload: Buffer) => void;

export class SteamClient extends EventEmitter {
  static EResult = EResult;

  publicIP = "";
  steamID: string | null = null;

  private _ws: WebSocket | null = null;
  private _sessionID = 0;
  private _tempSteamID: string | null = null;
  private _refreshToken: string | null = null;
  private _machineId: Buffer | null = null;
  private _logOnDetails: LogOnDetails | null = null;
  private _heartbeatTimer: NodeJS.Timeout | null = null;
  private _logonTimeout: NodeJS.Timeout | null = null;
  private _reconnectTimer: NodeJS.Timeout | null = null;
  private _jobSeq = 0;
  private _gcJobSeq = 0;
  private _jobs = new Map<string, JobHandler>();
  private _gcJobs = new Map<string, GCJobHandler>();
  private _loggingOff = false;
  private _relogging = false;

  logOn(details: LogOnDetails) {
    this._logOnDetails = details;
    this._machineId = createMachineId(details.accountName);
    this._loggingOff = false;
    this._relogging = false;
    void this._connect();
  }

  logOff() {
    this._loggingOff = true;
    this._clearTimers();
    if (this._ws && this._ws.readyState === WebSocket.OPEN && this.steamID) {
      this._sendProto(EMsg.ClientLogOff, P.ClientLogOff, {});
    }
    this._closeSocket();
    this.steamID = null;
    this._sessionID = 0;
  }

  relog() {
    if (!this._logOnDetails) {
      return;
    }
    this._relogging = true;
    this._clearTimers();
    if (this._ws && this._ws.readyState === WebSocket.OPEN && this.steamID) {
      this._sendProto(EMsg.ClientLogOff, P.ClientLogOff, {});
    }
    this._closeSocket();
    this.steamID = null;
    this._sessionID = 0;
    this._reconnectTimer = setTimeout(() => {
      this._relogging = false;
      void this._connect();
    }, 1000);
  }

  gamesPlayed(apps: number | number[], _force?: boolean) {
    const list = Array.isArray(apps) ? apps : [apps];
    this._sendProto(EMsg.ClientGamesPlayedWithDataBlob, P.ClientGamesPlayed, {
      games_played: list.map((appid) => ({ game_id: appid })),
    });
    for (const appid of list) {
      this.emit("appLaunched", appid);
    }
  }

  sendToGC(
    appid: number,
    msgType: number,
    protoBufHeader: Record<string, any> | null,
    payload: Buffer,
    callback?: GCJobHandler,
  ) {
    if (!this._ws || this._ws.readyState !== WebSocket.OPEN || !this.steamID) {
      return;
    }
    let sourceJobId = JOBID_NONE;
    if (typeof callback === "function") {
      sourceJobId = String(++this._gcJobSeq);
      this._gcJobs.set(sourceJobId, callback);
      // Evict unfulfilled GC callback after 15s to prevent leaks
      setTimeout(() => {
        this._gcJobs.delete(sourceJobId);
      }, 15000).unref();
    }

    const maskedMsgType = (msgType | PROTO_MASK) >>> 0;
    const innerHdr = P.Header.encode({
      ...(protoBufHeader ?? {}),
      jobid_source: sourceJobId,
    });
    const gcPayload = Buffer.allocUnsafe(8 + innerHdr.length + payload.length);
    gcPayload.writeUInt32LE(maskedMsgType, 0);
    gcPayload.writeInt32LE(innerHdr.length, 4);
    gcPayload.set(innerHdr, 8);
    gcPayload.set(payload, 8 + innerHdr.length);

    this._sendProto(
      EMsg.ClientToGC,
      P.GCClient,
      {
        appid,
        msgtype: maskedMsgType,
        payload: gcPayload,
      },
      { routing_appid: appid },
    );
  }

  getAliases(
    userSteamIDs: string | string[] | undefined,
    callback: (
      err: Error | null,
      aliases?: Record<string, { name: string; name_since: Date }[]>,
    ) => void,
  ) {
    const list = (
      Array.isArray(userSteamIDs) ? userSteamIDs : userSteamIDs ? [userSteamIDs] : []
    ).filter(Boolean);
    if (!this._ws || this._ws.readyState !== WebSocket.OPEN || !this.steamID) {
      callback(new Error("Not connected to Steam"));
      return;
    }

    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        callback(new Error("Request timed out"));
      }
    }, 10000);

    this._sendProto(
      EMsg.ClientAMGetPersonaNameHistory,
      P.GetPersonaNameHistory,
      {
        id_count: list.length,
        Ids: list.map((steamid) => ({ steamid })),
      },
      undefined,
      (bodyBuf) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        try {
          const decoded = P.GetPersonaNameHistoryResponse.decode(bodyBuf);
          const result: Record<string, { name: string; name_since: Date }[]> =
            {};
          for (const resp of decoded.responses ?? []) {
            if (resp.eresult !== EResult.OK) {
              callback(makeEResultError(resp.eresult));
              return;
            }
            result[String(resp.steamid)] = (resp.names ?? []).map(
              (entry: any) => ({
                name: entry.name,
                name_since: new Date(Number(entry.name_since) * 1000),
              }),
            );
          }
          callback(null, result);
        } catch (err: any) {
          callback(err instanceof Error ? err : new Error(String(err)));
        }
      },
    );
  }

  private async _connect() {
    if (this._loggingOff || !this._logOnDetails) {
      return;
    }
    this._clearTimers();
    this._closeSocket();

    let endpoint: string;
    try {
      const servers = await getWebSocketCMServers();
      const top = servers.slice(0, Math.min(5, servers.length));
      endpoint = top[Math.floor(Math.random() * top.length)].endpoint;
    } catch (err: any) {
      this._scheduleReconnect();
      return;
    }

    const ws = new WebSocket(`wss://${endpoint}/cmsocket/`);
    ws.binaryType = "arraybuffer";
    this._ws = ws;

    ws.addEventListener("open", () => {
      if (this._ws !== ws) {
        return;
      }
      void this._onOpen(ws);
    });

    ws.addEventListener("message", (event) => {
      if (this._ws !== ws) {
        return;
      }
      const data = event.data;
      if (data instanceof ArrayBuffer) {
        this._handlePacket(Buffer.from(data));
      } else if (ArrayBuffer.isView(data)) {
        this._handlePacket(
          Buffer.from(data.buffer, data.byteOffset, data.byteLength),
        );
      }
    });

    ws.addEventListener("error", () => {
      // Close event always follows; handled there
    });

    ws.addEventListener("close", () => {
      if (this._ws !== ws) {
        return;
      }
      this._ws = null;
      this._clearTimers();
      this._jobs.clear();
      this._gcJobs.clear();
      const wasLoggedOn = Boolean(this.steamID);
      this.steamID = null;
      this._sessionID = 0;
      if (!this._loggingOff && !this._relogging) {
        if (wasLoggedOn) {
          this.emit("disconnected", EResult.NoConnection, "WebSocket closed");
        }
        this._scheduleReconnect();
      }
    });
  }

  private async _onOpen(ws: WebSocket) {
    if (!this._logOnDetails) {
      return;
    }
    try {
      this._sendProto(EMsg.ClientHello, P.ClientHello, {
        protocol_version: PROTOCOL_VERSION,
      });

      if (!this._refreshToken || !this._tempSteamID) {
        const authed = await this._authenticate(this._logOnDetails);
        if (!authed || this._ws !== ws) {
          return;
        }
      }

      this._logonTimeout = setTimeout(() => {
        if (this._ws === ws && !this.steamID) {
          this._closeSocket();
          this._scheduleReconnect();
        }
      }, 10000);

      this._sendProto(EMsg.ClientLogon, P.ClientLogon, {
        protocol_version: PROTOCOL_VERSION,
        client_os_type: CLIENT_OS_TYPE_WIN11,
        client_language: "english",
        should_remember_password: true,
        supports_rate_limit_response: true,
        machine_name: "",
        machine_id: this._machineId,
        obfuscated_private_ip: { v4: 0 },
        chat_mode: 2,
        access_token: this._refreshToken,
      });
    } catch (err: any) {
      this._closeSocket();
      const eresult = err?.eresult ?? EResult.ServiceUnavailable;
      if (
        eresult === EResult.Fail ||
        eresult === EResult.ServiceUnavailable ||
        eresult === EResult.TryAnotherCM
      ) {
        this._scheduleReconnect();
      } else {
        this.emit("error", makeEResultError(eresult, err?.message));
      }
    }
  }

  private async _authenticate(details: LogOnDetails): Promise<boolean> {
    const rsaResp = await this._callNonAuthedService(
      "Authentication.GetPasswordRSAPublicKey#1",
      P.GetRsaKeyReq,
      { account_name: details.accountName },
      P.GetRsaKeyResp,
    );

    const encryptedPassword = rsaEncryptPassword(
      details.password,
      rsaResp.publickey_mod,
      rsaResp.publickey_exp,
    );

    const beginResp = await this._callNonAuthedService(
      "Authentication.BeginAuthSessionViaCredentials#1",
      P.BeginAuthReq,
      {
        account_name: details.accountName,
        encrypted_password: encryptedPassword,
        encryption_timestamp: rsaResp.timestamp,
        remember_login: true,
        persistence: 1, // Persistent
        website_id: "Client",
        device_details: {
          device_friendly_name: os.hostname(),
          platform_type: 1, // SteamClient
          os_type: CLIENT_OS_TYPE_WIN11,
          machine_id: this._machineId,
        },
      },
      P.BeginAuthResp,
    );

    const confirmations: {
      confirmation_type: number;
      associated_message?: string;
    }[] = beginResp.allowed_confirmations ?? [];
    const needsGuard =
      confirmations.length > 0 &&
      !confirmations.some((c) => c.confirmation_type === 1);
    if (needsGuard) {
      const emailConf = confirmations.find((c) => c.confirmation_type === 2);
      this._loggingOff = true;
      this._closeSocket();
      this.emit(
        "steamGuard",
        emailConf?.associated_message || null,
        () => {},
        false,
      );
      return false;
    }

    const pollIntervalMs = Math.max(
      Math.round((beginResp.interval || 1) * 1000),
      500,
    );
    let clientId = beginResp.client_id;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const pollResp = await this._callNonAuthedService(
        "Authentication.PollAuthSessionStatus#1",
        P.PollAuthReq,
        {
          client_id: clientId,
          request_id: beginResp.request_id,
        },
        P.PollAuthResp,
      );
      if (pollResp.new_client_id && pollResp.new_client_id !== "0") {
        clientId = pollResp.new_client_id;
      }
      if (pollResp.refresh_token) {
        this._refreshToken = pollResp.refresh_token;
        this._tempSteamID = String(beginResp.steamid);
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }

    throw makeEResultError(
      EResult.Timeout,
      "Timed out waiting for Steam auth session",
    );
  }

  private _callNonAuthedService(
    targetJobName: string,
    reqType: ProtoType,
    reqData: Record<string, any>,
    respType: ProtoType,
  ): Promise<Record<string, any>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(makeEResultError(EResult.Timeout, `${targetJobName} timed out`));
      }, 10000);

      this._sendProto(
        EMsg.ServiceMethodCallFromClientNonAuthed,
        reqType,
        reqData,
        { target_job_name: targetJobName, realm: 1 },
        (bodyBuf, hdr) => {
          clearTimeout(timer);
          const eresult = hdr.eresult ?? EResult.OK;
          if (eresult !== EResult.OK) {
            reject(makeEResultError(eresult, hdr.error_message));
            return;
          }
          try {
            resolve(respType.decode(bodyBuf));
          } catch (err) {
            reject(err);
          }
        },
      );
    });
  }

  private _sendProto(
    emsg: number,
    protoType: ProtoType,
    data: Record<string, any>,
    extraHeader?: Record<string, any>,
    callback?: JobHandler,
  ) {
    if (!this._ws || this._ws.readyState !== WebSocket.OPEN) {
      return;
    }

    let jobidSource = JOBID_NONE;
    if (callback) {
      jobidSource = String(++this._jobSeq);
      this._jobs.set(jobidSource, callback);
    }

    const isNonAuthed =
      emsg === EMsg.ClientHello ||
      emsg === EMsg.ServiceMethodCallFromClientNonAuthed;
    const protoHeader: Record<string, any> = {
      ...extraHeader,
      client_sessionid: isNonAuthed ? 0 : this._sessionID,
      steamid: isNonAuthed ? "0" : (this.steamID ?? this._tempSteamID ?? "0"),
      jobid_source: jobidSource,
      jobid_target: JOBID_NONE,
    };

    const hdrBytes = P.Header.encode(protoHeader);
    const bodyBytes = protoType.encode(data);
    const frame = Buffer.allocUnsafe(8 + hdrBytes.length + bodyBytes.length);
    frame.writeUInt32LE((emsg | PROTO_MASK) >>> 0, 0);
    frame.writeInt32LE(hdrBytes.length, 4);
    frame.set(hdrBytes, 8);
    frame.set(bodyBytes, 8 + hdrBytes.length);
    this._ws.send(frame);
  }

  private _handlePacket(buf: Buffer) {
    if (buf.length < 8) {
      return;
    }
    const rawEMsg = buf.readUInt32LE(0);
    const emsg = rawEMsg & ~PROTO_MASK;
    const isProto = (rawEMsg & PROTO_MASK) !== 0;

    if (!isProto) {
      // All messages we care about on WebSocket CM use protobuf headers
      return;
    }

    const hdrLen = buf.readUInt32LE(4);
    if (buf.length < 8 + hdrLen) {
      return;
    }
    const header = P.Header.decode(buf.subarray(8, 8 + hdrLen));
    const bodyBuf = buf.subarray(8 + hdrLen);

    if (
      header.client_sessionid &&
      header.steamid &&
      header.steamid !== "0"
    ) {
      this._sessionID = header.client_sessionid;
      this.steamID = String(header.steamid);
    }

    if (emsg === EMsg.Multi) {
      const multi = P.Multi.decode(bodyBuf);
      let payload: Buffer = Buffer.from(multi.message_body);
      if (multi.size_unzipped) {
        payload = zlib.gunzipSync(payload);
      }
      let offset = 0;
      while (offset + 4 <= payload.length) {
        const subSize = payload.readUInt32LE(offset);
        offset += 4;
        if (offset + subSize > payload.length) {
          break;
        }
        this._handlePacket(payload.subarray(offset, offset + subSize));
        offset += subSize;
      }
      return;
    }

    const targetJobId = header.jobid_target ? String(header.jobid_target) : "";
    if (targetJobId && targetJobId !== JOBID_NONE) {
      const jobCb = this._jobs.get(targetJobId);
      if (jobCb) {
        this._jobs.delete(targetJobId);
        jobCb(bodyBuf, header);
        return;
      }
    }

    if (emsg === EMsg.ClientLogOnResponse) {
      const resp = P.ClientLogonResponse.decode(bodyBuf);
      this._handleLogOnResponse(resp);
    } else if (emsg === EMsg.ClientLoggedOff) {
      const resp = P.ClientLoggedOff.decode(bodyBuf);
      this._handleLoggedOff(resp.eresult ?? EResult.Fail);
    } else if (emsg === EMsg.ClientFromGC) {
      const gc = P.GCClient.decode(bodyBuf);
      this._handleFromGC(gc);
    }
  }

  private _handleLogOnResponse(body: Record<string, any>) {
    if (this._logonTimeout) {
      clearTimeout(this._logonTimeout);
      this._logonTimeout = null;
    }

    const eresult: number = body.eresult ?? EResult.Fail;
    if (eresult === EResult.OK) {
      if (!this.steamID && body.client_supplied_steamid) {
        this.steamID = String(body.client_supplied_steamid);
      }
      this.publicIP = body.public_ip?.v4 ? intToIpv4(body.public_ip.v4) : "";
      const heartbeatSec =
        body.heartbeat_seconds ||
        body.legacy_out_of_game_heartbeat_seconds ||
        30;
      this._heartbeatTimer = setInterval(() => {
        this._sendProto(EMsg.ClientHeartBeat, P.ClientHeartBeat, {});
      }, heartbeatSec * 1000);
      this.emit("loggedOn", body);
    } else if (
      eresult === EResult.AccountLogonDenied ||
      eresult === EResult.AccountLoginDeniedNeedTwoFactor
    ) {
      this._loggingOff = true;
      this._closeSocket();
      this.emit(
        "steamGuard",
        eresult === EResult.AccountLogonDenied
          ? (body.email_domain ?? null)
          : null,
        () => {},
        false,
      );
    } else if (
      eresult === EResult.Fail ||
      eresult === EResult.ServiceUnavailable ||
      eresult === EResult.TryAnotherCM
    ) {
      this._closeSocket();
      this._scheduleReconnect();
    } else {
      this._loggingOff = true;
      this._closeSocket();
      this.emit("error", makeEResultError(eresult));
    }
  }

  private _handleLoggedOff(eresult: number) {
    this._clearTimers();
    const wasLoggedOn = Boolean(this.steamID);
    this.steamID = null;
    this._sessionID = 0;
    this._closeSocket();

    if (
      eresult === EResult.Fail ||
      eresult === EResult.NoConnection ||
      eresult === EResult.ServiceUnavailable ||
      eresult === EResult.TryAnotherCM
    ) {
      if (wasLoggedOn) {
        this.emit("disconnected", eresult, EResult[eresult] ?? String(eresult));
      }
      this._scheduleReconnect();
    } else {
      this._loggingOff = true;
      this.emit("error", makeEResultError(eresult));
    }
  }

  private _handleFromGC(body: Record<string, any>) {
    const rawMsgType: number = body.msgtype ?? 0;
    const msgType = rawMsgType & ~PROTO_MASK;
    const rawPayload: Buffer = Buffer.from(body.payload ?? []);
    if (rawPayload.length < 8) {
      return;
    }

    let targetJobId = JOBID_NONE;
    let payload: Buffer;
    if (rawMsgType & PROTO_MASK) {
      const hdrLen = rawPayload.readInt32LE(4);
      if (rawPayload.length < 8 + hdrLen) {
        return;
      }
      const protoHdr = P.Header.decode(rawPayload.subarray(8, 8 + hdrLen));
      targetJobId = protoHdr.jobid_target
        ? String(protoHdr.jobid_target)
        : JOBID_NONE;
      payload = rawPayload.subarray(8 + hdrLen);
    } else {
      payload = rawPayload.subarray(18);
    }

    if (targetJobId !== JOBID_NONE) {
      const cb = this._gcJobs.get(targetJobId);
      if (cb) {
        this._gcJobs.delete(targetJobId);
        cb(body.appid, msgType, payload);
        return;
      }
    }
    this.emit("receivedFromGC", body.appid, msgType, payload);
  }

  private _scheduleReconnect() {
    if (this._loggingOff || this._reconnectTimer) {
      return;
    }
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      void this._connect();
    }, 2000);
  }

  private _clearTimers() {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
    if (this._logonTimeout) {
      clearTimeout(this._logonTimeout);
      this._logonTimeout = null;
    }
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  private _closeSocket() {
    if (this._ws) {
      const ws = this._ws;
      this._ws = null;
      try {
        ws.close();
      } catch {}
    }
  }
}

export default SteamClient;
