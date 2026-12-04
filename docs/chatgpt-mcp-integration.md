# ChatGPT ↔ Paperclip integration

## What is implemented

The Worker exposes a dedicated, least-privilege MCP endpoint at `POST /mcp`. It is separate from the administrator API and accepts only the `PAPERCLIP_ASSISTANT_TOKEN` bearer secret.

Available MCP tools:

- `paperclip_list_organizations` — list organizations.
- `paperclip_list_tasks` — list recent tasks and statuses.
- `paperclip_create_task` — create a queued task in an existing organization.
- `paperclip_create_chat_thread` — create a persistent conversation.
- `paperclip_send_chat_message` — write a prompt into the conversation and create a queued Paperclip task.
- `paperclip_get_task_result` — read task status, event history, Hermes coordinator output and errors.
- `paperclip_check_hermes_preflight` — perform a read-only authenticated Hermes connectivity and safe-toolset check; returns sanitized readiness details and never exposes the Hermes API key.

The REST API under `/api/assistant/*` supports the same persistent threads/messages/results and accepts either the admin token (for the PWA) or the scoped assistant token.

## Security model

- Never use `HUB_ADMIN_TOKEN` as the ChatGPT connector credential.
- Create a separate random secret named `PAPERCLIP_ASSISTANT_TOKEN` in the test Worker.
- The MCP credential can create/read chat tasks, read task results, and invoke a read-only Hermes preflight; it cannot create agents, change organizations, access the terminal, read provider secrets or deploy code. All three MCP write tools require an `idempotency_key` argument (8–128 characters from letters, digits, `.`, `_`, `:`, `-`). A matching `Idempotency-Key` HTTP header is also accepted for clients that support dynamic request headers; if both are supplied, they must match.
- Keep the token in the connector's secret/bearer authentication field. Do not paste it into chat messages, task descriptions, source code or GitHub.
- Rotate/revoke the secret in Cloudflare if connector access is no longer needed.
- MCP and assistant routes are not enabled until the Worker secret is configured and the branch is deployed.

## Configure the test Worker

1. Open the Cloudflare dashboard and select Worker `paperclip-cloudflare-control-plane-test`.
2. Open Settings → Variables and Secrets.
3. Add an encrypted secret named `PAPERCLIP_ASSISTANT_TOKEN`.
4. Generate a strong random value locally (do not use an existing admin, Hermes, GitHub or provider key). Example in Termux:

   ```sh
   openssl rand -hex 32
   ```

5. Store the generated value directly in Cloudflare's secret field. Do not send it to ChatGPT.
6. Deploy only the `feature/mobile-control-center` branch to the test Worker after CI passes. Do not deploy to production as part of this setup.

## Configure a ChatGPT custom MCP connector

If the ChatGPT account/workspace exposes custom MCP connectors:

1. Open ChatGPT Settings → Apps/Connectors and the developer/custom connector setup.
2. Add a remote MCP server using the test Worker URL with path `/mcp`.
3. Choose bearer-token authentication and enter the `PAPERCLIP_ASSISTANT_TOKEN` secret.
4. Confirm that the connector discovers all six tools listed above.
5. Test read-only tools first (`paperclip_list_organizations`, `paperclip_list_tasks`), then send a harmless test prompt to a dedicated test organization.

Exact menu names and custom connector availability depend on the ChatGPT client and plan. The connector must be explicitly added by the user; a Worker endpoint alone does not automatically grant this chat a new tool.

## Idempotent writes

`paperclip_create_task`, `paperclip_create_chat_thread`, and `paperclip_send_chat_message` require an `idempotency_key` tool argument. The server also accepts an `Idempotency-Key` HTTP header as a transport-level fallback. The key is scoped to the tool name and stored in D1 with a SHA-256 hash of the normalized request and the original successful result. Repeating the same tool call with the same key and payload returns the original result without creating another task/thread/message. Reusing the key with a different payload returns HTTP 409 (`idempotency_key_reused_with_different_payload`). A concurrent request still being committed returns HTTP 409 (`idempotency_request_in_progress`). Missing, malformed, or conflicting keys return HTTP 400. Keep a key stable across retries of one logical operation; use a new key for a genuinely new operation.

## API notes

- Persistent chat history: `GET /api/assistant/threads`, `POST /api/assistant/threads`, `GET /api/assistant/threads/{thread_id}/messages`.
- Send a message/task: `POST /api/assistant/threads/{thread_id}/messages` with `{"content":"...","priority":3}`.
- Read task result: `GET /api/assistant/tasks/{task_id}`.
- MCP transport: stateless JSON-RPC over HTTP POST at `/mcp`, protocol version `2025-03-26`.

## Current limitations

- The test Worker deployment is confirmed successful (GitHub Actions deploy-test run #3); `/health` reports `environment=test`. The MCP credentialed handshake and ChatGPT connector connection are not yet verified. Runtime secret presence is unknown; do not infer it from the successful deployment.
- The chat assistant acknowledgement is a receipt, not an AI-generated conversational answer. Hermes execution output is shown separately as task result data.
- Hermes can only complete tasks it can execute with its currently configured model and toolsets. The MCP connector does not grant Hermes extra tools or bypass its safety policy.
- No public terminal or arbitrary shell tool is exposed.
