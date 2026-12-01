# Hermes Coordinator HTTP Protocol

This document defines the narrow HTTP boundary for a Hermes coordinator. The coordinator receives one parent task, may create bounded child tasks, observes their status, and reports the parent result. It never receives the administrative token. Root tasks are routed only to `coordinator` agents; child tasks are routed only to `worker` agents.

## Provisioning

1. Create an agent in the dashboard with role `coordinator` and provider `hermes`.
2. Copy the generated agent token at creation time. The plaintext token is shown only once; D1 stores only its SHA-256 hash.
3. Configure the external Hermes adapter with the Worker base URL and this agent token as a secret.
4. Do not put the token in task descriptions, URLs, source control, or logs.

All requests use:

```http
Authorization: Bearer <AGENT_TOKEN>
Content-Type: application/json
```

## Coordinator flow

### 1. Poll for the assigned parent task

`GET /agent/task`

Response:

```json
{
  "task": {
    "id": "task-uuid",
    "title": "Investigate the requested change",
    "description": "Task context",
    "priority": 2,
    "attempts": 1,
    "max_attempts": 3,
    "lease_expires_at": "2026-12-01T12:05:00.000Z"
  }
}
```

When no task is assigned, `task` is `null`. Poll at a modest interval; 20-30 seconds is a reasonable starting point.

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

Returns child task IDs, titles, statuses, priorities, and assigned agent IDs. The coordinator should wait until every child is terminal (`succeeded`, `failed`, or `cancelled`) before completing the parent.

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
- When a coordinator lease expires, its unfinished delegated descendants are cancelled before the parent is retried.
- A task that exhausts its attempts is marked `failed`.

## Hermes API safety preflight

The administrator can run `GET /api/hermes/preflight` after setting the `HERMES_API_URL` and `HERMES_API_KEY` Worker secrets. The endpoint makes read-only calls to Hermes, verifies bearer-authenticated API access and Responses API support, and refuses readiness unless the only enabled toolset is `memory`. Missing credentials, non-HTTPS URLs, unknown response schemas, unexpected tools, and network failures all fail closed.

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

## Important current limitations

- This repository implements the Worker-side protocol only. It does not install, launch, or configure Hermes.
- A separate Hermes adapter/process must make these HTTP requests and execute the actual reasoning/workflow.
- No model provider is called by this Worker. Gemini/Groq routing and free-quota enforcement remain separate future work.
- The D1 migrations must be applied in order before deployment: `0001`, `0002`, `0003`, `0004`.
- The Worker has not been deployed and no Cloudflare resources or secrets have been created by this change.


## Hermes bridge implementation notes

The Worker-side adapter uses Hermes' asynchronous Runs API. It sends a bounded task prompt with a stable per-task session and a deterministic `Idempotency-Key`, then polls the returned `run_id` on later Cron ticks. The Worker accepts only strict JSON plans containing at most ten bounded subtasks; malformed output is rejected rather than guessed.

Migration `0005_coordinator_runs.sql` stores one run per task attempt and phase, with a unique request key and unique Hermes run ID. A partial unique index on `(parent_task_id, delegation_key)` prevents duplicate delegated tasks if a scheduler invocation is replayed.

The Hermes API server can execute its enabled toolsets. The bridge must remain disabled unless the authenticated preflight confirms that only the explicitly permitted `memory` toolset is enabled. No Hermes request is made by this schema/protocol foundation alone.
