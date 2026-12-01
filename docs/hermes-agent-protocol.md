# Hermes Coordinator HTTP Protocol

This document defines the narrow HTTP boundary for a Hermes coordinator. The coordinator receives one parent task, may create bounded child tasks, observes their status, and reports the parent result. It never receives the administrative token.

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

## Important current limitations

- This repository implements the Worker-side protocol only. It does not install, launch, or configure Hermes.
- A separate Hermes adapter/process must make these HTTP requests and execute the actual reasoning/workflow.
- No model provider is called by this Worker. Gemini/Groq routing and free-quota enforcement remain separate future work.
- The D1 migrations must be applied in order before deployment: `0001`, `0002`, `0003`, `0004`.
- The Worker has not been deployed and no Cloudflare resources or secrets have been created by this change.
