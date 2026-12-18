const EMPTY_BODY_HASH = "47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU";
const PKCS8_ED25519_PREFIX = "302e020100300506032b657004220420";
const CACHE_TTL_SECONDS = 24 * 60 * 60;

export interface ExnessEnv {
  CACHE: KVNamespace;
  EXNESS_API_KEY?: string;
  EXNESS_SECRET_KEY?: string;
  EXNESS_ACCOUNT_ID?: string;
  EXNESS_DISCOVERY_BASE_URL?: string;
  XAU_DEMO_TRADING_ENABLED?: string;
  EXNESS_TRADING_FULL_ACCESS_CONFIRMED?: string;
}

export function isExnessTradingFullAccessConfirmed(env: Pick<ExnessEnv, "EXNESS_TRADING_FULL_ACCESS_CONFIRMED">): boolean {
  return env.EXNESS_TRADING_FULL_ACCESS_CONFIRMED === "true";
}

type JsonObject = Record<string, unknown>;

function normalizeExnessId(value: unknown): string | null {
  if (typeof value === "string" && /^[0-9]{1,30}$/.test(value)) return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  return null;
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function hexToBytes(value: string): Uint8Array {
  if (!/^[a-fA-F0-9]+$/.test(value) || value.length % 2 !== 0) {
    throw new Error("invalid_private_key_format");
  }
  const bytes = new Uint8Array(value.length / 2);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

function privateKeyMaterial(secret: string): { pkcs8: Uint8Array; expectedPublicKey?: Uint8Array } {
  const trimmed = secret.trim();
  const compactHex = trimmed.replace(/\s/g, "");
  if (/^[a-fA-F0-9]{128}$/.test(compactHex)) {
    const keyBytes = hexToBytes(compactHex);
    const seed = keyBytes.slice(0, 32);
    return {
      pkcs8: hexToBytes(PKCS8_ED25519_PREFIX + Array.from(seed, b => b.toString(16).padStart(2, "0")).join("")),
      expectedPublicKey: keyBytes.slice(32)
    };
  }
  const pem = trimmed.match(/^-----BEGIN PRIVATE KEY-----\s*([\s\S]+?)\s*-----END PRIVATE KEY-----$/);
  if (pem) {
    const binary = atob(pem[1].replace(/\s/g, ""));
    return { pkcs8: Uint8Array.from(binary, char => char.charCodeAt(0)) };
  }
  throw new Error("unsupported_private_key_format");
}

async function importSigningKey(secret: string): Promise<CryptoKey> {
  const material = privateKeyMaterial(secret);
  const privateKey = await crypto.subtle.importKey(
    "pkcs8",
    material.pkcs8,
    { name: "Ed25519" },
    false,
    ["sign"]
  );
  if (material.expectedPublicKey) {
    const publicKey = await crypto.subtle.importKey(
      "raw",
      material.expectedPublicKey,
      { name: "Ed25519" },
      false,
      ["verify"]
    );
    const challenge = new TextEncoder().encode("exness-ed25519-key-pair-check");
    const signature = await crypto.subtle.sign("Ed25519", privateKey, challenge);
    if (!await crypto.subtle.verify("Ed25519", publicKey, signature, challenge)) {
      throw new Error("invalid_private_key_format");
    }
  }
  return privateKey;
}

async function signedGetHeaders(apiKey: string, signingKey: CryptoKey, path: string): Promise<Headers> {
  const timestamp = Date.now();
  const payload = {
    api_key: apiKey,
    idempotency_key: "",
    timestamp,
    sign_version: 1,
    method: "GET",
    path,
    body_hash: EMPTY_BODY_HASH
  };
  const payloadBytes = new TextEncoder().encode(JSON.stringify(payload));
  const signature = new Uint8Array(await crypto.subtle.sign("Ed25519", signingKey, payloadBytes));
  const headers = new Headers({
    "accept": "application/json",
    "user-agent": "Paperclip-XAUUSD-Demo-ReadOnly/0.1",
    "EXN-API-KEY": apiKey,
    "EXN-TIMESTAMP": String(timestamp),
    "EXN-SIGN-VERSION": "1",
    "EXN-IDEMPOTENCY-KEY": "",
    "EXN-DATA": base64Url(payloadBytes),
    "EXN-SIGN": base64Url(signature)
  });
  return headers;
}

function safeHttpsUrl(value: string, allowedHosts?: string[]): URL {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || (url.pathname !== "" && url.pathname !== "/") || url.search || url.hash || (url.port !== "" && url.port !== "443")) {
    throw new Error("invalid_https_endpoint");
  }
  if (allowedHosts && !allowedHosts.includes(url.hostname.toLowerCase())) {
    throw new Error("unrecognized_exness_gateway");
  }
  return url;
}

function normalizeAccessPoint(value: unknown): string {
  if (typeof value !== "string" || !value) throw new Error("discovery_missing_access_point");
  const url = safeHttpsUrl(value);
  const host = url.hostname.toLowerCase();
  if (host !== "exness.com" && !host.endsWith(".exness.com")) {
    throw new Error("unrecognized_exness_access_point");
  }
  return url.origin;
}

async function fetchSignedJson(host: string, path: string, apiKey: string, signingKey: CryptoKey): Promise<JsonObject> {
  const response = await fetch(host + path, {
    method: "GET",
    headers: await signedGetHeaders(apiKey, signingKey, path),
    redirect: "manual",
    signal: AbortSignal.timeout(15000)
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error = body !== null && typeof body === "object" ? body as JsonObject : {};
    const code = typeof error.code === "number" ? error.code : undefined;
    const errorMessage = typeof error.error_message === "string" ? error.error_message : undefined;
    throw new ExnessHttpError(response.status, code, errorMessage);
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("invalid_exness_json_response");
  }
  return body as JsonObject;
}

interface ExnessConnection {
  accountId: string;
  apiKey: string;
  signingKey: CryptoKey;
  accessPoint: string;
}

async function resolveExnessConnection(env: ExnessEnv): Promise<ExnessConnection> {
  const apiKey = env.EXNESS_API_KEY?.trim();
  const privateKeyText = env.EXNESS_SECRET_KEY;
  const accountId = env.EXNESS_ACCOUNT_ID?.trim();
  const gatewayText = env.EXNESS_DISCOVERY_BASE_URL?.trim();
  if (!apiKey || !privateKeyText || !accountId || !gatewayText) throw new Error("exness_secrets_missing");
  if (!/^[1-9][0-9]{0,19}$/.test(accountId) || BigInt(accountId) > 18446744073709551615n) throw new Error("invalid_account_id_format");
  const gateway = safeHttpsUrl(gatewayText, ["api.exness.com", "api.exness-api.com"]).origin;
  const signingKey = await importSigningKey(privateKeyText);
  const cacheKey = "exness:access-point:v1:" + accountId;
  let accessPoint = await env.CACHE.get(cacheKey);
  if (accessPoint) {
    try { accessPoint = normalizeAccessPoint(accessPoint); } catch { accessPoint = null; }
  }
  if (!accessPoint) {
    const discoveryPath = "/v1/trading/access-point?account_id=" + accountId;
    const discovery = await fetchSignedJson(gateway, discoveryPath, apiKey, signingKey);
    if (discovery.account_id !== accountId) throw new Error("discovery_account_id_mismatch");
    accessPoint = normalizeAccessPoint(discovery.access_point);
    await env.CACHE.put(cacheKey, accessPoint, { expirationTtl: CACHE_TTL_SECONDS });
  }
  return { accountId, apiKey, signingKey, accessPoint };
}

async function signedPostJson(
  host: string,
  path: string,
  apiKey: string,
  signingKey: CryptoKey,
  body: JsonObject,
  idempotencyKey: string
): Promise<JsonObject> {
  if (!/^[A-Za-z0-9._~-]{5,128}$/.test(idempotencyKey)) throw new Error("invalid_idempotency_key");
  const bodyText = JSON.stringify(body);
  const bodyHash = base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(bodyText))));
  const timestamp = Date.now();
  const payload = {
    api_key: apiKey,
    idempotency_key: idempotencyKey,
    timestamp,
    sign_version: 1,
    method: "POST",
    path,
    body_hash: bodyHash
  };
  const payloadBytes = new TextEncoder().encode(JSON.stringify(payload));
  const signature = new Uint8Array(await crypto.subtle.sign("Ed25519", signingKey, payloadBytes));
  const headers = new Headers({
    "accept": "application/json",
    "content-type": "application/json",
    "user-agent": "Paperclip-XAUUSD-DEMO/0.1",
    "EXN-API-KEY": apiKey,
    "EXN-TIMESTAMP": String(timestamp),
    "EXN-SIGN-VERSION": "1",
    "EXN-IDEMPOTENCY-KEY": idempotencyKey,
    "EXN-DATA": base64Url(payloadBytes),
    "EXN-SIGN": base64Url(signature)
  });
  const response = await fetch(host + path, {
    method: "POST",
    headers,
    body: bodyText,
    redirect: "manual",
    signal: AbortSignal.timeout(15000)
  });
  const result: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error = result && typeof result === "object" ? result as JsonObject : {};
    throw new ExnessHttpError(
      response.status,
      typeof error.code === "number" ? error.code : undefined,
      typeof error.error_message === "string" ? error.error_message : undefined
    );
  }
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("invalid_exness_json_response");
  return result as JsonObject;
}

