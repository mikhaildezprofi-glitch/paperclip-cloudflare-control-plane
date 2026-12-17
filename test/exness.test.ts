import { afterEach, describe, expect, it, vi } from "vitest";
import { handleExnessMarketCandles, handleExnessReadOnlyStatus, isExnessTradingFullAccessConfirmed } from "../src/exness";

const originalFetch = globalThis.fetch;

function decodeBase64Url(value: string): Uint8Array {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - value.length % 4) % 4);
  return Uint8Array.from(atob(base64), char => char.charCodeAt(0));
}

async function makeSigningKey() {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey) as ArrayBuffer);
  const publicKey = await crypto.subtle.exportKey("raw", pair.publicKey);
  const binary = Array.from(pkcs8, byte => String.fromCharCode(byte)).join("");
  const pem = "-----BEGIN PRIVATE KEY-----\n" + btoa(binary) + "\n-----END PRIVATE KEY-----";
  return { pem, publicKey };
}

function makeEnv(secret: string, accountId = "123456789") {
  const cache = new Map<string, string>();
  return {
    CACHE: {
      get: async (key: string) => cache.get(key) ?? null,
      put: async (key: string, value: string) => { cache.set(key, value); }
    } as unknown as KVNamespace,
    EXNESS_API_KEY: "test-api-key",
    EXNESS_SECRET_KEY: secret,
    EXNESS_ACCOUNT_ID: accountId,
    EXNESS_DISCOVERY_BASE_URL: "https://api.exness.com"
  };
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe("Exness read-only account discovery", () => {
  it("discovers the access point, verifies Ed25519 signatures, and confirms a demo account", async () => {
    const key = await makeSigningKey();
    const env = makeEnv(key.pem);
    const requests: Array<{ url: string; headers: Headers }> = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      requests.push({ url: String(input), headers });
      if (String(input).includes("/v1/trading/access-point")) {
        return Response.json({ account_id: "123456789", access_point: "https://trading.exness.com" });
      }
      return Response.json({
        account_id: "123456789",
        account_type: "standard",
        account_name: "Demo test",
        is_demo: true,
        settings: { currency: "USD", leverage: "1:100", trade_mode: "full", account_status: "active", execution_mode: "market" }
      });
    }) as typeof fetch;

    const response = await handleExnessReadOnlyStatus(env);
    const body = await response.json() as { demo_verified: boolean; account: { is_demo: boolean; currency: string } };

    expect(response.status).toBe(200);
    expect(body.demo_verified).toBe(true);
    expect(body.account.is_demo).toBe(true);
    expect(body.account.currency).toBe("USD");
    expect(requests).toHaveLength(2);

    for (const request of requests) {
      const dataHeader = request.headers.get("EXN-DATA");
      const signatureHeader = request.headers.get("EXN-SIGN");
      expect(dataHeader).toBeTruthy();
      expect(signatureHeader).toBeTruthy();
      const payloadBytes = decodeBase64Url(dataHeader!);
      const payload = JSON.parse(new TextDecoder().decode(payloadBytes)) as { method: string; path: string; api_key: string };
      expect(payload.method).toBe("GET");
      expect(payload.api_key).toBe("test-api-key");
      const publicKey = await crypto.subtle.importKey("raw", key.publicKey, { name: "Ed25519" }, false, ["verify"]);
      const valid = await crypto.subtle.verify("Ed25519", publicKey, decodeBase64Url(signatureHeader!), payloadBytes);
      expect(valid).toBe(true);
      expect(request.url).toContain(payload.path);
    }
  });

  it("blocks a real account and reports the demo status as unverified", async () => {
    const key = await makeSigningKey();
    const env = makeEnv(key.pem);
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/v1/trading/access-point")) {
        return Response.json({ account_id: "123456789", access_point: "https://trading.exness.com" });
      }
      return Response.json({ account_id: "123456789", is_demo: false, settings: {} });
    }) as typeof fetch;

    const response = await handleExnessReadOnlyStatus(env);
    const body = await response.json() as { account_mode: string; demo_verified: boolean };

    expect(response.status).toBe(409);
    expect(body.account_mode).toBe("real_account_blocked");
    expect(body.demo_verified).toBe(false);
  });

  it("fails closed without calling Exness when credentials are missing", async () => {
    const env = makeEnv("");
    env.EXNESS_API_KEY = "";
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as typeof fetch;

    const response = await handleExnessReadOnlyStatus(env);

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ connected: false, error: "exness_secrets_missing" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a non-Exness access point before requesting account details", async () => {
    const key = await makeSigningKey();
    const env = makeEnv(key.pem);
    globalThis.fetch = vi.fn(async () => Response.json({
      account_id: "123456789",
      access_point: "https://attacker.example"
    })) as typeof fetch;

    const response = await handleExnessReadOnlyStatus(env);

    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({
      connected: false,
      stage: "discovery",
      error: "unrecognized_exness_access_point"
    });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });
});


describe("Exness XAUUSD market data", () => {
  it("reads the available instrument list and signed candle history without trading", async () => {
    const key = await makeSigningKey();
    const env = makeEnv(key.pem);
    const paths: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const path = new URL(url).pathname + new URL(url).search;
      paths.push(path);
      if (path.includes("/v1/trading/access-point")) {
        return Response.json({ account_id: "123456789", access_point: "https://trading.exness.com" });
      }
      if (path.endsWith("/instruments")) return Response.json({ instruments: ["EURUSD", "XAUUSD"] });
      if (path.includes("/candles?")) {
        return Response.json({ candles: [
          { time: "2026-12-16T15:00:00Z", bid: { open: 4000, high: 4001, low: 3999, close: 4000.5 }, ask: { open: 4000.2, high: 4001.2, low: 3999.2, close: 4000.7 } }
        ] });
      }
      throw new Error("unexpected_exness_request");
    }) as typeof fetch;

    const response = await handleExnessMarketCandles(env, new URL("https://worker.test/api/trader/market-data?timeframe=M5&count=100"));
    const body = await response.json() as { read_only: boolean; instrument: string; quote_status: string; count: number };

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ read_only: true, instrument: "XAUUSD", quote_status: "historical_candles", count: 1 });
    expect(paths.some(path => path.includes("/instruments"))).toBe(true);
    expect(paths.some(path => path.includes("/candles?") && path.includes("instrument=XAUUSD") && path.includes("timeframe=M5"))).toBe(true);
    expect(paths.some(path => /orders|positions/.test(path))).toBe(false);
  });

  it("rejects unsupported timeframes before making any Exness request", async () => {
    const key = await makeSigningKey();
    const env = makeEnv(key.pem);
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as typeof fetch;

    const response = await handleExnessMarketCandles(env, new URL("https://worker.test/api/trader/market-data?timeframe=M2"));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "unsupported_timeframe" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});


describe("Exness Trading Full permission attestation", () => {
  it("accepts only an explicit protected Worker confirmation", () => {
    expect(isExnessTradingFullAccessConfirmed({ EXNESS_TRADING_FULL_ACCESS_CONFIRMED: "true" })).toBe(true);
    expect(isExnessTradingFullAccessConfirmed({ EXNESS_TRADING_FULL_ACCESS_CONFIRMED: "false" })).toBe(false);
    expect(isExnessTradingFullAccessConfirmed({})).toBe(false);
    expect(isExnessTradingFullAccessConfirmed({ EXNESS_TRADING_FULL_ACCESS_CONFIRMED: "TRUE" })).toBe(false);
  });
});
