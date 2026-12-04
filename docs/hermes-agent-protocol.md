# Hermes Coordinator and Worker Protocol

The preferred mode is the built-in Cloudflare Worker Hermes Bridge. Root tasks are assigned to a `coordinator` slot; the Worker submits a bounded request to Hermes' asynchronous Runs API, creates at most ten child tasks, waits for worker results, and requests a final report. Child tasks are routed only to `worker` agents.

The legacy external coordinator HTTP protocol below remains available only when Hermes secrets are not configured. In Hermes-managed mode, coordinator agents cannot poll, create children, inspect children, or complete parent tasks through the agent API.

## Provisioning

1. Create one coordinator slot in the dashboard with role `coordinator` (for example, provider `hermes`). The Worker uses this slot to claim root tasks and hold their lease; the slot does not poll the agent API when Hermes secrets are configured.
2. Register one or more worker agents with role `worker`. Copy each worker token once and configure it as a secret in that worker.
3. Set `HERMES_API_URL` and `HERMES_API_KEY` as Cloudflare Worker Secrets only after the Hermes endpoint is reachable over HTTPS and its toolset preflight passes.
4. Never put tokens in task descriptions, URLs, source control, or logs.

## Legacy external coordinator flow

The following endpoints are retained for installations that do not configure Hermes secrets. They are disabled for coordinator-role agents once both Hermes secrets are present.

All requests use:

```http
Authorization: Bearer <AGENT_TOKEN>
Content-Type: application/json
```

### 1. Poll for the assigned parent task

`GET /agent/task`

### 2. Create bounded child tasks

Only agents registered with role `coordinator` may create children.

`POST /agent/tasks`

```json
{
  "parent_task_id": "task-uuid",
  "title": "Inspect the API implementation",
  "description": "Return a concise report with relevant files and risks.",
  "priority": 2
}
```

Limits enforced by the Worker:
- The parent must be running and assigned to the calling coordinator.
- Maximum 10 direct child tasks per parent.
- Delegation depth is capped at 2.
- A child inherits the parent's organization.
- Child tasks enter the normal queue and are assigned to available workers.

### 3. Observe delegated work

`GET /agent/tasks/{parent_task_id}/children`

### 4. Report the parent result

`POST /agent/tasks/{parent_task_id}/complete`

```json
{
  "status": "succeeded",
  "summary": "Concise final result and important limitations."
}
```

Allowed statuses are `succeeded` and `failed`. A parent with unfinished child tasks cannot be completed. Summary text is limited to 5,000 characters.

## Worker lifecycle and recovery

- Heartbeat: `POST /agent/heartbeat`.
- Heartbeat and task polling renew the active task's five-minute lease.
- The scheduler runs once per minute.
- Expired tasks are retried up to three attempts.
- When a coordinator lease expires, unfinished delegated descendants are cancelled before the parent is retried.
- Active D1 coordinator-run records are marked cancelled when their parent lease expires.

## Hermes API safety preflight

The administrator can run `GET /api/hermes/preflight` after setting the `HERMES_API_URL` and `HERMES_API_KEY` Worker secrets. The endpoint makes read-only calls to Hermes, verifies bearer-authenticated API access and Runs API support, and refuses readiness unless the only enabled toolset is `memory` (or no toolsets are enabled). Missing credentials, non-HTTPS URLs, unknown response schemas, unexpected tools, and network failures all fail closed.

Hermes documents `agent.disabled_toolsets` as a global setting applied across gateway platforms. The coordinator needs no shell, file, browser, or execution tools. Persistent memory may remain enabled; every other toolset must be disabled.

Example `~/.hermes/config.yaml` fragment:

```yaml
agent:
  disabled_toolsets:
    - terminal
    - file
    - browser
    - code_execution
    - computer_use
    - coding
    - debugging
    - delegation
    - cronjob
    - discord
    - discord_admin
    - desktop_ui
    - project
    - catalog
    - kanban
    - connections
    - image_gen
    - video_gen
    - video
    - tts
    - web
    - search
    - x_search
    - vision
    - safe
    - session_search
    - skills
    - todo
    - clarify
    - context_engine
```

Restart/reload Hermes after changing this setting, then run the preflight. Do not expose the Hermes API port publicly; use a private network or authenticated HTTPS tunnel. Hermes' API server can execute powerful tools when they are enabled.

## Built-in Hermes Bridge lifecycle

- Every Cron tick processes at most one coordinator step, then dispatches queued child tasks.
- The Worker uses `POST /v1/runs` with `Idempotency-Key`, stores the returned `run_id` in D1, and polls `GET /v1/runs/{run_id}` on later ticks.
- Each task attempt has distinct plan and summary phases. Repeated admission requests reuse the same idempotency key.
- Plans are strict JSON with no more than ten bounded subtasks. Child creation and run completion are committed together.
- D1 leases prevent overlapping Cron invocations from processing the same run.
- A hard cap of 20 new Hermes runs per UTC day is enforced. No paid fallback is attempted.
- If the Hermes endpoint is unavailable or preflight fails, no model request is sent.

## Important current limitations

- The Worker-side bridge is implemented, but Hermes itself must be hosted separately and made reachable over authenticated HTTPS. This repository does not install or launch Hermes.
- Worker agents still need to run separately and poll `/agent/task`; they report completion through `/agent/tasks/:id/complete`.
- Gemini/Groq provider routing and their free-quota accounting are not yet integrated; the bridge uses the model configured inside the Hermes service.
- Apply D1 migrations in order: `0001` through `0010`. The test deployment workflow applies all 10 migrations (`0001` through `0010`) from `wrangler.test.jsonc` before deploying the test Worker.
- GitHub Actions deploy-test run #4 (`47428892459`) completed successfully, including remote test D1 migration application and test Worker deployment. The live `/health` endpoint reports `environment=test`.
- The Hermes service itself is external and its endpoint/runtime secrets are not verified by the Worker deployment. Do not set `HERMES_API_URL` or `HERMES_API_KEY` until the HTTPS endpoint and safe-tool preflight have been tested.