export interface DemoXauOrderInput {
  signalId: string;
  side: "BUY" | "SELL";
  volumeLots: number;
  stopLossPrice: number;
  takeProfitPrice: number;
  pointDigits: number;
  liveBid: number;
  liveAsk: number;
  liveTickTimestamp: string;
  maxRiskUsd: number;
}

export interface DemoXauOrderResult {
  status: "DISABLED" | "BLOCKED_STALE_TICK" | "BLOCKED_NOT_DEMO" | "BLOCKED_ACCOUNT" |
    "BLOCKED_POSITION" | "BLOCKED_INSTRUMENT" | "BLOCKED_PRICE" | "BLOCKED_PERMISSION" |
    "PENDING" | "CONFIRMED" | "REJECTED" | "FAILED" | "UNKNOWN";
  operationId?: string;
  positionId?: string;
  idempotencyKey: string;
  errorCode?: number;
  errorMessage?: string;
  entryPrice?: number;
  stopLossPrice?: number;
  takeProfitPrice?: number;
  liveTickTimestamp?: string;
}

export async function getExnessStrategyReconciliationData(env: ExnessEnv, from: string): Promise<{ openPositionIds: string[]; openPositions: JsonObject[]; deals: JsonObject[] }> {
  const fromTime = Date.parse(from);
  if (!Number.isFinite(fromTime) || fromTime >= Date.now()) throw new Error("invalid_history_from");
  const connection = await resolveExnessConnection(env);
  const snapshot = await fetchSignedJson(
    connection.accessPoint,
    "/v1/trading/accounts/" + connection.accountId + "/snapshot",
    connection.apiKey,
    connection.signingKey
  );
  const positions = Array.isArray(snapshot.positions) ? snapshot.positions as JsonObject[] : null;
  if (!positions) throw new Error("exness_positions_snapshot_unavailable");
  const openPositions = positions.filter(position => position.state === "open");
  const openPositionIds = openPositions
    .map(position => normalizeExnessId(position.position_id))
    .filter((id): id is string => id !== null);
  const deals: JsonObject[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 20; page += 1) {
    const params = cursor
      ? new URLSearchParams({ cursor, limit: "200" })
      : new URLSearchParams({ from: new Date(fromTime).toISOString(), to: new Date().toISOString(), limit: "200", instrument: "XAUUSD" });
    const path = "/v1/history/accounts/" + connection.accountId + "/deals?" + params.toString();
    const response = await fetchSignedJson(connection.accessPoint, path, connection.apiKey, connection.signingKey);
    const items = Array.isArray(response.items) ? response.items as JsonObject[] : null;
    if (!items) throw new Error("exness_deals_history_schema_unrecognized");
    deals.push(...items);
    const next = typeof response.next_cursor === "string" && response.next_cursor ? response.next_cursor : null;
    if (!next) return { openPositionIds, openPositions, deals };
    cursor = next;
  }
  throw new Error("exness_deals_history_page_limit_exceeded");
}

