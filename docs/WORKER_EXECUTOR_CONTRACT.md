# Paperclip Worker Executor — контракт и безопасный запуск

**Статус:** проектирование; production executor ещё не развёрнут.  
**Рабочая ветка:** `feature/autonomous-project-hub`  
**Контрольная среда:** только test Worker и test D1.

## 1. Назначение

Worker Executor — отдельный процесс исполнения, который забирает назначенную Paperclip задачу, выполняет только разрешённый тип работы и отправляет проверяемый результат. Cloudflare Worker остаётся control plane: хранит очередь, назначает агента, выдаёт lease и принимает завершение. Executor не получает административный токен и не обращается напрямую к D1.

## 2. Существующий контракт API

Все запросы выполняются по HTTPS с отдельным токеном worker-агента:

- `GET /agent/task` — получить единственную активную задачу, назначенную этому агенту; продлить lease.
- `POST /agent/heartbeat` — heartbeat и продление lease.
- `POST /agent/tasks/{task_id}/complete` — завершить задачу со статусом `succeeded` или `failed` и кратким результатом.

Токен агента создаётся control plane, в D1 хранится только его SHA-256 hash. Токен нельзя помещать в задачу, URL, репозиторий, артефакт или лог. Один агент не должен иметь более одной активной задачи.

Lease сейчас составляет пять минут. Длительная операция обязана отправлять heartbeat до истечения lease. После потери lease результат не принимается как успешное завершение.

## 3. Принципиальные ограничения executor

1. Не выполнять произвольные shell-команды, URL, скрипты или инструкции из task description.
2. Каждый тип исполнения задаётся фиксированным allowlisted профилем (например, `repo-check`), а не свободным текстом.
3. Для профиля заранее фиксируются разрешённый репозиторий, branch policy, команды, таймауты, максимальный размер вывода и список допустимых артефактов.
4. Секреты не передаются Hermes coordinator и не включаются в prompt, stdout/stderr или task result.
5. Исполнение кода — в одноразовом изолированном workspace. Не использовать общий изменяемый workspace параллельными задачами.
6. Любой неизвестный профиль, отсутствующий параметр или превышение лимита приводит к отказу с диагностикой, а не к догадкам.
7. Worker может завершить только задачу, которая назначена именно ему, находится в состоянии `running` и имеет действующую lease.

## 4. Рекомендуемый первый адаптер

Начинать с read-only профиля `repo-check`:

- разрешённый repository задаётся конфигурацией executor, не task description;
- checkout только указанной feature-ветки или commit;
- выполняются только фиксированные команды проверки (install frozen, typecheck, tests);
- никаких push, merge, deploy, миграций или изменения secrets;
- результат содержит repository, commit SHA, команды, exit codes, краткий вывод и ссылки на CI/artifacts;
- профиль не должен выдавать `succeeded`, если команда не запускалась или отсутствует проверяемый commit SHA.

Следующий отдельный адаптер — `repo-change`: создание task branch, контролируемые изменения файлов, локальные проверки и draft PR. Он требует отдельной policy review и не входит в первый smoke executor.

## 5. Приёмочный E2E сценарий

Тест считается настоящим только если подтверждены все события:

1. Создана новая тестовая задача с уникальным correlation ID.
2. Scheduler назначил её конкретному worker-agent.
3. Executor получил задачу через авторизованный `GET /agent/task`.
4. Executor выполнил allowlisted профиль и сохранил фактический результат.
5. Executor отправил `POST /agent/tasks/{id}/complete` с тем же task ID.
6. D1 показывает terminal status и event `succeeded` или `failed`.
7. Result содержит commit SHA, фактически запущенные команды и exit codes.
8. Повторный poll не возвращает завершённую задачу; повторная отправка completion не создаёт второй terminal event.
9. В логах и артефактах отсутствуют credentials.

Одного ответа координатора, пустого плана, созданной подзадачи или текстового заявления «выполнено» недостаточно. Историческая задача `9d17ed31-dd46-4568-b039-5484fb398006` не засчитывается: её summary подтвердил успех при нуле подзадач и без наблюдаемого исполнения.

## 6. Развёртывание

Первый executor запускается как отдельный GitHub Actions job на test-only workflow или как отдельный процесс в контролируемом runtime. Его worker token хранится только в защищённом secret store соответствующей среды. Нельзя использовать `HUB_ADMIN_TOKEN`, `PAPERCLIP_ASSISTANT_TOKEN` или Hermes API key в качестве worker token.

До первого запуска необходимо:

- создать отдельного агента с ролью `worker` в test organization;
- сохранить выданный token непосредственно в secret store, не коммитить и не печатать его;
- зафиксировать allowlist repository/branch/profile;
- включить короткие таймауты, concurrency=1 и аварийную остановку;
- провести один read-only `repo-check` E2E тест.

Никаких production ресурсов, production secrets или ветки `main` этот runbook не разрешает менять.

## 7. Текущие блокеры

- В репозитории пока нет исполняемого runtime для worker-agent.
- GitHub Actions secret для отдельного worker token ещё не provisioned.
- Не выбран постоянный хостинг executor; Android/Quick Tunnel не подходит как production runtime.
- Реальный E2E claim → execute → complete остаётся открытым.

Пока эти пункты не закрыты, Stage 2/Executor acceptance не пройдена и нельзя заявлять о полностью автономном выполнении проектов.


## 8. Реализация первого executor (2026-12-05)

Добавлены:
- `scripts/worker-executor.mjs` — одноразовый Node.js executor для одного уже назначенного задания;
- `.github/workflows/paperclip-worker.yml` — только `workflow_dispatch`, concurrency=1, job допускается только на `feature/autonomous-project-hub`;
- фиксированный профиль определяется только префиксом заголовка `[repo-check]`. Task description игнорируется;
- repository и ref проверяются по жёсткому allowlist из workflow;
- запускаются только `git rev-parse HEAD`, `pnpm install --frozen-lockfile`, `pnpm run check`;
- нет push, merge, deploy, миграций, записи в репозиторий или доступа к secrets;
- worker token исключён из environment дочерних процессов;
- heartbeat проверяет `task_active`, а не только доступность API;
- таймауты команд и ограничение размера логов включены.

CI после добавления runtime и heartbeat fix: run `47445142053`, conclusion `success`.

## 9. Оставшиеся условия реального E2E

Workflow намеренно не запускается автоматически и не сможет пройти авторизацию, пока не будут provisioned:
1. отдельный worker-agent в test organization (роль `worker`);
2. его одноразово возвращаемый API token, сохранённый напрямую в GitHub Actions secret `PAPERCLIP_AGENT_TOKEN`;
3. ручная задача с заголовком `[repo-check] ...`, назначенная этому агенту scheduler-ом.

Ни один существующий Hermes, admin или MCP token не подменяет worker token. Секрет нельзя передавать в чат, commit, workflow input или лог. После provisioning запускается workflow вручную на ветке `feature/autonomous-project-hub`. До подтверждения claim → команды → completion → D1 terminal event Stage 2 остаётся незакрытым.
