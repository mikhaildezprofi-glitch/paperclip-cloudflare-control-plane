# Upstream Module Portability Audit

Date: 2026-12-05  
Target repository: `mikhaildezprofi-glitch/paperclip-cloudflare-control-plane`  
Target branch: `feature/autonomous-project-hub`  
Scope: read-only architecture/source comparison. No upstream source code has been copied by this audit.

## Executive decision

Keep the Cloudflare Worker/D1/KV control plane. Do not transplant the official Paperclip Node.js/Express/PostgreSQL server. Reuse its contracts and selected algorithms, then implement Cloudflare-native equivalents.

The most valuable upstream references are:

1. Official Paperclip: heartbeat/adapter contracts, task checkout and execution locks, audit events, budgets, routines, recovery and Hermes Gateway adapter.
2. Cloudflare Workflows + Queues: native durable orchestration, retries, sleep/wait-for-event, queue delivery and dead-letter handling.
3. Temporal: event-history/durable-execution design and idempotent activity boundaries.
4. Hatchet: worker leases, retries, concurrency and task dispatch patterns.
5. LangGraph: checkpointed state and resumable multi-step agent planning.
6. OpenHands: separate agent runtime/server and sandbox boundary.
7. LiteLLM: failure classification, retry/fallback/cooldown and budget enforcement patterns.

These are references for selective implementation, not a recommendation to add all of these dependencies.

## Current implementation snapshot

Observed on `feature/autonomous-project-hub`:

- Cloudflare Worker entrypoint is concentrated in `src/index.ts`; Hermes HTTP client and request/response parsing are in `src/hermes.ts`.
- D1 schema has migrations `0001` through `0016`, including agent credentials, task leases, delegation, coordinator runs and leases, terminal task events, claim tokens, MCP idempotency, retry/backoff/fair queue, organization pause/resume, retry-event idempotency, model usage ledger and summary retry scheduling.
- MCP endpoint already exposes task/chat operations and sanitized Hermes preflight.
- GitHub Actions worker executor is deliberately narrow: allowlisted repository/ref, fixed read-only repo checks, no arbitrary task shell, no push/merge/deploy.
- Hermes is currently running on the Samsung/Termux host. A live process check found `hermes gateway run` and `cloudflared tunnel --url http://127.0.0.1:8642`; local `GET /health` returned status `ok`, Hermes Agent `0.23.5+canary.20261201T024413Z`.
- This confirms the phone currently hosts both Hermes and the temporary tunnel. It does not prove that the temporary public tunnel is stable or suitable for production.

## Official Paperclip: what to reuse

Official repository: https://github.com/paperclipai/paperclip

Architecture reference: https://github.com/paperclipai/paperclip/blob/master/docs/start/architecture.md  
Product/control-plane principles: https://github.com/paperclipai/paperclip/blob/master/doc/GOAL.md  
Core concepts: https://github.com/paperclipai/paperclip/blob/master/docs/start/core-concepts.md  
Adapter authoring contract: https://github.com/paperclipai/paperclip/blob/master/packages/adapters/AUTHORING.md  
Hermes adapter: https://github.com/paperclipai/paperclip/tree/master/packages/adapters/hermes

### Reuse/adapt (high value)

| Module/pattern | Portability | Recommendation |
|---|---|---|
| Adapter contract (execute, health/diagnostics, UI/CLI parser separation) | High at contract level; Node package itself is not Worker-compatible | Define a small versioned Worker/agent adapter contract. Keep each runtime outside the Worker. |
| Hermes Gateway adapter protocol | High | Use as the reference for API health, run admission, run status, SSE events, timeout/stop and session identity. Our current `src/hermes.ts` already has a smaller POST `/v1/runs` + GET run implementation; compare and close gaps rather than copy package code. |
| Heartbeat lifecycle | High at state-machine level | Adopt explicit queued → admitted → running → finalizing → completed/failed/blocked states, event correlation and stale-run recovery. Implement using D1 + Workflows/Queues. |
| Atomic task checkout / single assignee | High | Preserve D1 atomic claim and lease semantics; add fencing/version checks wherever a stale worker could complete after losing its lease. |
| Activity/audit trail | High | Add append-only task/run/agent events with correlation IDs and redacted payloads. |
| Budget admission and usage accounting | High | Reuse the policy model: check before admission, reserve bounded tokens, reconcile actual usage, stop on exhausted free quotas. |
| Retry/recovery policies | High | Port bounded retry classification, exponential backoff, max attempts, terminal failure and manual-recovery states. |
| Routines/schedules | Medium-high | Add durable scheduled task creation with idempotency keys and catch-up/concurrency policy. |
| Skill injection / shared instructions | Medium-high | Add versioned project/organization skills with trust labels and size limits; never let task text expand tool permissions. |