export async function getExnessOperationStatus(env: ExnessEnv, operationId: string): Promise<JsonObject> {
  if (!/^[0-9]{1,20}$/.test(operationId)) throw new Error("invalid_operation_id");
  const connection = await resolveExnessConnection(env);
  const path = "/v1/trading/accounts/" + connection.accountId + "/operations/" + operationId;
  return fetchSignedJson(connection.accessPoint, path, connection.apiKey, connection.signingKey);
}

export async function submitDemoXauPosition(
  env: ExnessEnv,
  input: DemoXauOrderInput
): Promise<DemoXauOrderResult> {
  const idempotencyKey = "xau-" + input.signalId.replace(/[^A-Za-z0-9._~-]/g, "");
  if (env.XAU_DEMO_TRADING_ENABLED !== "true") return { status: "DISABLED", idempotencyKey };
  const tickTime = Date.parse(input.liveTickTimestamp);
  const tickAge = Date.now() - tickTime;
  if (!Number.isFinite(tickTime) || tickAge < -1000 || tickAge > 3000 ||
      !Number.isFinite(input.liveBid) || !Number.isFinite(input.liveAsk) ||
      input.liveBid <= 0 || input.liveAsk < input.liveBid || input.liveAsk - input.liveBid > 0.3) {
    return { status: "BLOCKED_STALE_TICK", idempotencyKey };
  }

  try {
    const connection = await resolveExnessConnection(env);
    const accountPath = "/v1/configuration/accounts/" + connection.accountId + "/account";
    const snapshotPath = "/v1/trading/accounts/" + connection.accountId + "/snapshot";
    const conditionsPath = "/v1/configuration/accounts/" + connection.accountId + "/instruments/XAUUSD/conditions";
    const [account, snapshot, conditions] = await Promise.all([
      fetchSignedJson(connection.accessPoint, accountPath, connection.apiKey, connection.signingKey),
      fetchSignedJson(connection.accessPoint, snapshotPath, connection.apiKey, connection.signingKey),
      fetchSignedJson(connection.accessPoint, conditionsPath, connection.apiKey, connection.signingKey)
    ]);
    const settings = account.settings && typeof account.settings === "object" ? account.settings as JsonObject : {};
    const accountState = snapshot.account_state && typeof snapshot.account_state === "object" ? snapshot.account_state as JsonObject : {};
    const positions = Array.isArray(snapshot.positions) ? snapshot.positions as JsonObject[] : null;
    const balance = Number(accountState.balance);
    if (account.is_demo !== true || account.account_id !== connection.accountId) return { status: "BLOCKED_NOT_DEMO", idempotencyKey };
    if (settings.currency !== "USD" || settings.account_status !== "active" ||
        settings.trade_mode !== "enabled" || !Number.isFinite(balance) || balance <= 0) {
      return { status: "BLOCKED_ACCOUNT", idempotencyKey };
    }
    // Existing DEMO positions do not block an independently approved strategy order.
    // Still require a valid snapshot so account state is verified.
    if (!positions) return { status: "BLOCKED_ACCOUNT", idempotencyKey, errorMessage: "positions_snapshot_unavailable" };
    const orderTypes = Array.isArray(conditions.order_types)
      ? conditions.order_types.filter((value): value is string => typeof value === "string").map(value => value.toLowerCase())
      : [];
    const min = Number(conditions.volume_min);
    const max = Number(conditions.volume_max);
    const step = Number(conditions.volume_step);
    const digits = Number(conditions.point_digits);
    if (conditions.instrument !== "XAUUSD" || conditions.trade_mode !== "enabled" ||
        (orderTypes.length > 0 && !orderTypes.includes("market")) || ![min, max, step].every(v => Number.isFinite(v) && v > 0) ||
        !Number.isInteger(digits) || digits !== input.pointDigits ||
        input.volumeLots < min || input.volumeLots > max ||
        Math.abs(Math.round(input.volumeLots / step) * step - input.volumeLots) > 1e-8) {
      return { status: "BLOCKED_INSTRUMENT", idempotencyKey };
    }
    const latestTick = await readLatestXauTick(connection.accessPoint, connection.accountId, connection.apiKey, connection.signingKey);
    const latestTickAge = Date.now() - Date.parse(latestTick.timestamp);
    const originalEntry = input.side === "BUY" ? input.liveAsk : input.liveBid;
    const latestEntry = input.side === "BUY" ? latestTick.ask : latestTick.bid;
    const quoteDrift = Math.abs(latestEntry - originalEntry);
    if (latestTickAge < -1000 || latestTickAge > 3000 ||
        latestTick.ask - latestTick.bid > 0.3 || quoteDrift > 0.1) {
      return { status: "BLOCKED_STALE_TICK", idempotencyKey };
    }

    // Keep the signal's original SL/TP. Moving them with the quote would
    // silently change the trade's risk after the Risk Manager approved it.
    const factor = 10 ** digits;
    const stop = Number((Math.round(input.stopLossPrice * factor) / factor).toFixed(digits));
    const target = Number((Math.round(input.takeProfitPrice * factor) / factor).toFixed(digits));
    const stopDistance = input.side === "BUY" ? latestEntry - stop : stop - latestEntry;
    const targetDistance = input.side === "BUY" ? target - latestEntry : latestEntry - target;
    const levelsValid = input.side === "BUY"
      ? stop < latestTick.bid && target > latestTick.ask
      : stop > latestTick.ask && target < latestTick.bid;
    if (!Number.isFinite(stopDistance) || stopDistance <= 0 ||
        !Number.isFinite(targetDistance) || targetDistance <= 0 ||
        Math.abs(stop - input.stopLossPrice) > 1e-8 ||
        Math.abs(target - input.takeProfitPrice) > 1e-8 || !levelsValid) {
      return { status: "BLOCKED_PRICE", idempotencyKey };
    }

    const contractSize = Number(conditions.contract_size);
    const commissionSettings = conditions.commission_settings && typeof conditions.commission_settings === "object"
      ? conditions.commission_settings as JsonObject : {};
    const commissionValue = commissionSettings.commission_value && typeof commissionSettings.commission_value === "object"
      ? commissionSettings.commission_value as JsonObject : {};
    const commissionAmount = Number(commissionValue.amount ?? 0);
    const commissionCurrency = String(commissionValue.currency ?? "USD");
    const commissionType = String(commissionSettings.commission_type ?? "undefined");
    let commissionPerLotUsd = 0;
    if (commissionCurrency !== "USD" || !Number.isFinite(commissionAmount) || commissionAmount < 0) {
      return { status: "BLOCKED_INSTRUMENT", idempotencyKey };
    }
    if (commissionAmount > 0 && (commissionType === "per_lot_per_side" || commissionType === "per_lot_per_trade")) {
      commissionPerLotUsd = commissionAmount * 2;
    } else if (commissionAmount > 0 && commissionType === "per_million_usd") {
      commissionPerLotUsd = 2 * commissionAmount * latestEntry * contractSize / 1_000_000;
    } else if (commissionAmount > 0) {
      return { status: "BLOCKED_INSTRUMENT", idempotencyKey };
    }
    const estimatedLossUsd = (stopDistance + (latestTick.ask - latestTick.bid) + 0.1) *
      contractSize * input.volumeLots + commissionPerLotUsd * input.volumeLots;
    const currentBalanceRiskBudgetUsd = Number((balance * 0.01).toFixed(2));
    if (!Number.isFinite(currentBalanceRiskBudgetUsd) || currentBalanceRiskBudgetUsd <= 0 ||
        !Number.isFinite(estimatedLossUsd) || estimatedLossUsd > currentBalanceRiskBudgetUsd + 1e-8 ||
        !Number.isFinite(input.maxRiskUsd) || input.maxRiskUsd <= 0 || estimatedLossUsd > input.maxRiskUsd + 1e-8) {
      return { status: "BLOCKED_PRICE", idempotencyKey, errorMessage: "fresh_quote_risk_exceeds_current_balance_budget" };
    }

    const path = "/v1/trading/accounts/" + connection.accountId + "/positions";
    const volumeDecimals = Math.max(0, (String(step).split(".")[1] ?? "").length);
    const orderMeta = {
      entryPrice: latestEntry,
      stopLossPrice: stop,
      takeProfitPrice: target,
      liveTickTimestamp: latestTick.timestamp
    };
    const body: JsonObject = {
      instrument: "XAUUSD",
      side: input.side === "BUY" ? "buy" : "sell",
      volume: input.volumeLots.toFixed(volumeDecimals),
      stop_loss_price: stop.toFixed(digits),
      take_profit_price: target.toFixed(digits),
      comment: "Paperclip XAUUSD DEMO"
    };
    const submittedAt = Date.now();
    const initialPositionIds = new Set(positions.map(position => normalizeExnessId(position.position_id)).filter((id): id is string => id !== null));
    const acknowledgement = await signedPostJson(connection.accessPoint, path, connection.apiKey, connection.signingKey, body, idempotencyKey);
    const operationId = String(acknowledgement.operation_id ?? "");
    if (!/^[0-9]{1,20}$/.test(operationId) || String(acknowledgement.status).toLowerCase() !== "accepted") {
      return { status: "UNKNOWN", idempotencyKey, errorMessage: "invalid_trade_acknowledgement" };
    }
    try {
      const operation = await fetchSignedJson(
        connection.accessPoint,
        "/v1/trading/accounts/" + connection.accountId + "/operations/" + operationId,
        connection.apiKey,
        connection.signingKey
      );
      const status = String(operation.status).toLowerCase();
      if (status === "confirmed") {
        let positionId: string | undefined;
        try {
          const after = await fetchSignedJson(connection.accessPoint, snapshotPath, connection.apiKey, connection.signingKey);
          const afterPositions = Array.isArray(after.positions) ? after.positions as JsonObject[] : [];
          const matches = afterPositions.filter(position => {
            const candidateId = normalizeExnessId(position.position_id);
            const direction = String(position.direction ?? "").toLowerCase();
            const createdAt = Date.parse(String(position.create_time ?? ""));
            return candidateId !== null &&
              !initialPositionIds.has(candidateId) &&
              position.instrument === "XAUUSD" &&
              direction === input.side.toLowerCase() &&
              Math.abs(Number(position.initial_volume ?? position.volume) - input.volumeLots) <= 1e-8 &&
              Number.isFinite(createdAt) && createdAt >= submittedAt - 30_000;
          });
          if (matches.length === 1) positionId = normalizeExnessId(matches[0].position_id) ?? undefined;
        } catch {
          // Confirmation is authoritative; position attribution can be retried later.
        }
        return { status: "CONFIRMED", operationId, ...(positionId ? { positionId } : {}), idempotencyKey, ...orderMeta };
      }
      if (status === "rejected") return { status: "REJECTED", operationId, idempotencyKey, errorCode: Number(operation.error_code), errorMessage: String(operation.error_message ?? ""), ...orderMeta };
      if (status === "failed") return { status: "FAILED", operationId, idempotencyKey, errorCode: Number(operation.error_code), errorMessage: String(operation.error_message ?? ""), ...orderMeta };
    } catch {
      // ACK is durable; keep the operation pending and reconcile on the next cron.
    }
    return { status: "PENDING", operationId, idempotencyKey, ...orderMeta };
  } catch (error) {
    if (error instanceof ExnessHttpError) {
      if (error.code === 1002 || error.status === 403) return { status: "BLOCKED_PERMISSION", idempotencyKey, errorCode: error.code, errorMessage: error.errorMessage };
      return {
        status: error.status >= 500 ? "FAILED" : "REJECTED",
        idempotencyKey,
        errorCode: error.code,
        errorMessage: error.errorMessage
      };
    }
    return { status: "UNKNOWN", idempotencyKey, errorMessage: error instanceof Error ? error.message.slice(0, 120) : "unknown_error" };
  }
}

