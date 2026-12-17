import { afterEach, describe, expect, it, vi } from "vitest";
import { submitDemoXauPosition } from "../src/exness";

const originalFetch = globalThis.fetch;

function decodeBase64Url(value: string): Uint8Array {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - value.length % 4) % 4);
  return Uint8Array.from(atob(base64), char => char.charCodeAt(0));
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function makeSigningKey() {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey) as ArrayBuffer);
  const binary = Array.from(pkcs8, byte => String.fromCharCode(byte)).join("");
  return {
    pem: "-----BEGIN PRIVATE KEY-----\n" + btoa(binary) + "\n-----END PRIVATE KEY-----",
    publicKey: new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey) as ArrayBuffer)
  };
}

function makeSocket(timestamp: string) {
  const listeners = new Map<string, (event: any) => void>();
  return {
    accept: () => undefined,
    binaryType: "arraybuffer",
    addEventListener: (type: string, listener: (event: any) => void) => listeners.set(type, listener),
    close: () => undefined,
    send: () => listeners.get("message")?.({ data: JSON.stringify({
      instrument: "XAUUSD", bid: 4000, ask: 4000.2, timestamp
    }) })
  };
}

function makeMockFetch(options: { orderTypes?: string[]; omitOrderTypes?: boolean; timestamp: string }) {
  const socket = makeSocket(options.timestamp);
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    requests.push({ url, init });
    if (url.includes("/v1/trading/access-point")) {
      return Response.json({ account_id: "123456789", access_point: "https://trading.exness.com" });
    }
    if (url.endsWith("/configuration/accounts/123456789/account")) {
      return Response.json({
        account_id: "123456789", is_demo: true,
        settings: { currency: "USD", account_status: "active", trade_mode: "enabled" }
      });
    }
    if (url.endsWith("/trading/accounts/123456789/snapshot")) {
      return Response.json({ account_state: { balance: "5000" }, positions: [] });
    }
    if (url.endsWith("/instruments/XAUUSD/conditions")) {
      return Response.json({
        instrument: "XAUUSD", trade_mode: "enabled",
        ...(options.omitOrderTypes ? {} : { order_types: options.orderTypes ?? [] }),
        volume_min: "0.01", volume_max: "100", volume_step: "0.01",
        point_digits: 2, contract_size: "100",
        commission_settings: {
          commission_type: "none",
          commission_value: { amount: "0", currency: "USD" }
        }
      });
    }
    if (url.includes("/ws/ticks")) {
      return { status: 101, webSocket: socket } as unknown as Response;
    }
    if (url.endsWith("/trading/accounts/123456789/positions") && init.method === "POST") {
      return Response.json({ operation_id: "123456", status: "accepted" }, { status: 202 });
    }
    if (url.endsWith("/trading/accounts/123456789/operations/123456")) {
      return Response.json({ operation_id: "123456", status: "confirmed" });
    }
    throw new Error("unexpected_exness_request: " + url);
  });
  return { fetchMock, requests };
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

const orderInput = (timestamp: string) => ({
  signalId: "signal-123456",
  side: "BUY" as const,
  volumeLots: 0.01,
  stopLossPrice: 3999,
  takeProfitPrice: 4002,
  pointDigits: 2,
  liveBid: 4000,
  liveAsk: 4000.2,
  liveTickTimestamp: timestamp,
  dailyNetPnlUsd: 0
});