### Do not copy directly

- `server/` Express route/service modules: tied to Node.js, PostgreSQL/Drizzle, process execution and a much larger runtime.
- Full official heartbeat service: large, highly coupled subsystem with native process/workspace lifecycle, recovery, storage and adapter dependencies.
- Local adapters (`claude_local`, `codex_local`, `gemini_local`, etc.): they spawn local processes and expect host filesystem/workspaces; Cloudflare Workers cannot provide that execution model.
- Official Hermes adapter package as a whole: requires Node.js >=24, adapter-utils, child processes for local mode and Node runtime packaging. The gateway protocol is portable; the package is not.
- UI/CLI parser modules: useful only if we build a corresponding UI/CLI surface.

Official Paperclip architecture explicitly separates control plane from execution plane. Preserve that separation.

## Cloudflare-native building blocks

### Workflows

Docs: https://developers.cloudflare.com/workflows/get-started/guide/  
Retries/sleep: https://developers.cloudflare.com/workflows/build/sleeping-and-retrying/  
API/waitForEvent: https://developers.cloudflare.com/workflows/build/workers-api/

Best fit for project/task orchestration:
- durable named steps whose completed results are persisted;
- sleep/sleepUntil for delayed retries and scheduled wakeups;
- waitForEvent for approvals, worker completion and external callbacks;
- retry policy with bounded exponential backoff;
- resume after Worker isolate recycling.

Recommendation: prototype one workflow for a single test task lifecycle. Keep D1 authoritative for business state and use workflow IDs as orchestration references. Every external side effect must remain idempotent. Verify current plan quotas/pricing before enabling; do not silently cross into paid usage.

### Queues

Docs: https://developers.cloudflare.com/queues/reference/how-queues-works/  
Retries/DLQ: https://developers.cloudflare.com/queues/configuration/dead-letter-queues/  
Limits: https://developers.cloudflare.com/queues/platform/limits/

Best fit for dispatch:
- enqueue worker-ready events rather than polling D1 from every consumer;
- bounded retries and a dead-letter queue for exhausted deliveries;
- consumer concurrency caps;
- keep the D1 task lease/claim as the final concurrency authority.

The published Free-plan limits include a 24-hour message retention period; design recovery/reconciliation so the D1 task record remains recoverable even if a queue message expires. Recheck limits before rollout.

## Other repositories worth selectively borrowing from

### Temporal

Repo: https://github.com/temporalio/temporal  
Docs: https://docs.temporal.io/durable-execution

Borrow: event-history mindset, deterministic workflow transitions, activity boundaries, timers, signals, retries and recovery semantics.  
Do not embed the Temporal server in this Cloudflare project: it is a separate workflow platform and would add operational complexity. Cloudflare Workflows is the closer native implementation.

### Hatchet

Repo: https://github.com/hatchet-dev/hatchet

Borrow: task dispatch model, worker registration/heartbeats, leases, concurrency limits, retry classification and workflow observability.  
Do not add a second scheduler/queue service unless Cloudflare Workflows/Queues fail a measured requirement.

### LangGraph

Repo: https://github.com/langchain-ai/langgraph

Borrow: checkpointed graph state, resumable nodes, human-in-the-loop interrupts and explicit state transitions for planner/reviewer workflows.  
Do not run the Python graph runtime inside the Worker. If adopted, keep it as an external execution adapter.

### OpenHands

Repo: https://github.com/OpenHands/OpenHands  
Agent SDK: https://github.com/OpenHands/software-agent-sdk  
Automation: https://github.com/OpenHands/automation

Borrow: clear split between agent server, UI client, automation scheduler and sandbox runtime. Consider an OpenHands adapter later for coding tasks requiring an isolated browser/terminal environment. It is a separate, heavier runtime, not a small library to paste into the Worker.

### LiteLLM

Repo: https://github.com/BerriAI/litellm  
Reliability patterns: https://docs.litellm.ai/docs/router/learn/reliability  
Budgets: https://docs.litellm.ai/docs/proxy/budgets

Borrow: classify failures (429, Retry-After, auth, context window, timeout, 5xx), one authoritative retry loop, provider cooldown/circuit breaker, ordered fallbacks and budget admission.  
Do not deploy the full proxy now: it adds a separate service and database. Implement the small policy layer in the existing model router; preserve the no-paid-fallback rule.

## Hermes relocation assessment

### Current state

The phone is not merely a client: it is currently running the Hermes gateway and a Cloudflare Quick Tunnel that forwards to port 8642. The local health endpoint was verified as healthy during this audit. Therefore, moving Hermes off the phone is technically straightforward, but it requires moving its persistent state and replacing the temporary tunnel.

### Recommended target

**Preferred free-first option: Oracle Cloud Infrastructure Always Free Ampere A1 VM, if the account can provision capacity in its home region.**

