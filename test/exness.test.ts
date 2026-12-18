import { afterEach, describe, expect, it, vi } from "vitest";
import { handleExnessDemoReadiness, handleExnessMarketCandles, handleExnessReadOnlyStatus, isExnessTradingFullAccessConfirmed, submitDemoXauPosition } from "../src/exness";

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
          { time: "2026-12-16T15:00:00Z", tick_volume: 1234, bid: { open: 4000, high: 4001, low: 3999, close: 4000.5 }, ask: { open: 4000.2, high: 4001.2, low: 3999.2, close: 4000.7 } }
        ] });
      }
      throw new Error("unexpected_exness_request");
    }) as typeof fetch;

    const response = await handleExnessMarketCandles(env, new URL("https://worker.test/api/trader/market-data?timeframe=M5&count=100"));
    const body = await response.json() as { read_only: boolean; instrument: string; quote_status: string; count: number; candles: Array<{ tick_volume?: number }> };

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ read_only: true, instrument: "XAUUSD", quote_status: "historical_candles", count: 1 });
    expect(body.candles[0].tick_volume).toBe(1234);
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


describe("Exness DEMO readiness with concurrent positions", () => {
  it("keeps the account ready when another DEMO position is already open", async () => {
    const key = await makeSigningKey();
    const env = {
      ...makeEnv(key.pem),
      EXNESS_TRADING_FULL_ACCESS_CONFIRMED: "true"
    };
    const socket = {
      accept: vi.fn(),
      binaryType: "arraybuffer",
      close: vi.fn(),
      send: vi.fn(),
      addEventListener: vi.fn((type: string, listener: (event: { data: string }) => void) => {
        if (type === "message") queueMicrotask(() => listener({ data: JSON.stringify({
          instrument: "XAUUSD", bid: 3700, ask: 3700.2, timestamp: new Date().toISOString()
        }) }));
      })
    };
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/v1/server-events/accounts/123456789/ws/ticks")) {
        return { status: 101, webSocket: socket } as unknown as Response;
      }
      if (url.includes("/v1/trading/access-point")) {
        return Response.json({ account_id: "123456789", access_point: "https://trading.exness.com" });
      }
      if (url.endsWith("/v1/configuration/accounts/123456789/account")) {
        return Response.json({
          account_id: "123456789", is_demo: true,
          settings: { currency: "USD", account_status: "active", trade_mode: "enabled" }
        });
      }
      if (url.endsWith("/v1/trading/accounts/123456789/snapshot")) {
        return Response.json({
          account_state: { balance: 4200, equity: 4200 },
          positions: [{ instrument: "XAUUSD", state: "open", volume: "0.01" }]
        });
      }
      if (url.endsWith("/v1/configuration/accounts/123456789/instruments/XAUUSD/conditions")) {
        return Response.json({
          instrument: "XAUUSD", trade_mode: "enabled", volume_min: 0.01,
          volume_max: 100, volume_step: 0.01, contract_size: 100,
          commission_settings: { commission_value: { amount: 0, currency: "USD" }, commission_type: "per_lot_per_side" }
        });
      }
      if (url.includes("/v1/history/accounts/123456789/deals?")) return Response.json({ items: [] });
      throw new Error("unexpected_exness_request: " + url);
    }) as typeof fetch;

    const response = await handleExnessDemoReadiness(env);
    const body = await response.json() as { ready_for_demo_order: boolean; open_positions: number; blockers: string[] };

    expect(response.status).toBe(200);
    expect(body.ready_for_demo_order).toBe(true);
    expect(body.open_positions).toBe(1);
    expect(body.blockers).not.toContain("open_positions_present");
    expect(socket.accept).toHaveBeenCalledTimes(1);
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


describe("Exness XAUUSD DEMO order submission", () => {
  it("signs and submits a fresh risk-bounded DEMO market order, then confirms it with Exness", async () => {
    const key = await makeSigningKey();
    const env = { ...makeEnv(key.pem), XAU_DEMO_TRADING_ENABLED: "true" };
    const requests: Array<{ url: string; method: string; headers: Headers; body: string }> = [];
    const socket = {
      accept: vi.fn(),
      binaryType: "arraybuffer",
      close: vi.fn(),
      send: vi.fn(),
      addEventListener: vi.fn((type: string, listener: (event: { data: string }) => void) => {
        if (type === "message") queueMicrotask(() => listener({ data: JSON.stringify({
          instrument: "XAUUSD", bid: 3700, ask: 3700.2, timestamp: new Date().toISOString()
        }) }));
      })
    };

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === "string" ? init.body : "";
      requests.push({ url, method, headers, body });

      if (url.includes("/v1/server-events/accounts/123456789/ws/ticks")) {
        return { status: 101, webSocket: socket } as unknown as Response;
      }
      if (url.includes("/v1/trading/access-point")) {
        return Response.json({ account_id: "123456789", access_point: "https://trading.exness.com" });
      }
      if (url.endsWith("/v1/configuration/accounts/123456789/account")) {
        return Response.json({
          account_id: "123456789", is_demo: true,
          settings: { currency: "USD", account_status: "active", trade_mode: "enabled" }
        });
      }
      if (url.endsWith("/v1/trading/accounts/123456789/snapshot")) {
        return Response.json({ account_state: { balance: 4200 }, positions: [{ instrument: "EURUSD", side: "buy", volume: 0.01 }] });
      }
      if (url.endsWith("/v1/configuration/accounts/123456789/instruments/XAUUSD/conditions")) {
        return Response.json({
          instrument: "XAUUSD", trade_mode: "enabled", order_types: ["market"],
          volume_min: 0.01, volume_max: 100, volume_step: 0.01,
          point_digits: 3, contract_size: 100,
          commission_settings: { commission_value: { amount: 0, currency: "USD" }, commission_type: "per_lot_per_side" }
        });
      }
      if (url.endsWith("/v1/trading/accounts/123456789/positions") && method === "POST") {
        return Response.json({ operation_id: "12345", status: "accepted" });
      }
      if (url.endsWith("/v1/trading/accounts/123456789/operations/12345")) {
        return Response.json({ operation_id: "12345", status: "confirmed" });
      }
      throw new Error("unexpected_exness_request: " + method + " " + url);
    }) as typeof fetch;

    const result = await submitDemoXauPosition(env, {
      signalId: "signal-123",
      side: "BUY",
      volumeLots: 0.01,
      stopLossPrice: 3699,
      takeProfitPrice: 3702,
      pointDigits: 3,
      liveBid: 3700,
      liveAsk: 3700.2,
      liveTickTimestamp: new Date().toISOString(),
      maxRiskUsd: 42
    });

    expect(result.status).toBe("CONFIRMED");
    expect(result.operationId).toBe("12345");
    expect(result.idempotencyKey).toBe("xau-signal-123");
    expect(socket.accept).toHaveBeenCalledTimes(1);

    const post = requests.find(request => request.method === "POST" && request.url.endsWith("/v1/trading/accounts/123456789/positions"));
    expect(post).toBeDefined();
    expect(JSON.parse(post!.body)).toMatchObject({
      instrument: "XAUUSD", side: "buy", volume: "0.01",
      stop_loss_price: "3699.000", take_profit_price: "3702.000",
      comment: "Paperclip XAUUSD DEMO"
    });
    expect(post!.headers.get("EXN-IDEMPOTENCY-KEY")).toBe("xau-signal-123");
    const signedPayload = JSON.parse(new TextDecoder().decode(decodeBase64Url(post!.headers.get("EXN-DATA")!)));
    expect(signedPayload).toMatchObject({
      api_key: "test-api-key", idempotency_key: "xau-signal-123",
      method: "POST", path: "/v1/trading/accounts/123456789/positions"
    });
    expect(signedPayload.body_hash).toBeTruthy();
    expect(requests.some(request => request.url.endsWith("/v1/trading/accounts/123456789/operations/12345"))).toBe(true);
  });

  it("does not contact Exness when DEMO execution is disabled", async () => {
    const key = await makeSigningKey();
    const env = makeEnv(key.pem);
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as typeof fetch;

    const result = await submitDemoXauPosition(env, {
      signalId: "disabled-123", side: "BUY", volumeLots: 0.01,
      stopLossPrice: 3699, takeProfitPrice: 3702, pointDigits: 3,
      liveBid: 3700, liveAsk: 3700.2,
      liveTickTimestamp: new Date().toISOString(), maxRiskUsd: 42
    });

    expect(result.status).toBe("DISABLED");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
