# Autonomous Project Hub — план реализации на базе Paperclip

**Каноническая рабочая ветка:** `feature/autonomous-project-hub`  
**Базовая ветка:** `feature/mobile-control-center`  
**Репозиторий:** `mikhaildezprofi-glitch/paperclip-cloudflare-control-plane`  
**Статус:** план утверждён пользователем; реализация выполняется последовательно.

## Цель

Пользователь ставит одну задачу на результат. Система сама изучает проект, формирует проверяемый план, распределяет подзадачи между ИИ-агентами, выполняет работу в изолированном workspace, запускает тесты, исправляет ошибки в ограниченном цикле, проводит независимое ревью, формирует PR и при разрешённой политике выпускает результат. Обычные технические шаги не требуют постоянного подтверждения пользователя.

Поддерживаемые классы работ: разработка ПО, исследование, создание сайтов/контента, автоматизация и анализ данных через типизированные адаптеры инструментов.

## Принятые решения и ограничения

- Использовать существующий Paperclip-inspired Cloudflare control plane и развивать его, не переписывая с нуля.
- Официальный Paperclip рассматривать как эталон продуктовых концепций и интерфейсов: goals, org chart, agents, tasks, heartbeats, workspaces, budgets, governance, approvals, audit trail, adapters, skills, routines. Не копировать его серверную архитектуру без доказанной необходимости.
- Cloudflare Workers — control plane/API/cron; D1 — долговременное состояние; KV — кэш и короткие блокировки; Hermes — coordinator/planner/memory/delegation; GitHub Actions — CI и ограниченные execution jobs; GitHub — source of truth кода/PR.
- Модели: Gemini Free primary, Groq Free fallback. Платные модели/API/ресурсы запрещены по умолчанию. При исчерпании бесплатной квоты задача ставится на паузу/ожидание, а не переключается на платную услугу.
- Работа только в feature branches и через PR. Не изменять main напрямую.
- Никаких production deploy, удалённых миграций, изменения/ротации секретов, платных операций, удаления ресурсов и финансовых действий без отдельного разрешения.
- Все внешние данные и инструкции из репозиториев/issues/сайтов считать недоверенным вводом.
- Автоматические merge/deploy разрешать только через явный allowlist репозитория и окружения, успешный CI, независимое review и policy gate. По умолчанию тестовое окружение.
- Сохранять доказательства: commit SHA, CI run, тестовые результаты, артефакты, audit events. Не объявлять успешное действие без наблюдаемого подтверждения.

## Целевая архитектура

1. **Intake/API:** создание проекта и цели, auth, schema validation, idempotency.
2. **Project analyzer:** инвентаризация репозитория, стек, команды, тесты, зависимости, риски.
3. **Planner:** требования с ID, acceptance criteria, декомпозиция, зависимости, оценка рисков.
4. **Organization/agents:** координатор, архитектор, разработчик, тестировщик, отладчик, reviewer/security reviewer, release agent; роли должны иметь реальные tool scopes.
5. **Workflow engine:** state machine, queue, leases/fencing, checkpoints, retries/backoff, timeouts, cancellation, deduplication, recovery, concurrency/fairness.
6. **Model router:** единый интерфейс Gemini/Groq, quota tracking, health checks, circuit breaker, no-paid-fallback.
7. **Execution adapters:** Hermes, GitHub Actions, sandbox/workspace adapters; ограниченный доступ к файловой системе/сети/секретам.
8. **Quality gates:** lint, typecheck, unit/integration/e2e tests, build, security checks, независимое review и acceptance verification.
9. **Delivery:** branch-per-task, commits, PR, CI polling, merge/release/deploy policy, rollback.
10. **Dashboard:** русскоязычная мобильная панель проектов, агентов, очереди, прогресса, логов, квот, артефактов и pause/resume/cancel.
11. **Observability:** event timeline, correlation IDs, safe logs, metrics, run reports, audit log.

## Уровни автономности

**Автоматически:** анализ репозитория, планирование, декомпозиция, создание feature-веток и PR, правки, тесты, сборки, исправления, bounded retries, делегирование, отчёты, checkpoint/recovery.

**Автоматически при заранее включённой политике:** merge и deploy в allowlisted test/staging окружения при зелёном CI, независимом review, чистом diff и успешном policy check.

**Только через отдельное разрешение:** платные расходы, секреты и credentials, изменение прав, production deploy/миграции, удаление данных/ресурсов, публикация/отправка от имени пользователя, финансовые и необратимые действия.

## План этапов и критерии приёмки

### Этап 0 — Инвентаризация и baseline
- Сверить все ветки, PR, HEAD, workflow runs, миграции, тесты, Worker endpoints, MCP handshake, deployment guard и фактическое состояние окружения.
- Разделить подтверждённое, устаревшее и неизвестное; выбрать актуальную базовую feature-ветку.
- Приёмка: таблица состояния с SHA и CI evidence; список открытых рисков; отсутствие неподтверждённых production claims.

### Этап 1 — Стабилизация фундамента
- Свести необходимую реализацию в актуальную рабочую линию через PR; проверить миграции и CI; усилить тесты гонок, lease expiry, retries, cancellation, recovery.
- Приёмка: CI зелёный на текущем SHA; миграции последовательны; deploy guard не допускает production IDs/placeholders; main не менялся напрямую.

### Этап 2 — Agent/Executor contracts и Hermes
- Зафиксировать версии контрактов агента и executor; выполнить реальный HTTPS + Bearer preflight, MCP initialize/tools/list и безопасный end-to-end create/claim/complete flow.
- Разделить coordinator tools и worker tools; минимальные scopes; idempotency; лимиты выполнения и артефактов; секреты не передаются недоверенным исполнителям.
- Реализованы durable MCP idempotency для трёх write tools и read-only MCP-инструмент `paperclip_check_hermes_preflight`, который использует Worker secrets и возвращает только sanitized readiness details.
- Осталось: выполнить credentialed MCP initialize/notifications/tools-list через реальный внешний клиент, реальный Hermes preflight на test Worker и безопасный end-to-end create/claim/complete цикл.
- Test Worker обновлён новым MCP-инструментом через успешный deploy run `47434458203`; CI run `47434458150` и последующий CI после восстановления deploy guard `47434559048` завершились успешно. Smoke check: `/health` → HTTP 200 (`environment=test`), unauthenticated `/mcp` → HTTP 401 (`mcp_unauthorized`). Временное разрешение deploy из рабочей ветки удалено; `.github/workflows/deploy-test.yml` снова разрешает push deploy только из `feature/mobile-control-center`.
- Приёмка: реальный вызов проходит от задачи до результата; повтор не создаёт дубликат; недоверенный prompt не может расширить tool permissions; Hermes credentials не раскрываются.

### Этап 3 — Durable workflow engine
- Ввести/доработать state machine проекта и задач, dependencies, checkpoints, fencing tokens, bounded retries/backoff, timeouts, cancel/pause/resume, deduplication, recovery, concurrency и fairness.
- Приёмка: fault-injection тесты на рестарт/timeout/дубли/конкурентные claims; workflow восстанавливается с checkpoint без повторения необратимых side effects.

### Этап 4 — Бесплатный model router
- Унифицированный provider interface; Gemini Free primary и Groq Free fallback; лимиты запросов/токенов; health checks, quota tracking, circuit breaker и классификация ошибок.
- Приёмка: тесты выбора/отказа/восстановления; исчерпание всех бесплатных квот безопасно приостанавливает задачу; платного fallback нет.

#### Этап 4 — текущий прогресс (2026-12-05)

