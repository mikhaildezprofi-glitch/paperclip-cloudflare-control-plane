# XAUUSD primary model: Cloudflare Workers AI GLM-4.7-Flash

## Intent
Replace the Gemini primary signal generator with Cloudflare-hosted `@cf/zai-org/glm-4.7-flash`, eliminating the Gemini API key and keeping the XAUUSD signal pipeline on providers with a no-cost usage path.

## Goals
- Invoke GLM-4.7-Flash through the native Cloudflare Workers AI binding.
- Keep Groq GPT-OSS 20B as the independent reviewer.
- Enforce an application-side daily reservation budget of 8,000 Neurons, leaving 2,000 Neurons of the Cloudflare Free allocation unused as a safety reserve.
- Fail closed when the daily budget is exhausted, the binding is missing, model output is malformed, or the Groq review fails.
- Preserve all existing signal confidence, risk, fresh-quote, DEMO-only, and order-execution gates.

## Non-goals
- No changes to Exness authentication or account configuration.
- No change to risk sizing, strategy, consensus threshold, scheduler, or order execution.
- No paid model fallback, no automatic plan upgrade, no Gemini fallback.
- No direct production/live trading enablement.

## Approaches
1. **Native Workers AI binding (chosen):** avoids a separate API key, uses the Cloudflare-hosted model, and fits the existing Worker. Adds a D1 atomic daily usage reservation.
2. Workers AI REST API: duplicates account authentication and secret handling despite the Worker already running on Cloudflare.
3. Keep Gemini and add retry/fallback logic: does not satisfy the user's free-only provider requirement.

## Design
- Model ID: `@cf/zai-org/glm-4.7-flash`.
- Primary generation uses JSON mode, temperature 0.1, and a 256-token output cap.
- Estimate input tokens conservatively as `prompt.length` (one token per character as a conservative reservation estimate); estimate Neurons using 5,500 per million input tokens and 36,400 per million output tokens. Reserve before inference.
- D1 table `xau_ai_usage_daily` stores UTC-day reservations. An atomic conditional upsert refuses reservations that would exceed 8,000 Neurons. Reservations are not refunded after failures, deliberately preferring under-use to quota overspend.
- Prompt length is capped at 20,000 characters. The fixed output cap is 256 tokens.
- The Cloudflare Free allocation remains the account-level hard stop at 10,000 Neurons/day; the application budget is an additional guard, not a claim to know usage from other Workers on the account.
- Model response must contain a non-empty `choices[0].message.content`; existing schema parsing validates the trade idea.
- Keep Groq reviewer unchanged and require its independent approval as before.

## Acceptance criteria
- No `GEMINI_API_KEY` dependency remains in the trading runtime.
- Worker configs include the `AI` binding.
- GLM output is parsed by the existing strict trade-idea parser.
- D1 daily budget blocks inference before calling the model when 8,000 Neurons would be exceeded.
- Existing risk and execution protections remain unchanged; `XAU_DEMO_TRADING_ENABLED=false` remains in production configuration.
- CI typecheck and full test suite pass.