class ExnessHttpError extends Error {
  constructor(readonly status: number, readonly code?: number, readonly errorMessage?: string) {
    super("exness_http_error");
  }
}

function publicError(error: unknown, stage: "discovery" | "account"): Response {
  if (error instanceof ExnessHttpError) {
    return Response.json({
      connected: false,
      stage,
      error: "exness_http_error",
      http_status: error.status,
      ...(error.code === undefined ? {} : { code: error.code }),
      ...(error.errorMessage === undefined ? {} : { error_message: error.errorMessage })
    }, { status: 502 });
  }
  const reason = error instanceof Error ? error.message : "unknown_error";
  const allowed = new Set([
    "invalid_private_key_format",
    "unsupported_private_key_format",
    "invalid_https_endpoint",
    "unrecognized_exness_gateway",
    "unrecognized_exness_access_point",
    "discovery_missing_access_point",
    "invalid_exness_json_response"
  ]);
  return Response.json({
    connected: false,
    stage,
    error: allowed.has(reason) ? reason : "exness_request_failed"
  }, { status: 502 });
}

export async function handleExnessReadOnlyStatus(env: ExnessEnv): Promise<Response> {
  const apiKey = env.EXNESS_API_KEY?.trim();
  const privateKeyText = env.EXNESS_SECRET_KEY;
  const accountId = env.EXNESS_ACCOUNT_ID?.trim();
  const gatewayText = env.EXNESS_DISCOVERY_BASE_URL?.trim();

  if (!apiKey || !privateKeyText || !accountId || !gatewayText) {
    return Response.json({ connected: false, error: "exness_secrets_missing" }, { status: 503 });
  }
  if (!/^[1-9][0-9]{0,19}$/.test(accountId) || BigInt(accountId) > 18446744073709551615n) {
    return Response.json({ connected: false, error: "invalid_account_id_format" }, { status: 503 });
  }

  let gateway: string;
  try {
    gateway = safeHttpsUrl(gatewayText, ["api.exness.com", "api.exness-api.com"]).origin;
  } catch {
    return Response.json({ connected: false, error: "invalid_discovery_gateway" }, { status: 503 });
  }

  let signingKey: CryptoKey;
  try {
    signingKey = await importSigningKey(privateKeyText);
  } catch {
    return Response.json({ connected: false, error: "private_signing_key_format_invalid" }, { status: 503 });
  }

  const cacheKey = "exness:access-point:v1:" + accountId;
  let accessPoint = await env.CACHE.get(cacheKey);
  if (accessPoint) {
    try {
      accessPoint = normalizeAccessPoint(accessPoint);
    } catch {
      accessPoint = null;
    }
  }

  if (!accessPoint) {
    const discoveryPath = "/v1/trading/access-point?account_id=" + accountId;
    let discovery: JsonObject;
    try {
      discovery = await fetchSignedJson(gateway, discoveryPath, apiKey, signingKey);
      accessPoint = normalizeAccessPoint(discovery.access_point);
      if (discovery.account_id !== accountId) throw new Error("discovery_account_id_mismatch");
      await env.CACHE.put(cacheKey, accessPoint, { expirationTtl: CACHE_TTL_SECONDS });
    } catch (error) {
      return publicError(error, "discovery");
    }
  }

  const accountPath = "/v1/configuration/accounts/" + accountId + "/account";
  let account: JsonObject;
  try {
    account = await fetchSignedJson(accessPoint, accountPath, apiKey, signingKey);
  } catch (error) {
    return publicError(error, "account");
  }

  const isDemo = account.is_demo === true;
  const accountIdMatches = account.account_id === accountId;
  const demoStatus = isDemo && accountIdMatches
    ? "verified_demo"
    : account.is_demo === false
      ? "real_account_blocked"
      : "demo_unverified";

  const settings = account.settings !== null && typeof account.settings === "object"
    ? account.settings as JsonObject
    : {};
  return Response.json({
    connected: true,
    read_only: true,
    trading_enabled_in_integration: false,
    account_mode: demoStatus,
    demo_verified: isDemo && accountIdMatches,
    account: {
      account_type: typeof account.account_type === "string" ? account.account_type : null,
      is_demo: typeof account.is_demo === "boolean" ? account.is_demo : null,
      currency: typeof settings.currency === "string" ? settings.currency : null,
      leverage: typeof settings.leverage === "string" ? settings.leverage : null,
      trade_mode: typeof settings.trade_mode === "string" ? settings.trade_mode : null,
      account_status: typeof settings.account_status === "string" ? settings.account_status : null,
      execution_mode: typeof settings.execution_mode === "string" ? settings.execution_mode : null
    }
  }, { status: isDemo && accountIdMatches ? 200 : 409 });
}


