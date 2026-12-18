# XAUUSD: four independent strategy modules

All four modules evaluate the same completed M5 candle series independently. A setup or HOLD from one module must not suppress another module's evaluation.

| Strategy ID | Method | Initial stop/target |
|---|---|---|
| `keltner_squeeze` | Bollinger compression inside Keltner envelope, then closed-candle channel break | 1.5 ATR / 2.4 ATR |
| `donchian_breakout` | Close outside the preceding 20-candle Donchian channel | 1.5 ATR / 2.5 ATR |
| `tick_vwap_breakout` | Tick-volume-weighted VWAP reclaim/loss with EMA20 confirmation | 1.2 ATR / 1.9 ATR |
| `rsi_mean_reversion` | RSI(14) recross of 30/70, only when approximate ADX(14) < 25 | 1.5 ATR / 2.25 ATR |

The modules return candidates, not broker orders. A candidate must still pass the shared AI review, live Exness DEMO preflight, fresh quote, current-balance sizing, 1% per-trade risk cap, broker volume constraints, idempotency, and unresolved-submission reconciliation.

The VWAP module deliberately returns `tick_volume_unavailable` instead of substituting equal weights or inventing tick volume. Its result is not a true tick-weighted VWAP unless Exness supplies positive per-candle tick volume.

All initial parameters are research defaults, not proven optimal settings. Each strategy needs separate out-of-sample statistics before any module is disabled or tuned.