Oracle documents up to 2 OCPUs and 12 GB RAM under Always Free. Availability is not guaranteed; an out-of-capacity response can require waiting or trying another availability domain. Oracle also documents idle-instance reclamation for Always Free instances when CPU, network and (for A1) memory usage remain below stated thresholds over seven days. A quiet Hermes host may therefore need monitoring/periodic real workload, and this is not a contractual uptime guarantee.

Sources:
- https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm
- https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm#idle

Deployment shape:
- Docker Compose or systemd-managed official Hermes container/gateway;
- persistent encrypted volume for `~/.hermes` data (sessions, memory, skills, config);
- secrets injected through host environment/secret files, never baked into image or committed;
- Hermes API bound to loopback/private interface only;
- Cloudflare Tunnel with a named tunnel and authenticated access to the Hermes API; do not expose port 8642 directly;
- health monitor and restart policy;
- D1 remains source of truth for Paperclip tasks; Hermes memory remains agent context, not task ledger.

Official Hermes Docker docs: https://hermes-agent.nousresearch.com/docs/user-guide/docker  
Hermes remote backend guidance: https://github.com/NousResearch/hermes-agent

### Alternatives

| Option | Fit | Main tradeoff |
|---|---|---|
| Existing Android/Termux | Works now | Phone must stay powered, networked and awake enough; temporary tunnel can change/disconnect. |
| OCI Always Free VM | Best 24/7 free-first candidate | Capacity/registration friction and idle-reclamation risk. |
| Home Linux/Windows machine + Docker | Good if a machine is already on | Requires home power/network and secure inbound connectivity (use tunnel/VPN). |
| GitHub Actions scheduled Hermes runs | Good for bounded jobs, not a persistent gateway | Ephemeral runtime, quotas and session/state restore required; no always-on API endpoint. |
| Modal / Daytona / Vercel Sandbox | Good for on-demand execution/sandboxes | Requires provider accounts/tokens and may incur usage charges; not assumed free. |
| Cloudflare Worker alone | Not suitable for hosting Hermes itself | Worker isolates are not a persistent Python process/VM. Keep Worker as control plane. |

### Migration plan (not executed)

1. Provision a test-only Always Free VM and verify its actual billing/resource classification before creating compute resources.
2. Install Docker and launch the official Hermes image with a persistent volume.
3. Transfer `~/.hermes` using an encrypted archive over SSH. Exclude transient caches and re-create runtime-specific files if needed. Do not copy secrets through chat or logs.
4. Inject provider/API keys and Paperclip MCP credentials on the VM using protected local secret storage. Validate file permissions.
5. Start Hermes API on loopback, verify health and authenticated capabilities/toolsets locally.
6. Create a named Cloudflare Tunnel; restrict hostname access to the Worker/authorized client; rotate only test credentials if required and explicitly approved.
7. Point only the test Worker `HERMES_API_URL` at the new endpoint. Keep existing phone service available as rollback until the new host passes repeated preflight and real coordinator E2E tests.
8. Stop phone Hermes and the temporary Quick Tunnel only after the new host passes restart, persistence, auth, MCP and E2E checks.

No account, VM, tunnel, secret or production setting was changed during this audit.

## Implementation order

### P0 — Reliability foundation
1. Add a versioned runtime adapter contract and complete Hermes Gateway client behavior (health, admission, poll/SSE, timeout/stop, session ID).
2. Prototype Cloudflare Workflow for one test task; D1 remains authoritative.
3. Add Cloudflare Queue dispatch + DLQ only after idempotent consumer tests pass.
4. Add append-only activity events and run correlation IDs.
5. Add worker heartbeat/lease fencing and stale-run recovery tests.

### P1 — Agent operations
6. Add schedules/routines with catch-up and concurrency policy.
7. Add model failure classification, cooldown and quota-aware fallback.
8. Add per-agent/project budget admission and usage reconciliation.
9. Add versioned skills and trusted instruction delivery.

### P2 — Optional execution adapters
10. Add OpenHands adapter only if a task requires isolated browser/terminal work beyond GitHub Actions.
11. Add other runtimes (Codex/Gemini CLI/etc.) through the same adapter contract, not as bespoke routes.

## Safety and licensing

- Upstream code must be reviewed file-by-file before copying. Check the exact repository/package license, notices, dependencies and transitive licenses; preserve copyright/license notices.
- Prefer reimplementing small ideas from public architecture/docs when source-level reuse is unnecessary.
- Never copy provider credentials, user data, environment files, or deployment secrets.
- Every upstream module must pass Cloudflare compatibility, security, migration, test and cost reviews before adoption.
- This audit is research/design only; it does not mark any stage complete and does not claim a real worker E2E execution.