export async function handleExnessMarketCandles(env: ExnessEnv, requestUrl: URL): Promise<Response> {
  const apiKey = env.EXNESS_API_KEY?.trim();
  const privateKeyText = env.EXNESS_SECRET_KEY;
  const accountId = env.EXNESS_ACCOUNT_ID?.trim();
  const gatewayText = env.EXNESS_DISCOVERY_BASE_URL?.trim();
  if (!apiKey || !privateKeyText || !accountId || !gatewayText) {
    return Response.json({ connected: false, error: "exness_secrets_missing" }, { status: 503 });
  }
  if (!/^[1-9][0-9]{0,19}$/.test(accountId) || BigInt(accountId) > 18446744073709551615n) {
    return Response.json({ connected: false, error: "invalid_account_id_format" }, { status: 503 });
  }

  const timeframe = requestUrl.searchParams.get("timeframe") ?? "M5";
  const allowedTimeframes = new Set(["M1", "M5", "M15", "H1"]);
  if (!allowedTimeframes.has(timeframe)) {
    return Response.json({ error: "unsupported_timeframe", allowed: [...allowedTimeframes] }, { status: 400 });
  }
  const countText = requestUrl.searchParams.get("count") ?? "100";
  if (!/^[0-9]{1,3}$/.test(countText)) {
    return Response.json({ error: "invalid_candle_count" }, { status: 400 });
  }
  const count = Number(countText);
  if (!Number.isInteger(count) || count < 20 || count > 200) {
    return Response.json({ error: "candle_count_out_of_range", min: 20, max: 200 }, { status: 400 });
  }

  let gateway: string;
  try {
    gateway = safeHttpsUrl(gatewayText, ["api.exness.com", "api.exness-api.com"]).origin;
  } catch {
    return Response.json({ connected: false, error: "invalid_discovery_gateway" }, { status: 503 });
  }

  let signingKey: CryptoKey;
  try {
    signingKey = await importSigningKey(privateKeyText);
  } catch {
    return Response.json({ connected: false, error: "private_signing_key_format_invalid" }, { status: 503 });
  }

  const cacheKey = "exness:access-point:v1:" + accountId;
  let accessPoint = await env.CACHE.get(cacheKey);
  if (accessPoint) {
    try { accessPoint = normalizeAccessPoint(accessPoint); } catch { accessPoint = null; }
  }
  if (!accessPoint) {
    const discoveryPath = "/v1/trading/access-point?account_id=" + accountId;
    try {
      const discovery = await fetchSignedJson(gateway, discoveryPath, apiKey, signingKey);
      accessPoint = normalizeAccessPoint(discovery.access_point);
      if (discovery.account_id !== accountId) throw new Error("discovery_account_id_mismatch");
      await env.CACHE.put(cacheKey, accessPoint, { expirationTtl: CACHE_TTL_SECONDS });
    } catch (error) {
      return publicError(error, "discovery");
    }
  }

  try {
    const instrumentsPath = "/v1/configuration/accounts/" + accountId + "/instruments";
    const instrumentResponse = await fetchSignedJson(accessPoint, instrumentsPath, apiKey, signingKey);
    const instruments = Array.isArray(instrumentResponse.instruments)
      ? instrumentResponse.instruments.filter((item): item is string => typeof item === "string")
      : [];
    if (!instruments.includes("XAUUSD")) {
      return Response.json({ connected: true, instrument: "XAUUSD", available: false, error: "instrument_not_available" }, { status: 409 });
    }

    const intervalMs: Record<string, number> = { M1: 60_000, M5: 300_000, M15: 900_000, H1: 3_600_000 };
    const from = new Date(Date.now() - intervalMs[timeframe] * count).toISOString();
    const query = new URLSearchParams({
      instrument: "XAUUSD",
      price_type: "both",
      timeframe,
      from,
      count: String(count)
    });
    const candlesPath = "/v1/market-data/accounts/" + accountId + "/candles?" + query.toString();
    const candleResponse = await fetchSignedJson(accessPoint, candlesPath, apiKey, signingKey);
    const candles = Array.isArray(candleResponse.candles) ? candleResponse.candles : [];
    if (candles.length === 0) {
      return Response.json({
        connected: true,
        instrument: "XAUUSD",
        timeframe,
        available: true,
        quote_status: "no_candles",
        candles: []
      }, { status: 200 });
    }
    return Response.json({
      connected: true,
      read_only: true,
      instrument: "XAUUSD",
      timeframe,
      price_type: "both",
      quote_status: "historical_candles",
      live_tick_stream_enabled: false,
      count: candles.length,
      latest_candle: candles[candles.length - 1],
      candles
    }, { status: 200 });
  } catch (error) {
    return publicError(error, "account");
  }
}