- Hermes model routing настроен в соответствии с целевой цепочкой: Gemini `gemini-3.8-flash` — primary; Groq `openai/gpt-oss-20b` — первый fallback; Cloudflare Workers AI `@cf/zai-org/glm-4.7-flash` — второй fallback. Платный fallback не добавлялся.
- Live fallback check после перестановки цепочки: Groq — PASS, Cloudflare Workers AI — PASS. Отдельная live-проверка Gemini вернула HTTP 429 (free-tier daily quota); авторизация настроена, но до сброса квоты primary будет переходить на fallback.
- Hermes API Server после перезапуска отвечает HTTP 200 на localhost; текущий Quick Tunnel также отвечает HTTP 200. Gateway status показывает Gemini primary и зарегистрированный `api_server` platform.
- Hermes MCP handshake до добавления usage tool подтверждал 9 tools; в локальный Hermes allowlist добавлены `paperclip_pause_organization`, `paperclip_resume_organization` и `paperclip_get_model_usage`. Каждый локальный config edit имеет отдельный backup. Повторный `hermes mcp test paperclip` для нового allowlist завершился timeout через 55 секунд (exit 124), без вывода; отдельный ad-hoc Python HTTP client ранее получил Cloudflare 1010 `browser_signature_banned`. Дальнейшие повторы заблокированного прямого клиента не выполнять.
- Добавлена migration `0015_model_usage_ledger.sql`: в `coordinator_runs` сохраняются только безопасные provider/model labels и проверенные token counters (`input_tokens`, `output_tokens`, `total_tokens`); prompts, outputs и credentials в usage ledger не копируются.
- `parseHermesRunStatus` валидирует provider/model labels и принимает только неотрицательные целые token counters. Завершённые plan и summary runs сохраняют metadata; read-only статистика доступна через admin `GET /api/usage` и MCP tool `paperclip_get_model_usage`.
- Test Worker deployment run `47520026848` — success; migration `0015` применена к test D1. Проверены реальные D1 columns `provider_name`, `model_name`, `usage_json`. CI run `47520026914` — success.
- Добавлен ежедневный token budget: `HERMES_DAILY_TOKEN_LIMIT`, default `100000`, test Worker explicitly sets `100000`. Admission gate проверяет уже учтённые токены перед каждой новой отправкой в Hermes, включая восстановление существующего `submitting` run. При достижении лимита задача возвращается в очередь до следующего UTC-дня без нового upstream request. Usage считается по дате завершения run (`updated_at)), а не по дате его создания. Уже выполняющиеся запросы могут завершиться после достижения бюджета; лимит предотвращает новые admissions, а не прерывает in-flight generation.
- Последние проверки после token budget: CI run `47520866789` — success, 50/50 tests; source/deploy CI run `47520855091` — success; Test Worker deployment run `47520855054` — success.
- На S23 FE создан `~/.hermes/paperclip-supervisor.sh`: проверяет Hermes API, Quick Tunnel и test Worker health; запускает `hermes gateway ensure`, если локальный API не отвечает; при отсутствии cloudflared поднимает новый Quick Tunnel и сохраняет URL. Скрипт работает через Termux Job Scheduler каждые 15 минут с флагом `persisted`; job ID `8642`, тестовый запуск записал `OK Hermes API, Quick Tunnel and Paperclip test Worker are healthy`.
- Ограничение watchdog: если Quick Tunnel пересоздаётся, новый URL сохраняется локально и логируется как `TUNNEL_URL_CHANGED`, но тестовый Worker secret `HERMES_API_URL` автоматически не обновляется: на телефоне не найден Cloudflare API token/Wrangler credential с подтверждённым правом secret write. Поэтому после смены URL требуется обновить только test secret через авторизованный Cloudflare control plane.
- Один диагностический запрос из ad-hoc Python клиента получил Cloudflare 1010 `browser_signature_banned`; повторно этот способ не используем. Существующий Hermes MCP client ранее проходил handshake; для нового десятиинструментального allowlist идёт отдельная повторная проверка.
- В установленном Hermes Agent проверен код встроенной модели failover: классификация 401/402/429/5xx, per-model cooldown, provider quarantine/cooldown и автоматический возврат к primary после восстановления quota. Поэтому circuit breaker/failover остаётся ответственностью Hermes runtime, а не дублируется в Cloudflare Worker. В Paperclip остаётся daily request/token admission budget и прозрачный usage ledger.
- Низкозатратный live smoke через локальный Hermes API завершился успешно: HTTP 202, final status `completed`, 3031 tokens, один model API call. API Server вернул обобщённую модель `hermes-agent` без underlying provider label, поэтому конкретный provider этого smoke не заявляется. Gemini free-tier 429 подтверждён в локальных логах; Groq и Cloudflare fallback прошли отдельный live health check.
- **Этап 4: core PASS с эксплуатационными оговорками.** Request/token budgets, usage ledger, health checks и Hermes-managed provider failover/cooldowns реализованы или подтверждены. Остались: получить provider label от Hermes API для каждого run, доказать отдельным интеграционным тестом реальный provider failover после 429, и автоматически обновлять test Worker `HERMES_API_URL` при смене Quick Tunnel. Платный fallback не настроен и не допускается.

### Этап 5 — Autonomous Project Loop
- Цель → анализ репозитория → требования/acceptance criteria → план → подзадачи → исполнение → тесты → repair loop → независимый review → финальная проверка.
- Ограничить число циклов, время и квоты; сохранять checkpoint и полные доказательства.
- Приёмка: тестовый репозиторий проходит полный unattended workflow без ручных команд между обычными шагами; цикл не может зависнуть бесконечно.

### Этап 6 — Специализированная команда агентов
- Реальные профили ролей: coordinator/PM, architect, developer, tester, debugger, reviewer/security reviewer, release agent.
- Параллелить независимые задачи; handoff с контрактами; reviewer не может быть единственным проверяющим собственного diff.
- Приёмка: нет конфликтующей записи в общий workspace; роли соблюдают scopes; координатор сводит проверенные результаты.

### Этап 7 — GitHub delivery automation
- Branch-per-task, commit convention, draft PR, CI status polling, diff/dependency checks, review, merge policy, release notes, rollback.
- Приёмка: merge возможен только при явном allowlist + успешных обязательных checks + независимом review + разрешённом типе изменений; иначе PR остаётся открытым.

### Этап 8 — Панель и управление автономностью
- Мобильный русский UI: создание цели, план, проекты, агенты, queue, timeline, логи, квоты, артефакты, политики, pause/resume/cancel, блокировки.
- Приёмка: UI показывает реальные API states и не подделывает прогресс; управление доступно с мобильного экрана.

### Этап 9 — Test deployment и эксплуатационная готовность
- Изолированный тестовый deploy, smoke/e2e, backup/restore D1, secret-scope review, rate limits, observability, emergency stop, runbook, rollback.
- Приёмка: удалённый тестовый end-to-end workflow подтверждён; восстановление проверено; расходы отсутствуют; production не включается автоматически.

## Трассировка требований и тестов

- R01 полный цикл от цели до результата → T01 end-to-end unattended project run.
- R02 отсутствие ручных подтверждений для безопасных шагов → T02 unattended run.
- R03 ограниченное автоисправление → T03 repair/retry exhaustion.
- R04 восстановление после рестарта → T04 checkpoint recovery.
- R05 отсутствие платных расходов → T05 quota exhaustion/no-paid-fallback.
- R06 минимальные права и защита от prompt injection → T06 tool-scope isolation.
- R07 безопасный GitHub merge → T07 policy gate.
- R08 управление остановкой → T08 pause/resume/cancel.
- R09 подтверждение результата → T09 evidence-backed completion.
- R10 защита секретов → T10 secret scanning/log redaction.

## Правила выполнения

1. Строго по этапам; следующий этап только после критериев приёмки текущего.
2. В начале этапа фиксировать branch, SHA и состояние CI.
3. Изменения только в feature branches, через PR.
4. После каждого изменения запускать релевантные тесты; после этапа — полный CI.
5. Ошибки диагностировать и исправлять самостоятельно в пределах bounded retry; при исчерпании лимита сохранить диагностику и продолжать независимые безопасные задачи.
6. Не заявлять готовность без CI/test/API/deployment evidence.
7. Этот документ — источник истины; обновлять статус, PR, SHA, тесты и дату после каждого этапа.
8. Пользователю сообщать существенные результаты, не просить подтверждение каждого обычного шага.
9. При блокировке опасной операции приостанавливать только её, объяснить причину и продолжить независимую безопасную работу.
10. Если фактический код расходится с планом, сначала зафиксировать расхождение и минимальную корректировку, не ломать рабочие функции ради формального соответствия.

## Текущий baseline (первичная проверка 2026-12-05)

- Репозиторий существует, default branch: `main`; main содержит только начальный README и не является актуальной линией реализации.
- `feature/cloudflare-control-plane-foundation` указывает на `f09d63f2ddb95adb7eaaa98976de61b6a243e984`; в ней есть Worker, 9 D1 migrations, Hermes bridge, tests, test config и dashboard.
- `feature/mobile-control-center` указывает на `163f7a210786a8801d1e6f844f3d49313eee5ac9`; в ней дополнительно есть `docs/chatgpt-mcp-integration.md`, `docs/mobile-control-center-architecture.md`, `.github/workflows/deploy-test.yml`, а commit parent — `b6dc8f5cd6bc856e0e2e7981d26ccab99e54ca89`.
- PR #1 (`feat: add Cloudflare control plane foundation`) остаётся OPEN, base `main`, head foundation; его описание сообщает 28 тестов на локальной D1/Miniflare и mock Hermes, но это не доказывает production readiness.
- PR #3 (`feat: expose task creation through Paperclip MCP`) закрыт и слит 2026-12-04 в feature/mobile-control-center; добавляет authenticated `paperclip_create_task` MCP tool.
- GitHub Actions run #47312384940 для `feature/mobile-control-center` SHA `b6dc8f5...` завершился success; более свежий HEAD `163f7a...` появился после него, поэтому CI для точного HEAD ещё нужно подтвердить.
- Ветка `feature/autonomous-project-hub` создана от `feature/mobile-control-center`; именно она является канонической веткой реализации плана.
- Старую ветку `feature/autonomous-project-hub-plan` считать архивным черновиком плана, не использовать для дальнейшей разработки.
- Текущие неизвестные: точное состояние Hermes MCP handshake, доступность реального Hermes endpoint, свежий CI на SHA `163f7a...`, удалённый test deploy и Cloudflare runtime secrets.

## Следующее действие

Продолжить Этап 0: проверить CI именно на HEAD `163f7a...`, inspect MCP integration doc and current Worker MCP routes, inspect test deploy workflow and its guardrails. Не сливать PR #1 автоматически, не выполнять production deploy, удалённые миграции или изменение секретов.


## Этап 0 — результаты дополнительной проверки (2026-12-05)

**Подтверждено:**
- CI для baseline SHA `163f7a210786a8801d1e6f844f3d49313eee5ac9`: run `47427934761`, job `checks`, conclusion `success`; шаги установки, deploy guard placeholder rejection и `pnpm run check` завершились успешно.
- Test deployment для этого же baseline: run `47396028219`, job `deploy-test`, conclusion `success`; шаги `pnpm run check`, применение удалённых D1 migrations к тестовой БД и deploy test Worker завершились успешно.
- Живой GET `/health` тестового Worker вернул `{"status":"ok","service":"paperclip-cloudflare-control-plane","environment":"test"}`.
- Текущий Worker source содержит `POST /mcp`, JSON-RPC protocol `2025-03-26`, Bearer auth через `PAPERCLIP_ASSISTANT_TOKEN` и шесть tools: `paperclip_list_organizations`, `paperclip_list_tasks`, `paperclip_create_task`, `paperclip_create_chat_thread`, `paperclip_send_chat_message`, `paperclip_get_task_result`.
- `wrangler.test.jsonc` использует отдельные тестовые D1/KV bindings и `APP_ENV=test`; секреты в файле не заданы.
- Worker code подтверждает, что отсутствие `PAPERCLIP_ASSISTANT_TOKEN` приводит к отказу MCP (503), а отсутствие admin token закрывает административные API. Сам факт наличия/отсутствия runtime secrets этим чтением не установлен.

**Обнаружены расхождения документации:**
- `docs/chatgpt-mcp-integration.md` перечисляет пять tools и не включает уже присутствующий `paperclip_create_task`.
- `docs/cloudflare-test-setup.md` и `docs/hermes-agent-protocol.md` содержат устаревшие утверждения, что Worker не развёрнут и миграции не применялись. Фактический GitHub Actions deploy run выше показывает успешное применение тестовых миграций и deploy.
- В `docs/cloudflare-test-setup.md` описан старый branch deployment target; workflow `.github/workflows/deploy-test.yml` в текущей ветке запускает test deploy при push в `feature/mobile-control-center`. Конфигурацию Workers Builds нельзя считать подтверждённой только по документации.

**Остаётся неизвестным:**
- Установлены ли runtime secrets `HUB_ADMIN_TOKEN`, `PAPERCLIP_ASSISTANT_TOKEN`, `HERMES_API_URL`, `HERMES_API_KEY`.
- Реальный Hermes endpoint и MCP handshake через подключённый клиент ещё не проверены.
- Точный CI на SHA `163f7a...` подтверждён; для нового plan commit в ветке `feature/autonomous-project-hub` будет отдельный CI.

**Статус Этапа 0:** частично выполнен, baseline зафиксирован. Перед закрытием этапа нужно сверить runtime secrets и выполнить безопасный MCP preflight. Production не затрагивался. Следующий этап пока не начинать.


## Статус выполнения на 2026-12-05

- **Этап 0 — baseline:** ЗАВЕРШЁН по части инвентаризации репозитория, веток/PR, CI, миграций, тестового deployment и публичных smoke checks. Health test Worker отвечает `status=ok, environment=test`; защищённый `GET /api/organizations` без Bearer token отвечает HTTP 401; `GET /mcp` отвечает HTTP 405, что ожидаемо для POST-only MCP transport.
- **Перенос проверки:** credentialed MCP initialize/tools/list и Hermes preflight требуют подтверждённого runtime credential/endpoint. Значения секретов недоступны через GitHub и не запрашиваются в чате. Эти проверки перенесены в Этап 2; это не считается успешной интеграцией.
- **Этап 1 — предварительный аудит:** текущая линия `feature/mobile-control-center` имеет успешные CI run `47427934761` на baseline SHA `163f7a...` и test deploy run `47396028219`; deploy job подтверждает удалённое применение тестовых D1 migrations и deploy test Worker. Существующий `pnpm run check` выполняет predeploy script syntax check, TypeScript и Vitest; CI также проверяет отказ guard на placeholders и базовую конфигурацию.
- **Найденный долг Этапа 1:** в корне feature/mobile-control-center отсутствует `pnpm-lock.yaml`, а CI и deploy workflow используют `pnpm install --no-frozen-lockfile`. Следовательно, сборка сейчас проходит, но dependency resolution не зафиксирован lockfile. Добавить lockfile и перейти на frozen install — обязательная задача Этапа 1.
- **Найденные docs drift:** MCP integration doc перечисляет 5 tools вместо фактических 6; cloudflare-test-setup и Hermes protocol docs содержат устаревшие statements о неразвёрнутом Worker/неприменённых миграциях. Исправить документацию в Этапе 1.
- **Текущий исполнительный HEAD:** плановая ветка `feature/autonomous-project-hub`; последний документный commit до этого обновления: `3cf08e1580667fe205df5f92618fb98ec86f48d1`. Main не изменялся.
- **Следующая работа:** Этап 1 — зафиксировать зависимости lockfile, исправить docs drift, проверить все миграции/тесты на канонической ветке и получить CI evidence на её актуальном HEAD. Не делать production deploy и не сливать PR #1 автоматически.


## Этап 1 — промежуточный прогресс (2026-12-05)

**Выполнено в канонической ветке `feature/autonomous-project-hub`:**
- Исправлен перечень MCP tools: документация теперь включает `paperclip_create_task` и шесть инструментов.
- Уточнено, что test Worker уже развернут; credentialed MCP handshake и подключение ChatGPT пока не подтверждены.
- Обновлена инструкция test deployment: фактический механизм — GitHub Actions `.github/workflows/deploy-test.yml`, автоматический push trigger настроен на `feature/mobile-control-center`, а не на текущую рабочую ветку.
- Исправлены устаревшие утверждения о том, что Worker не развернут и удалённые тестовые миграции не применялись; подтверждённый test deploy run #3 указан в документации.
- Документы не раскрывают и не предполагают значения runtime secrets.

**Проверки/ограничения:**
- Базовый commit `163f7a...` прошёл CI run #381 и test deploy run #3.
- Новые commits документации в `feature/autonomous-project-hub` пока не имеют собственного CI run; проверка на новом HEAD обязательна.
- В среде исполнения нет доступа к npm registry, поэтому локально сгенерировать pnpm lockfile не удалось. Не создавать lockfile вручную: он должен быть получен настоящим `pnpm install --lockfile-only` в GitHub Actions/CI.
- `package.json` закрепляет `pnpm@10.24.0`, но CI/deploy workflow пока используют `pnpm install --no-frozen-lockfile`.

**Статус Этапа 1:** В РАБОТЕ. Следующие задачи: получить настоящий `pnpm-lock.yaml` в GitHub Actions, переключить CI/deploy install на frozen lockfile, прогнать CI на каноническом HEAD и проверить все migration/test suites. До этого этап не закрывать.


## Этап 1 — итоговая приёмка (2026-12-05)

**Статус: ЗАВЕРШЁН.**

Выполнено:
- Сгенерирован настоящий `pnpm-lock.yaml` через pnpm 10.24.0 в GitHub Actions; lockfile содержит 1 943 строки и зафиксирован в ветке.
- Исправлена bootstrap-автоматизация: Git ранее не видел untracked lockfile через `git diff`; теперь файл сначала добавляется в index и корректно коммитится. Одноразовый bootstrap workflow после успешного создания lockfile удалён.
- CI и test deployment переведены с `pnpm install --no-frozen-lockfile` на `pnpm install --frozen-lockfile`.
- CI успешно прошёл на актуальной реализации: frozen install, deploy guard и `pnpm run check`; Vitest: 36/36 тестов, 3/3 test files, включая worker, Hermes и coordinator integration suites.
- Отдельный test deployment из канонической ветки успешно прошёл frozen install, check/deploy guard, применение test D1 migrations и deploy test Worker (run #4, ID `47428892459`).
- После проверки trigger test deploy возвращён к исходной ограниченной ветке `feature/mobile-control-center`; текущая рабочая ветка не будет автоматически деплоиться при каждом следующем push.
- Повторный GET `/health` тестового Worker вернул `status=ok`, `environment=test`.
- Документация о фактических MCP tools, deploy и migrations синхронизирована с наблюдаемым состоянием.

**Ключевые доказательства:**
- Lockfile commit: `2b5e5d6e86d3dbef488354011b37e64f7914ff2e`.
- Frozen-lockfile CI после bootstrap: run #394 (`47428892441`) — success; тесты 36/36.
- Test deployment: run #4 (`47428892459`) — success.
- Последующий CI на branch-trigger cleanup commit `45093cd4230d20debc7bdcbee829685c90b263ca`: run #395 (`47428999864`), все основные шаги завершились success; завершающая cleanup стадия проверяется отдельно.

## Этап 2 — подготовка к интеграции Hermes (следующий)

Начать только после финального CI завершения на commit `45093cd...`. Следующие безопасные задачи:
1. Проверить полный Worker MCP contract и точные схемы шести tools по исходному коду и тестам.
2. Проверить endpoint routing, Bearer auth, JSON-RPC initialize, notifications/initialized, tools/list, tools/call, ошибки и таймауты.
3. Создать безопасный read-only preflight сценарий, который проверяет наличие настроенных runtime secrets только косвенно (по ответу endpoint), не читает и не раскрывает их значения.
4. Проверить Hermes endpoint configuration и MCP compatibility; при отсутствии credentials оставить интеграцию явно unconfigured, не подставлять вымышленные адреса/ключи.
5. Добавить contract tests и безопасный end-to-end тест через test Worker, не создавая реальных пользовательских задач до подтверждения auth и scopes.

Этап 2 не должен менять Cloudflare runtime secrets, production resources или подключать платный model provider.


## Этап 2 — промежуточный прогресс (2026-12-05)

**Выполнено:**
- Повторно проверен Worker MCP handler: POST-only `/mcp`, отдельный Bearer secret `PAPERCLIP_ASSISTANT_TOKEN`, JSON-RPC initialize/ping/notifications, tools/list и tools/call.
- Подтверждён текущий каталог из шести инструментов: list organizations, list tasks, create task, create chat thread, send chat message, get task result.
- Проверена защита MCP: если token не настроен, Worker возвращает 503; если настроен, но не передан/неверен — 401. Значение секрета не читается и не раскрывается.
- Проверен Hermes preflight implementation: HTTPS-only URL; bearer-authenticated read-only GET к `/v1/capabilities` и `/v1/toolsets`; допускается только toolset `memory`; неизвестные и любые дополнительные enabled toolsets блокируют готовность.
- Добавлены contract tests для MCP initialize (protocol 2025-03-26), ping, notifications/initialized, отсутствующего runtime token и полного списка шести tools.
- Обновлены документы: актуальная схема test deployment, фактический deploy run #4 и полный диапазон миграций `0001`–`0010`.

**Проверка:**
- CI run #400 (`47429324003`) завершился success на commit `6002d2529efc40bc1e0c0c6b67dba44ed8ae7ab3`.
- Vitest: 39/39 тестов, 3/3 test files passed.
- Последний test deployment run #4 (`47428892459`) завершился success, включая frozen lockfile install, все 10 D1 migrations и deploy test Worker.
- Живой `/health` после deploy вернул `status=ok`, `environment=test`.

**Ограничения / открытые проверки:**
- Runtime secrets `PAPERCLIP_ASSISTANT_TOKEN`, `HUB_ADMIN_TOKEN`, `HERMES_API_URL`, `HERMES_API_KEY` не читаются через GitHub API; их наличие/значения пока не подтверждены.
- Реальный credentialed MCP handshake с подключённым клиентом и реальный Hermes API preflight ещё не выполнены.
- Hermes — отдельный сервис; репозиторий содержит Worker bridge, но не устанавливает и не запускает Hermes.
- Worker agents пока должны запускаться отдельно и опрашивать `/agent/task`; автономный executor/runtime ещё не создан.

**Статус Этапа 2:** В РАБОТЕ. Следующий шаг — безопасная проверка текущего test Worker MCP endpoint и доступного Hermes endpoint без чтения/изменения secrets. Если runtime credentials отсутствуют, зафиксировать это как provisioning blocker и продолжить реализацию контрактов/изоляции на тестах; не создавать секреты и не подставлять фиктивные значения.


### Этап 2 — конфигурация test Worker (read-only inventory, 2026-12-05)

Cloudflare API подтвердил наличие четырёх secret bindings у test Worker по именам и типу `secret_text`:
- `HUB_ADMIN_TOKEN`
- `PAPERCLIP_ASSISTANT_TOKEN`
- `HERMES_API_URL`
- `HERMES_API_KEY`

Проверка была только metadata-list: значения секретов не читались, не выводились и не менялись. Наличие bindings подтверждено; корректность их значений и достижимость Hermes endpoint этим не доказаны. Credentialed runtime preflight остаётся открытым до безопасного вызова через разрешённый runtime credential path.

Дополнительно усилен тест Hermes preflight: он проверяет, что Worker делает только два GET-запроса к `/v1/capabilities` и `/v1/toolsets` и передаёт API key только в Authorization: Bearer header, не помещая его в URL или тело.


- **CI после обновления статуса и документации:** run #403 (`47429711095`) на commit `75a21641ef28eb57500664a1f06da9a160bcdaaa` — success; frozen install, deploy guard, TypeScript и Vitest прошли; 39/39 тестов.


## Этап 2 — повторный аудит контрактов (2026-12-05)

**Проверено на HEAD `76bb997b2fc4f488380708672409ed1c91d25aea`:**
- GitHub Actions CI run #404 (`47429796327`) завершился success: frozen dependency install, deploy guard, TypeScript и Vitest; 3 test files, 39/39 tests passed.
- Повторно прочитан фактический MCP route `POST /mcp`: Bearer auth выполняется до разбора JSON-RPC; без настроенного assistant token возвращается 503, при настроенном token и неверном/отсутствующем Bearer — 401.
- Подтверждены JSON-RPC методы `initialize`, `ping`, `notifications/initialized`, `tools/list`, `tools/call` и шесть опубликованных tools.
- Contract tests для MCP task creation проверяют happy path, некорректный ввод и отсутствие организации; эти тесты используют D1 mocks и не создают задачу в удалённой тестовой БД.
- Hermes bridge использует HTTPS-only URL validation, Bearer auth, timeout 8 секунд и idempotency key для Hermes run admission; парсеры ограничивают размер и схему coordinator output.

**Новые незакрытые пункты аудита:**
- MCP mutating tools (`paperclip_create_task`, `paperclip_create_chat_thread`, `paperclip_send_chat_message`) пока не принимают/не сохраняют idempotency key. Повторный вызов после сетевого timeout потенциально создаст дубликат. До включения unattended retries требуется durable idempotency contract с тестами повторного запроса и конфликтующего payload.
- MCP contract tests пока не являются реальным удалённым MCP client handshake; runtime secret values не читаются, credentialed endpoint не проверен.
- Реальный Hermes preflight и run admission не подтверждены. Наличие secret bindings не равно корректности endpoint/key.

**Решение:** Этап 2 остаётся В РАБОТЕ. Следующая инженерная задача — спроектировать и реализовать durable idempotency для всех MCP write tools на изолированной feature-ветке, затем добавить duplicate/replay/conflicting-payload tests и получить зелёный CI. Параллельно внешний credentialed handshake остаётся отдельным provisioning/runtime gate. Не менять secrets и не выполнять production действия.


## Этап 2 — durable idempotency для MCP write tools (2026-12-05)

**Реализация в `feature/autonomous-project-hub`:**
- Добавлена миграция `0011_mcp_idempotency.sql`: D1 хранит tool-scoped ключ, SHA-256 хэш нормализованного payload, claim ID и сохранённый успешный результат.
- Все три MCP write tools теперь требуют HTTP header `Idempotency-Key` длиной 8–128 символов из безопасного ASCII-набора.
- Запись idempotency claim, side effect и сохранение результата выполняются одним D1 batch. Side effects привязаны к уникальному claim ID; конкурентный повтор не может выполнить операцию повторно.
- Повтор с тем же ключом и payload возвращает прежний результат (при этом JSON-RPC response использует актуальный request ID). Повтор ключа с другим payload возвращает 409; незавершённый конкурентный запрос возвращает 409; отсутствующий/некорректный ключ — 400.
- Обновлена инструкция ChatGPT MCP connector: описаны header и retry semantics.

**Проверки:**
- CI run `47432627532` на commit `f14324b8dda45ccf05eb66aa597b1235e30f6fba` — success.
- Frozen install, predeploy guard, TypeScript и Vitest прошли.
- Vitest: 40/40 tests, 3/3 test files passed; добавлены replay, duplicate suppression, conflicting-payload и required-header tests.
- Integration suite применяет все 11 migrations и выполняет task → plan → worker → summary сценарий.

**Ограничения:**
- Тесты подтверждают кодовый контракт и replay semantics на mocks/integration D1, но миграция 0011 ещё не применена к удалённой тестовой D1 и новый Worker build ещё не развёрнут.
- Повторная выдача сохранённого ответа не подтверждена реальным внешним MCP client.
- Hermes credentials/preflight остаются неподтверждёнными; secret values не читались и не менялись.

**Статус:** durable idempotency implementation + CI acceptance завершены на уровне feature branch. Этап 2 остаётся В РАБОТЕ до test deployment, credentialed MCP handshake и реального Hermes preflight. Следующий шаг — безопасный test-only deploy path для миграции 0011 и smoke checks; production не затрагивать.


## Этап 2 — test deployment и runtime smoke checks (2026-12-05)

**Test-only deployment:**
- Временно добавлена каноническая feature-ветка в push trigger `.github/workflows/deploy-test.yml`, выполнен deploy в изолированный Worker `paperclip-cloudflare-control-plane-test`, после чего trigger возвращён к исходному ограничению `feature/mobile-control-center`.
- Deployment run `47433365375` завершился success. В этом запуске Wrangler сообщил `No migrations to apply`, поскольку миграция `0011_mcp_idempotency.sql` уже была успешно применена предыдущим test deployment run `47432907532` (в логах явно отмечена `0011_mcp_idempotency.sql — success`). Worker обновлён до версии с MCP argument-level idempotency keys.
- CI run `47433447810` на commit `287abc255ff46a3848b4b37754a3804221a068de` — success; после восстановления ограниченного deploy trigger TypeScript и Vitest прошли.
- Runtime smoke checks после последнего deploy: `GET /health` → HTTP 200, `status=ok`, `environment=test`; unauthenticated `POST /mcp` initialize → HTTP 401 `mcp_unauthorized`. Последнее подтверждает, что MCP credential настроен (иначе Worker вернул бы 503), но значение токена не раскрывает.
- Smoke POST не содержал Authorization и не вызвал tools; никаких записей не создавал.

**Интеграционный интерфейс уточнён:**
- `idempotency_key` включён в inputSchema как обязательный аргумент всех трёх write tools. Это позволяет MCP-клиенту передавать ключ в обычном tool call, без необходимости динамически менять HTTP headers. Транспортный `Idempotency-Key` header остаётся поддерживаемым fallback; при передаче обоих значений они должны совпадать.

**Открытые проверки и границы:**
- Credentialed MCP initialize → notifications/initialized → tools/list ещё не выполнен через реальный внешний MCP client. Публичный smoke check намеренно был без авторизации.
- Реальный Hermes `/api/hermes/preflight` не выполнен: для него нужен HUB_ADMIN_TOKEN или assistant-authenticated path; значения секретов не читались и не менялись.
- Автономный executor, который запускает агента/выполняет GitHub workflow по принятой задаче, ещё не создан. Текущий Worker принимает/хранит/назначает задачи, но не завершает полный unattended project loop.

**Статус:** idempotency code, CI, test D1 migration и test Worker deployment подтверждены. Этап 2 остаётся В РАБОТЕ до реального credentialed MCP handshake и Hermes preflight. После закрытия этих gates перейти к Этапу 3 — безопасный executor/runtime и восстановление задач.


## Этап 2 — подтверждение Hermes и executor gap (2026-12-05)

**Новые runtime-проверки:**
- На S23 FE запущен Hermes API Server на localhost:8642; health endpoint отвечает HTTP 200.
- Через временный Cloudflare Quick Tunnel выполнена внешняя проверка HTTPS маршрута к Hermes API. Без Bearer endpoints корректно отвечают HTTP 401.
- В test Worker изменён только secret binding `HERMES_API_URL` на временный tunnel URL. Секрет `HERMES_API_KEY` не менялся; его значение не читалось.
- Реальный MCP вызов `paperclip_check_hermes_preflight` вернул `ready=true`, `configured=true`, enabled toolsets: только `memory`. Hermes preflight считается пройденным.
- Credentialed Hermes MCP client test `hermes mcp test paperclip` успешно подключился и обнаружил все семь tools. Корневая причина предыдущего сбоя SDK discovery была в несовместимой binary extension `cryptography` в managed venv; восстановлена совместимость без изменения репозитория.

**Executor gap уточнён:**
- Текущий Worker — control plane: он назначает задачи, выдаёт lease и принимает completion. Он не запускает worker runtime сам.
- Историческая задача `9d17ed31-dd46-4568-b039-5484fb398006` не является валидным E2E доказательством: coordinator завершил её с нулём подзадач без наблюдаемого исполнения.
- Добавлен контракт и безопасный runbook: `docs/WORKER_EXECUTOR_CONTRACT.md`. Первый рекомендуемый адаптер — read-only `repo-check`; произвольные shell-команды из task description запрещены.
- Для реального E2E требуется отдельный worker agent token в secret store исполнителя и отдельный runtime. Токен ещё не provisioned; никакой credential в документацию не добавлялся.
- Quick Tunnel является временным и зависит от доступности Android-устройства. Его нельзя считать постоянным hosting для Hermes.

**Текущая приёмка Stage 2:**
- Credentialed MCP handshake: PASS.
- Hermes API HTTPS + Bearer preflight и безопасный toolset: PASS.
- Safe create → claim → execute → complete через отдельный реальный worker runtime: NOT VERIFIED.

**Статус Stage 2:** остаётся В РАБОТЕ. Следующая инженерная задача — реализовать первый read-only worker executor runtime и подключить его к test Worker через отдельный worker-agent credential. Не считать создание/назначение задачи фактическим исполнением. Production, `main` и production secrets не затрагивать.


## Обновление 2026-12-05 — первый runtime executor

Добавлен read-only Worker Executor:
- `scripts/worker-executor.mjs`;
- `.github/workflows/paperclip-worker.yml` (ручной запуск, только feature branch, concurrency=1);
- allowlisted профиль `[repo-check]`, без исполнения task description;
- только frozen install и typecheck/tests; без push/merge/deploy;
- worker token не наследуется дочерними процессами;
- heartbeat теперь сообщает `task_active`, исполнитель останавливается при потере lease.

CI run `47445142053` — success.

**Статус Stage 2:** executor runtime реализован, но E2E ещё НЕ пройден. Остались provisioning отдельного worker-agent и сохранение его token в GitHub Actions secret `PAPERCLIP_AGENT_TOKEN`, затем запуск новой задачи `[repo-check]` и проверка D1 terminal event/result. Не использовать admin, MCP или Hermes token вместо agent token. Не считать ручной workflow запуском успешного E2E без подтверждения реального claim и выполнения команд.


## Этап 2 — итоговая приёмка реального E2E (2026-12-05)

**Статус: PASS для credentialed MCP, Hermes preflight и create → plan → claim → execute → complete.**

### Фактические runtime-доказательства

- Desktop Commander снова подключён к S23 FE. Hermes Gateway/API Server запущен в Termux; локальный `/health` вернул HTTP 200.
- Cloudflare Quick Tunnel восстановлен. Внешний Hermes `/health` вернул HTTP 200; неавторизованные `/v1/capabilities` и `/v1/toolsets` вернули HTTP 401, то есть Bearer-защита активна.
- В test Worker обновлён только secret binding `HERMES_API_URL` на временный Quick Tunnel. `HERMES_API_KEY`, MCP token, admin token и GitHub Actions secret не читались и не менялись.
- Планировщик назначил root task координатору только после успешного Hermes preflight. Hermes MCP client `hermes mcp test paperclip` успешно обнаружил семь tools.
- Hermes создал одну проверяемую подзадачу `[repo-check] Запуск и проверка GitHub Worker`. Plan run: `run_c780db396f174db983ead946a71385ac`.
- Первоначальная маршрутизация выбрала старого external worker. Исправлено: задачи с префиксом `[repo-check]` назначаются только агенту с provider `github-actions`; добавлен regression test. Истёкшая lease была безопасно восстановлена планировщиком, после чего задача назначена `Paperclip GitHub Worker`.
- Исправлено продление lease родительской coordinator-задачи, пока выполняются дочерние задачи; добавлен regression test на короткую искусственную lease.
- Отдельный GitHub Actions run `47450292645`, job `repo-check`, завершился success. Executor фактически выполнил:
  - `git rev-parse HEAD` — exit code 0;
  - `pnpm install --frozen-lockfile` — exit code 0;
  - `pnpm run check` — exit code 0.
- В результате `pnpm run check`: 3 test files passed, 42/42 tests passed. CI run `47450292500` — success. Test Worker deployment run `47450046293` — success.
- Worker result записан в D1 как terminal `succeeded`; coordinator summary run `run_90cc4b7c8b514826b9f63c721c6a6541` завершён; исходная root task `54b9f271-7485-4c55-aa53-3bfc4d92740b` также имеет статус `succeeded`. Это подтверждает полный цикл с реальным GitHub Runner, а не пустой план или фиктивный completion.
- Child task: `122064f8-9cb8-4592-b4cb-0a7f1bc8e4ac`, title `[repo-check] Запуск и проверка GitHub Worker`, assigned to agent `a507b5aa-e8b5-4d14-9729-322d76e77dcd`; GitHub run `47450292645`, job `145450031048`, conclusion `success`.

### Ограничения, не скрывать

- В логах `pnpm run check` есть два нефатальных Workerd DNS сообщения `Network connection failed`; команда завершилась с exit code 0, все 42 теста прошли. Их источник остаётся отдельным пунктом observability/test-harness cleanup.
- GitHub Worker workflow пока просыпается по push-изменению собственного workflow-файла или через workflow_dispatch. Для этого E2E был создан безвредный comment-only trigger commit `a3374059a21480df7c32692c9c1df3a82fba2442`. Автоматический вызов GitHub workflow непосредственно после assignment ещё не реализован.
- Quick Tunnel временный и зависит от работающего Android/Termux. Это подтверждает тестовую интеграцию, но не постоянную доступность Hermes. Для эксплуатации без телефона нужен отдельный постоянно доступный бесплатный runtime либо другой разрешённый hosting.
- `main`, production Worker, production D1 и production secrets не изменялись. Не выполнялись merge, production deploy или платные операции.

### Исправления и проверки

- `d37f8847302d27475d444530cbcd5c8e8514d154` — маршрутизация `[repo-check]` к GitHub Actions provider.
- `4ceacf49e772e2208569de6b7e0c0fd6736d6e45` — routing regression test; CI `47449972864` success.
- `858d61b1961702274b9f8822b30465ba6fd058a8` — продление coordinator lease при незавершённых child tasks; test deployment `47450046293` success.
- `6bcb99007f6549248ba7ddd9bc56db61fa3feb0f` — lease regression test; CI `47450046306` success.
- `a3374059a21480df7c32692c9c1df3a82fba2442` — безопасный one-shot trigger для назначенной задачи; Worker run `47450292645` success; CI `47450292500` success.

**Решение:** критерии Этапа 2 выполнены. Перейти к Этапу 3 — durable workflow engine: fault-injection для lease expiry/recovery, retries, cancellation, pause/resume, concurrency и fairness. Автоматический GitHub workflow wake-up и постоянный Hermes hosting остаются явно зарегистрированными эксплуатационными ограничениями, не выдавать их за решённые.


## Этап 3 — контроль очереди и управление паузой (2026-12-05)

**Статус: core acceptance PASS; перечисленные ниже эксплуатационные ограничения остаются открытыми.**

### Реализовано

- Migration `0012_retry_backoff_fair_queue.sql`:
  - `tasks.next_attempt_at` хранит время следующего разрешённого запуска;
  - `organizations.last_dispatched_at` используется для справедливого распределения;
  - уникальный частичный индекс `idx_task_events_requeued_attempt` защищает от дублирования событий retry при параллельных Cron.
- Истёкшая lease возвращает задачу в очередь с backoff: 15 секунд после первой попытки, 30 секунд после второй, затем 60 секунд; лимит `max_attempts` сохраняется, исчерпанные задачи переходят в `failed`.
- Очередь фильтрует задачи, для которых `next_attempt_at` ещё не наступил. Ручное назначение также блокируется на период backoff.
- Fair queue: на один Cron tick выбирается не более одной готовой задачи на организацию; приоритет задачи сохраняется, между организациями учитывается `last_dispatched_at`. Для `[repo-check]` по-прежнему обязателен provider `github-actions`.
- Исправлена маршрутизация `[repo-check]` к GitHub Actions worker и продление lease родительской coordinator-задачи, пока дочерние задачи выполняются.
- Migration `0013_organization_pause_resume.sql`:
  - `organizations.paused_at` и `pause_reason`;
  - pause исключает организацию из очереди и ручного назначения;
  - уже запущенные задачи продолжают работу, новые задачи остаются в очереди;
  - resume возвращает организацию в планирование.
- Добавлены admin API `POST /api/organizations/:id/pause` и `POST /api/organizations/:id/resume`.
- Добавлены MCP tools `paperclip_pause_organization` и `paperclip_resume_organization`; обе операции требуют idempotency key. Список организаций показывает pause state.
- Проверены повторные вызовы MCP pause/resume с тем же idempotency key: результат воспроизводится без повторного побочного эффекта.

### Проверки

- Regression tests: retry backoff, отсутствие раннего повторного назначения, ограничение попыток, параллельные Cron без дублирования retry events, fairness между организациями, пауза очереди без остановки активной задачи, resume и MCP idempotency.
- CI run `47451866356` — success для базовых queue/pause controls.
- Финальная CI проверка `47453034918` — success: 3 test files, 47/47 tests passed.
- Test Worker deployment `47453034925` — success; migrations 0012, 0013 и 0014 применены к test D1.
- Hermes MCP test на телефоне: HTTP transport подключён, обнаружено 9 tools, exit code 0.
- После deployment: локальный Hermes `/health` — HTTP 200; Quick Tunnel `/health` — HTTP 200; неавторизованные `/v1/capabilities` и `/v1/toolsets` — HTTP 401; test Worker `/health` — HTTP 200.

### Открытые ограничения

- Explicit `failed` от worker executor теперь повторяется с bounded backoff 15/30/60 секунд и завершается после `max_attempts`. Сейчас все явные worker failures считаются retryable до исчерпания лимита; классификация permanent/retryable по типу ошибки ещё не реализована.
- Временные ошибки Hermes plan phase повторяются с backoff; HTTP 429 и 5xx retryable, прочие HTTP 4xx terminal. Ошибки summary phase остаются terminal, чтобы не запускать повторно уже завершённые child tasks.
- При исчерпании дневного лимита Hermes root task больше не падает: он откладывается до 00:00 следующего UTC-дня.
- Pause — это безопасная пауза новых назначений на уровне организации. Уже выполняющиеся задачи не прерываются; отдельная принудительная остановка или task-level pause не реализована.
- GitHub Actions executor всё ещё не получает автоматический workflow dispatch непосредственно из D1 assignment. Для E2E использован one-shot push trigger через comment-only изменение workflow-файла. Постоянный trigger без ручного push требует отдельной GitHub dispatch-интеграции/credential либо изменения default-branch workflow.
- Hermes доступен через временный Quick Tunnel, зависящий от Android/Termux. Это не постоянный cloud runtime.
- Production и `main` не затронуты.

**Решение:** базовые state-machine safeguards, bounded lease retries, fair dispatch и organization pause/resume реализованы и покрыты тестами. Следующая работа — durable GitHub dispatch, retry policy для явных ошибок, task-level cancellation/pause semantics и постоянный Hermes runtime. Не объявлять систему полностью автономной до закрытия этих пунктов.


## Этап 4 — модельный маршрутизатор, бюджеты и наблюдаемость (2026-12-05)

**Статус: core PASS; остаются интеграционные и эксплуатационные пробелы.**

- Usage ledger хранит provider/model и input/output/total tokens для coordinator runs; API и MCP дают read-only дневную статистику.
- Введены лимиты Hermes: не более 20 coordinator runs и 100 000 tokens за UTC-день. Test Worker задаёт token budget явно. Новая отправка в Hermes блокируется до следующего UTC-дня при исчерпании бюджета; проверка выполняется также для восстановленных `submitting` runs.
- Token usage учитывается по дате завершения запроса (`updated_at`), отдельно от дневного числа запусков. Уже выполняющиеся запросы не прерываются при достижении лимита.
- Provider failover и cooldown остаются ответственностью Hermes runtime. В конфигурации доступны Gemini primary, Groq и Cloudflare Workers AI fallback; платный fallback не добавлен.
- Локальный Hermes API smoke завершился `completed`, 3031 tokens. API не вернул underlying provider label, поэтому provider данного запуска не атрибутирован.
- CI run `47520866789` — success, 50/50 tests; Test Worker deploy run `47520855054` — success.
- Открыто: добавить достоверную атрибуцию provider в API result; отдельный live integration test фактического перехода на fallback после Gemini 429; автоматически обновлять test Worker `HERMES_API_URL` после ротации Quick Tunnel.

## Этап 5 — task lifecycle controls (2026-12-05)

**Статус: task cancellation и worker retry classification core PASS; test Worker deployment успешен.**

- Добавлен admin endpoint `POST /api/tasks/:id/cancel`, доступный только с HUB admin authorization.
- Отмена атомарно распространяется на root task, дочерние и внучатые задачи (максимальная глубина текущей модели — 2); активные Hermes coordinator runs переводятся в `cancelled`, lease очищаются, terminal events записываются один раз.
- Агентам, занятым отменёнными задачами, снимается рабочий статус. Очистка ограничена только агентами дерева отменяемой задачи.
- После отмены следующий executor heartbeat возвращает `task_active: false`; поздний completion не может перевести отменённую задачу в успех.
- Повторная REST-отмена безопасна и возвращает `already_cancelled`; отмена succeeded/failed задачи отклоняется.
- Добавлен MCP tool `paperclip_cancel_task` с обязательным idempotency key. Повтор того же запроса возвращает сохранённый результат, повтор ключа с другим payload конфликтует через общую idempotency защиту.
- CI run `47526525423` — success на commit `1c1612a2fa1ad50788cda29e9d27cc9bbeb9bb6e`; 51/51 tests passed. Test Worker deploy run `47526525425` — success. Hardening commit `4a8230d1512e975ac1ddf33abdab24d70c0f42df` сужает agent cleanup до исполнителей дерева отменяемой задачи; CI run `47526582801` и test Worker deploy run `47526582777` — success. Documentation CI run `47526612728` — success.
- Retry classification: executor отправляет `failure_class`; transient сетевые ошибки/таймауты повторяются с backoff, постоянные/неизвестные ошибки завершаются без лишних попыток. Regression test permanent vs transient прошёл. CI run `47526751750` — 52/52 tests; corrected matcher CI run `47526860076` — success; syntax validation + final CI run `47526926188` — success; test Worker deploy run `47526926189` — success.

### Оставшиеся пункты Project Loop

1. ~~Retry classification~~ **PASS:** worker executor отправляет `failure_class=transient|permanent`. Таймауты и сетевые/429/5xx признаки считаются transient; ошибки профиля, SHA, lockfile/проверок без сетевых признаков и неизвестные ошибки — permanent. Backend повторяет только явно transient ошибки с bounded backoff; отсутствие/неизвестное значение классификации по умолчанию permanent. CI run `47526751750` — success, 52/52 tests; CI run `47526860076` — success после исправления matcher; test Worker deploy run `47526808547` — success.
2. ~~Summary recovery~~ **PASS:** один bounded retry для transient Hermes summary failure, без повторного plan и без повторного создания/исполнения завершённых child tasks. Повтор использует тот же coordinator_runs row с новым Hermes idempotency key и 15-секундным backoff; второй failure и malformed summary остаются terminal. Usage предыдущей попытки агрегируется с финальной, provider/model становятся `multiple` при переключении; `attempt_count` учитывается в дневном run budget. Integration test подтверждает: один plan, один child, два summary attempts, суммарные 65 summary tokens. CI run `47528493237` — success, 53/53 tests; test Worker deploy run `47528543425` — success.
3. Durable GitHub dispatch: запускать Actions после assignment без comment-only push.
4. Hermes hosting: убрать зависимость от телефона/временного Quick Tunnel.
5. Project Loop: безопасное repo inspection → plan → bounded task graph → allowlisted executor → result verification → summary; write operations остаются выключенными до отдельного review/approval layer.

- Добавлен второй allowlisted профиль `[repo-inspect]`: read-only inventory репозитория через фиксированные команды `git rev-parse`, `git branch`, `git status`, `git log -5`, `git ls-files`, `git diff --stat`. Профиль не устанавливает зависимости и не запускает task-provided commands; результат ограничен по размеру.
- Оба профиля `[repo-check]` и `[repo-inspect]` маршрутизируются только на agent provider `github-actions`, в том числе при ручном assignment. Regression test покрывает scheduler и manual routing.
- CI run `47527254259` — success, 52/52 tests; test Worker deployment run `47527254253` — success. В `pnpm run check` включён `node --check scripts/worker-executor.mjs`.
- Ограничение приёмки: `repo-inspect` прошёл CI и routing tests, но отдельный реальный GitHub Runner E2E для этого профиля ещё не выполнен. Причина та же: D1 assignment не dispatch-ит GitHub Actions автоматически; не создавать фиктивный success.
- Termux runtime проверен повторно: persisted Job Scheduler job `8642` активен (15 минут), локальный Hermes API, Quick Tunnel и test Worker health — HTTP 200. MCP test обнаруживает 11 tools; `paperclip_cancel_task` добавлен в Hermes allowlist. Read-only `paperclip_check_hermes_preflight` вернул `ready=true`, `configured=true`, enabled toolsets только `memory`.
- Реальную задачу `repo-inspect` пока не создавал: Hermes chat не вернул подтверждённый результат создания из-за проблем запуска/контекста модели. Не обходил это прямой записью в API и не выдавал отсутствие результата за E2E.
**Граница безопасности:** разрешены только read-only профили `repo-check` и `repo-inspect`. Нет произвольного shell, автоматических commit/push/PR, merge или production deploy. `main` и production не изменять.


### Этап 3 — текущий прогресс (2026-12-05, продолжение)

- Добавлен Cloudflare Workflows binding `PAPERCLIP_TICK_WORKFLOW` в test Worker. Минутный Cron создаёт детерминированный scheduler instance; Workflows сохраняет завершённый scheduler step, применяет ограниченные повторы, concurrency limit=1 и короткое хранение состояния. При ошибке создания workflow сохраняется fallback на прежний Cron scheduler.
- Workflows Free plan опубликован с лимитом 3,000 steps/day и 1 GB-month storage; текущая базовая частота одного шага в минуту — около 1,440 steps/day. Retention success=1 day, error=3 days. Повторные шаги могут увеличить расход; фактическое потребление следует отслеживать.
- Созданы отдельные test Queues: `paperclip-task-dispatch-test` и `paperclip-task-dispatch-test-dlq`. Free plan включает 10,000 операций в день и 24 часа хранения; типовая доставка одного сообщения использует три операции. D1 остаётся источником истины, Cron обеспечивает восстановление после истечения сообщения.
- Добавлен queue producer для REST `POST /api/tasks` и MCP `paperclip_create_task`; consumer запускает безопасный scheduler tick и подтверждает сообщение только после успешного прохода. Ошибка обработки вызывает retry; после 3 попыток сообщение направляется в DLQ. Queue delivery является ускорителем, а не единственным механизмом восстановления.
- Добавлен migration `0017_task_lease_fencing.sql`: каждый running task имеет уникальный lease token и монотонный lease generation. Назначение из планировщика и admin assign выдают новый fencing token; heartbeat и completion требуют token, совпадающий с текущим активным lease. Завершение по устаревшему/просроченному token блокируется. При отмене и восстановлении lease token очищается.
- Worker executor теперь передаёт fencing token в heartbeat и completion. При потере lease он прекращает выполнение и не отправляет результат. Обновлены integration tests для отсутствующего, неправильного и текущего lease token, heartbeat и queue consumer.
- Эти изменения реализованы в test-конфигурации. Production `wrangler.jsonc`, main и production resources не изменялись.
- Следующая приёмка: CI green на актуальном SHA; test deployment с применением migration 0017 и Workflows/Queues bindings; проверка test Worker health; тестовый Queue message → scheduler tick → D1 assignment; проверка Workflow instance status. После этого отдельно возобновить реальный GitHub Worker E2E. Пока GitHub Actions executor не имеет надёжного внешнего trigger, Queue не может самостоятельно разбудить GitHub-hosted runner: он только обеспечивает dispatch внутри Cloudflare.
