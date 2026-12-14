const EMPTY_BODY_HASH = "47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU";
const PKCS8_ED25519_PREFIX = "302e020100300506032b657004220420";
const CACHE_TTL_SECONDS = 24 * 60 * 60;

export interface ExnessEnv {
  CACHE: KVNamespace;
  EXNESS_API_KEY?: string;
  EXNESS_SECRET_KEY?: string;
  EXNESS_ACCOUNT_ID?: string;
  EXNESS_DISCOVERY_BASE_URL?: string;
}

type JsonObject = Record<string, unknown>;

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
  const compactHex = trimmed.replace(/\\s/g, "");
  if (/^[a-fA-F0-9]{128}$/.test(compactHex)) {
    const keyBytes = hexToBytes(compactHex);
    const seed = keyBytes.slice(0, 32);
    return {
      pkcs8: hexToBytes(PKCS8_ED25519_PREFIX + Array.from(seed, b => b.toString(16).padStart(2, "0")).join("")),
      expectedPublicKey: keyBytes.slice(32)
    };
  }
  const pem = trimmed.match(/^-----BEGIN PRIVATE KEY-----\\s*([\\s\\S]+?)\\s*-----END PRIVATE KEY-----$/);
  if (pem) {
    const binary = atob(pem[1].replace(/\\s/g, ""));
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
    redirect: "error",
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
      account_id: typeof account.account_id === "string" ? account.account_id : null,
      account_type: typeof account.account_type === "string" ? account.account_type : null,
      account_name: typeof account.account_name === "string" ? account.account_name : null,
      is_demo: typeof account.is_demo === "boolean" ? account.is_demo : null,
      create_date: typeof account.create_date === "string" ? account.create_date : null,
      currency: typeof settings.currency === "string" ? settings.currency : null,
      leverage: typeof settings.leverage === "string" ? settings.leverage : null,
      trade_mode: typeof settings.trade_mode === "string" ? settings.trade_mode : null,
      account_status: typeof settings.account_status === "string" ? settings.account_status : null,
      execution_mode: typeof settings.execution_mode === "string" ? settings.execution_mode : null
    }
  }, { status: isDemo && accountIdMatches ? 200 : 409 });
}