interface XauLiveTick {
  bid: number;
  ask: number;
  timestamp: string;
  ageMs: number;
}

async function readLatestXauTick(
  accessPoint: string,
  accountId: string,
  apiKey: string,
  signingKey: CryptoKey
): Promise<XauLiveTick> {
  const path = "/v1/server-events/accounts/" + accountId + "/ws/ticks";
  const socketUrl = new URL(path, accessPoint);
  socketUrl.protocol = "https:";
  const headers = await signedGetHeaders(apiKey, signingKey, path);
  headers.set("Upgrade", "websocket");
  const handshake = await fetch(socketUrl.toString(), {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(10000)
  });
  const socket = handshake.webSocket;
  if (!socket) throw new Error("tick_websocket_handshake_failed_" + handshake.status);
  socket.accept();
  socket.binaryType = "arraybuffer";

  return await new Promise<XauLiveTick>((resolve, reject) => {
    const timeout = setTimeout(() => {
      try { socket.close(1000, "tick timeout"); } catch {}
      reject(new Error("live_tick_timeout"));
    }, 7000);
    const finishError = (message: string) => {
      clearTimeout(timeout);
      try { socket.close(1000, "tick stream ended"); } catch {}
      reject(new Error(message));
    };
    socket.addEventListener("message", event => {
      try {
        const raw = typeof event.data === "string"
          ? event.data
          : new TextDecoder().decode(event.data as ArrayBuffer);
        const message = JSON.parse(raw) as Record<string, unknown>;
        if (typeof message.error_message === "string") {
          finishError("tick_stream_" + message.error_message.slice(0, 80));
          return;
        }
        if (message.instrument !== "XAUUSD") return;
        const bid = Number(message.bid);
        const ask = Number(message.ask);
        const timestamp = String(message.timestamp ?? "");
        const tickTime = Date.parse(timestamp);
        const ageMs = Date.now() - tickTime;
        if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask < bid ||
            !Number.isFinite(tickTime) || ageMs < -1000 || ageMs > 5000) return;
        clearTimeout(timeout);
        try { socket.close(1000, "tick received"); } catch {}
        resolve({ bid, ask, timestamp, ageMs: Math.max(0, ageMs) });
      } catch {
        // Ignore subscription acknowledgements and non-JSON frames.
      }
    });
    socket.addEventListener("error", () => finishError("tick_stream_error"));
    socket.addEventListener("close", () => {
      clearTimeout(timeout);
      reject(new Error("tick_stream_closed_before_quote"));
    });
    socket.send(JSON.stringify({
      id: "paperclip-xauusd-preflight",
      subscribe: {
        event: "ticks",
        instruments: ["XAUUSD"],
        "send-last-ticks-on-subscribe": true
      }
    }));
  });
}