describe("XAUUSD DEMO execution kill switches", () => {
  it("never submits when the DEMO execution flag is absent", async () => {
    const result = await submitDemoXauPosition({ CACHE: { get: async () => null } as unknown as KVNamespace }, orderInput(new Date().toISOString()));
    expect(result.status).toBe("DISABLED");
  });

  it("rejects a stale quote before attempting any Exness request", async () => {
    const result = await submitDemoXauPosition(
      { CACHE: { get: async () => null } as unknown as KVNamespace, XAU_DEMO_TRADING_ENABLED: "true" },
      orderInput(new Date(Date.now() - 10_000).toISOString())
    );
    expect(result.status).toBe("BLOCKED_STALE_TICK");
  });

  it("rejects the daily loss limit before attempting any Exness request", async () => {
    const result = await submitDemoXauPosition(
      { CACHE: { get: async () => null } as unknown as KVNamespace, XAU_DEMO_TRADING_ENABLED: "true" },
      { ...orderInput(new Date().toISOString()), dailyNetPnlUsd: -150 }
    );
    expect(result.status).toBe("BLOCKED_DAILY_LOSS");
  });

  it("rejects an excessive spread before attempting any Exness request", async () => {
    const result = await submitDemoXauPosition(
      { CACHE: { get: async () => null } as unknown as KVNamespace, XAU_DEMO_TRADING_ENABLED: "true" },
      { ...orderInput(new Date().toISOString()), liveAsk: 4001 }
    );
    expect(result.status).toBe("BLOCKED_STALE_TICK");
  });
});

describe("Exness XAUUSD position submission contract", () => {
  it("submits a signed, idempotent market position when order_types is omitted and confirms its operation", async () => {
    const key = await makeSigningKey();
    const timestamp = new Date().toISOString();
    const { fetchMock, requests } = makeMockFetch({ omitOrderTypes: true, timestamp });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const cache = { get: async () => null, put: async () => undefined } as unknown as KVNamespace;

    const result = await submitDemoXauPosition({
      CACHE: cache,
      EXNESS_API_KEY: "test-api-key",
      EXNESS_SECRET_KEY: key.pem,
      EXNESS_ACCOUNT_ID: "123456789",
      EXNESS_DISCOVERY_BASE_URL: "https://api.exness.com",
      XAU_DEMO_TRADING_ENABLED: "true"
    }, orderInput(timestamp));

    expect(result.status).toBe("CONFIRMED");
    expect(result.operationId).toBe("123456");
    const post = requests.find(request => request.init.method === "POST");
    expect(post).toBeTruthy();
    const bodyText = String(post!.init.body);
    expect(JSON.parse(bodyText)).toMatchObject({
      instrument: "XAUUSD", side: "buy", volume: "0.01",
      stop_loss_price: "3999.00", take_profit_price: "4002.00"
    });
    const headers = new Headers(post!.init.headers);
    const dataBytes = decodeBase64Url(headers.get("EXN-DATA")!);
    const signedPayload = JSON.parse(new TextDecoder().decode(dataBytes));
    expect(signedPayload).toMatchObject({
      method: "POST",
      path: "/v1/trading/accounts/123456789/positions",
      idempotency_key: "xau-signal-123456"
    });
    const bodyHash = base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(bodyText))));
    expect(signedPayload.body_hash).toBe(bodyHash);
    const publicKey = await crypto.subtle.importKey("raw", key.publicKey, { name: "Ed25519" }, false, ["verify"]);
    expect(await crypto.subtle.verify(
      "Ed25519", publicKey, decodeBase64Url(headers.get("EXN-SIGN")!), dataBytes
    )).toBe(true);
    expect(requests.some(request => request.url.endsWith("/operations/123456"))).toBe(true);
  });

  it("blocks an explicit instrument order_types list that excludes market", async () => {
    const key = await makeSigningKey();
    const timestamp = new Date().toISOString();
    const { fetchMock, requests } = makeMockFetch({ orderTypes: ["limit"], timestamp });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const cache = { get: async () => null, put: async () => undefined } as unknown as KVNamespace;

    const result = await submitDemoXauPosition({
      CACHE: cache,
      EXNESS_API_KEY: "test-api-key",
      EXNESS_SECRET_KEY: key.pem,
      EXNESS_ACCOUNT_ID: "123456789",
      EXNESS_DISCOVERY_BASE_URL: "https://api.exness.com",
      XAU_DEMO_TRADING_ENABLED: "true"
    }, orderInput(timestamp));

    expect(result.status).toBe("BLOCKED_INSTRUMENT");
    expect(requests.some(request => request.init.method === "POST")).toBe(false);
  });
});
