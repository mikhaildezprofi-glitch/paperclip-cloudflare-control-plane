# XAUUSD Cloudflare Workers AI Primary Model Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace Gemini with Cloudflare Workers AI GLM-4.7-Flash and enforce an 8,000-Neuron application-side daily cap.

**Architecture:** Use the native `AI` binding and a D1 atomic daily reservation table. Preserve Groq as independent reviewer and keep all trading execution gates unchanged.

**Tech Stack:** TypeScript, Cloudflare Workers AI, D1, Wrangler, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-17-xauusd-workers-ai-design.md`

## Global Constraints
- Model: `@cf/zai-org/glm-4.7-flash`.
- App-side daily budget: 8,000 Neurons; reserve: 2,000 Neurons.
- Input estimate: `prompt.length` (one token per character as a conservative reservation estimate); input price: 5,500 Neurons / 1M tokens.
- Output cap: 256 tokens; output price: 36,400 Neurons / 1M tokens.
- Prompt cap: 20,000 characters.
- No Gemini fallback, no paid fallback, no automatic billing changes.
- Preserve Groq review, consensus threshold, risk controls, and DEMO-only order settings.

## Review Focus
- Missing AI binding must fail closed before model invocation.
- D1 budget exhaustion must prevent model invocation.
- Malformed or empty Workers AI response must fail closed.
- D1 write failure must fail closed.
- Groq reviewer failure must not create a consensus signal.

---

### Task 1: Replace Gemini with budget-guarded Workers AI

**Files:**
- Modify: `src/trader/ai.ts`
- Modify: `src/index.ts`
- Modify: `wrangler.jsonc`
- Modify: `wrangler.test.jsonc`
- Modify: `test/trader-ai.test.ts`
- Modify: `test/worker.test.ts`
- Create: `migrations/0012_xau_ai_usage_budget.sql`
- Create: `docs/superpowers/specs/2026-12-17-xauusd-workers-ai-design.md`

**Interfaces:**
- `AiTraderEnv` consumes `AI: Ai`, `DB: D1Database`, and `GROQ_API_KEY?: string`.
- `analyzeXauUsdWithAi` retains its existing return shape and Groq review semantics.
- D1 table `xau_ai_usage_daily(day_utc, reserved_neurons, updated_at)` provides the atomic budget gate.

- [ ] **Step 1: Write failing tests** for native GLM invocation, correct JSON parsing, budget exhaustion before inference, missing binding, malformed response, and fail-closed reviewer behavior.
- [ ] **Step 2: Run the focused Vitest suite** and confirm the new tests fail because the Workers AI integration and budget gate do not exist.
- [ ] **Step 3: Add migration and implementation.** Reserve the conservative estimated Neuron amount atomically before inference; do not refund reservations on errors.
- [ ] **Step 4: Add the `AI` binding** to both Wrangler configs and the Worker environment type; remove the Gemini runtime key.
- [ ] **Step 5: Run typecheck and the full Vitest suite.** Confirm all existing execution and risk tests remain unchanged and pass.
- [ ] **Step 6: Review diff and open a pull request** targeting `main`; do not merge or deploy without reviewing the CI result.