export async function handleExnessDemoReadiness(env: ExnessEnv): Promise<Response> {
  const apiKey = env.EXNESS_API_KEY?.trim();
  const privateKeyText = env.EXNESS_SECRET_KEY;
  const accountId = env.EXNESS_ACCOUNT_ID?.trim();
  const gatewayText = env.EXNESS_DISCOVERY_BASE_URL?.trim();
  if (!apiKey || !privateKeyText || !accountId || !gatewayText) {
    return Response.json({ ready_for_demo_order: false, blockers: ["exness_secrets_missing"] }, { status: 503 });
  }
  if (!/^[1-9][0-9]{0,19}$/.test(accountId) || BigInt(accountId) > 18446744073709551615n) {
    return Response.json({ ready_for_demo_order: false, blockers: ["invalid_account_id_format"] }, { status: 503 });
  }

  let gateway: string;
  let signingKey: CryptoKey;
  try {
    gateway = safeHttpsUrl(gatewayText, ["api.exness.com", "api.exness-api.com"]).origin;
    signingKey = await importSigningKey(privateKeyText);
  } catch {
    return Response.json({ ready_for_demo_order: false, blockers: ["exness_credentials_invalid"] }, { status: 503 });
  }

  const cacheKey = "exness:access-point:v1:" + accountId;
  let accessPoint = await env.CACHE.get(cacheKey);
  if (accessPoint) {
    try { accessPoint = normalizeAccessPoint(accessPoint); } catch { accessPoint = null; }
  }
  if (!accessPoint) {
    try {
      const discoveryPath = "/v1/trading/access-point?account_id=" + accountId;
      const discovery = await fetchSignedJson(gateway, discoveryPath, apiKey, signingKey);
      accessPoint = normalizeAccessPoint(discovery.access_point);
      if (discovery.account_id !== accountId) throw new Error("discovery_account_id_mismatch");
      await env.CACHE.put(cacheKey, accessPoint, { expirationTtl: CACHE_TTL_SECONDS });
    } catch (error) {
      return publicError(error, "discovery");
    }
  }

  try {
    const [account, snapshot, conditions] = await Promise.all([
      fetchSignedJson(accessPoint, "/v1/configuration/accounts/" + accountId + "/account", apiKey, signingKey),
      fetchSignedJson(accessPoint, "/v1/trading/accounts/" + accountId + "/snapshot", apiKey, signingKey),
      fetchSignedJson(accessPoint, "/v1/configuration/accounts/" + accountId + "/instruments/XAUUSD/conditions", apiKey, signingKey)
    ]);

    const now = new Date();
    const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
    const dealsQuery = new URLSearchParams({ from, to: now.toISOString(), limit: "200" });
    const deals = await fetchSignedJson(accessPoint, "/v1/history/accounts/" + accountId + "/deals?" + dealsQuery.toString(), apiKey, signingKey);

    const settings = account.settings && typeof account.settings === "object" ? account.settings as JsonObject : {};
    const accountState = snapshot.account_state && typeof snapshot.account_state === "object" ? snapshot.account_state as JsonObject : {};
    const positionsValid = Array.isArray(snapshot.positions);
    const positions = positionsValid ? snapshot.positions as JsonObject[] : [];
    const dealsItemsValid = Array.isArray(deals.items);
    const dealRows = dealsItemsValid ? deals.items as JsonObject[] : [];
    const commissionSettings = conditions.commission_settings && typeof conditions.commission_settings === "object"
      ? conditions.commission_settings as JsonObject : {};
    const commissionValue = commissionSettings.commission_value && typeof commissionSettings.commission_value === "object"
      ? commissionSettings.commission_value as JsonObject : {};

    const balanceUsd = Number(accountState.balance);
    const equityUsd = Number(accountState.equity);
    const openPositions = positions.filter(position => position.state === "open").length;
    const dailyNetPnlUsd = dealRows.reduce((sum, item) => {
      const deal = item.deal && typeof item.deal === "object" ? item.deal as JsonObject : {};
      if (deal.type === "balance") return sum;
      const profit = deal.profit && typeof deal.profit === "object" ? deal.profit as JsonObject : {};
      return sum + (Number(profit.amount ?? 0) || 0) + (Number(deal.commission ?? 0) || 0);
    }, 0);

    const blockers: string[] = [];
    let liveTick: XauLiveTick | null = null;
    try {
      liveTick = await readLatestXauTick(accessPoint, accountId, apiKey, signingKey);
    } catch {
      blockers.push("live_tick_not_verified");
    }
    if (account.is_demo !== true || account.account_id !== accountId) blockers.push("account_not_verified_demo");
    if (settings.currency !== "USD") blockers.push("account_currency_not_usd");
    if (!Number.isFinite(balanceUsd) || balanceUsd <= 0) blockers.push("account_balance_invalid");
    if (settings.trade_mode !== "enabled") blockers.push("account_trading_disabled");
    if (settings.account_status !== "active") blockers.push("account_not_active");
    if (!Number.isFinite(balanceUsd) || balanceUsd <= 0 || !Number.isFinite(equityUsd)) blockers.push("account_state_invalid");
    if (!positionsValid) blockers.push("positions_schema_unrecognized");
    // Multiple simultaneous DEMO positions are permitted; each new trade is risk-checked independently.
    if (conditions.instrument !== "XAUUSD" || conditions.trade_mode !== "enabled") blockers.push("xauusd_not_tradable");
    if (![conditions.volume_min, conditions.volume_max, conditions.volume_step, conditions.contract_size].every(value => Number.isFinite(Number(value)) && Number(value) > 0)) blockers.push("xauusd_volume_rules_invalid");
    if (commissionValue.currency && commissionValue.currency !== "USD") blockers.push("commission_currency_not_usd");

    // Exness account read endpoints do not expose API-key scope. The operator
    // confirms Trading > Full access in the Exness API-key UI and records that
    // attestation in a protected Worker secret. No test order is needed.
    const tradingFullPermissionVerified = isExnessTradingFullAccessConfirmed(env);
    if (!tradingFullPermissionVerified) blockers.push("trading_full_permission_not_verified");

    return Response.json({
      ready_for_demo_order: blockers.length === 0,
      account_mode: account.is_demo === true ? "DEMO" : "NOT_DEMO",
      currency: settings.currency ?? null,
      balance_usd: Number.isFinite(balanceUsd) ? balanceUsd : null,
      equity_usd: Number.isFinite(equityUsd) ? equityUsd : null,
      daily_net_pnl_usd: Number.isFinite(dailyNetPnlUsd) ? Number(dailyNetPnlUsd.toFixed(2)) : null,
      open_positions: openPositions,
      instrument: {
        name: conditions.instrument ?? null,
        trade_mode: conditions.trade_mode ?? null,
        point_digits: conditions.point_digits ?? null,
        contract_size: conditions.contract_size ?? null,
        volume_min: conditions.volume_min ?? null,
        volume_max: conditions.volume_max ?? null,
        volume_step: conditions.volume_step ?? null,
        commission_type: commissionSettings.commission_type ?? null,
        commission_amount: commissionValue.amount ?? null,
        commission_currency: commissionValue.currency ?? null
      },
      trading_full_permission_verified: tradingFullPermissionVerified,
      live_tick_verified: liveTick !== null,
      live_tick_bid: liveTick?.bid ?? null,
      live_tick_timestamp: liveTick?.timestamp ?? null,
      live_tick_ask: liveTick?.ask ?? null,
      live_tick_age_ms: liveTick?.ageMs ?? null,
      live_tick_spread_price: liveTick ? Number((liveTick.ask - liveTick.bid).toFixed(3)) : null,
      blockers
    }, { status: blockers.length === 0 ? 200 : 409 });
  } catch (error) {
    return publicError(error, "account");
  }
}
