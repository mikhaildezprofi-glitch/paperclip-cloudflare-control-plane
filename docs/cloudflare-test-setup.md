# Изолированное тестовое окружение Cloudflare

Эта инструкция относится только к **wrangler.test.jsonc**. Не используйте для неё D1/KV из других проектов или production.

## 1. Уже созданные ресурсы

Для этого проекта созданы отдельные ресурсы:

- D1 database: **paperclip-control-plane-test**
- KV namespace: **paperclip-control-plane-test**

Их ID уже внесены в **wrangler.test.jsonc**. D1 привязана как **DB**, KV как **CACHE**. Имя KV binding должно быть именно **CACHE**, даже если в панели Cloudflare namespace отображается под другим именем.

Не переносите эти ID в **wrangler.jsonc** и не заменяйте ими ресурсы других проектов.

## 2. Фактическая схема безопасного развёртывания

В текущей реализации используется GitHub Actions workflow `.github/workflows/deploy-test.yml`, а не подтверждённая настройка Cloudflare Workers Builds.

| Настройка | Наблюдаемое значение |
|---|---|
| Worker name | paperclip-cloudflare-control-plane-test |
| Repository | mikhaildezprofi-glitch/paperclip-cloudflare-control-plane |
| Автоматический push trigger | feature/mobile-control-center |
| Ручной запуск | workflow_dispatch |
| Config | wrangler.test.jsonc |
| Environment | paperclip-test |

Успешный GitHub Actions run #3 (`47396028219`) подтвердил прохождение проверок, применение тестовых удалённых D1 migrations и deploy Worker. Не подключайте `main` и не меняйте branch trigger без отдельной проверки. Ветка `feature/autonomous-project-hub` пока не является автоматической целью этого workflow.

## 3. Что делает команда deploy

Скрипт **pnpm run deploy** выполняет строго такую последовательность:

1. Проверяет конфигурацию через **scripts/predeploy-check.mjs**.
2. Применяет SQL migrations только к D1 binding **DB** из **wrangler.test.jsonc**.
3. Разворачивает только Worker из **wrangler.test.jsonc**.

Guard запрещает неподходящее имя Worker, не-test окружение, custom routes/domains, placeholder ID, совпадение D1/KV ID с базовой конфигурацией, неправильные bindings и ошибки в нумерации миграций.

Миграции применяются до публикации Worker, поэтому Cron не запустится на пустой схеме.

## 4. Административный секрет HUB_ADMIN_TOKEN

Секрет не хранится в GitHub, репозитории, vars или переписке.

После первого deploy:

1. Открой Cloudflare Dashboard → Workers & Pages.
2. Выбери **paperclip-cloudflare-control-plane-test**.
3. Открой **Settings → Variables and Secrets**.
4. Добавь переменную типа **Secret** с именем **HUB_ADMIN_TOKEN**.
5. Вставь длинный случайный токен, созданный в менеджере паролей, и сохрани.

Официальная документация: https://developers.cloudflare.com/workers/configuration/secrets/

До добавления секрета все административные **/api/** маршруты закрыты. Не отправляй токен в чат и не сохраняй его в GitHub.

## 5. Наблюдаемые smoke checks

Тестовый Worker URL: `https://paperclip-cloudflare-control-plane-test.holy-sound-de98.workers.dev`.

Проверено:
- GET `/health` → `status=ok`, `environment=test`.
- GET `/api/organizations` без Bearer token → HTTP 401, административный API закрыт.
- GET `/mcp` → HTTP 405, ожидаемо: MCP принимает только POST.
- GitHub Actions deploy-test run #4 завершился успешно после применения удалённых тестовых D1 migrations.

Не проверено:
- Наличие runtime secrets `HUB_ADMIN_TOKEN` и `PAPERCLIP_ASSISTANT_TOKEN`.
- Авторизованная работа панели и MCP handshake.
- Реальный Hermes endpoint/preflight.

Не регистрируй реальные рабочие агенты и не передавай реальные задачи в тестовое окружение до проверки авторизации и изоляции.

## Границы безопасности

- Документация сама по себе не создаёт Worker и не запускает deploy.
- Никаких production ID, секретов или API-ключей других проектов здесь нет.
- Hermes пока не подключается. Не добавляй HERMES_API_URL или HERMES_API_KEY до отдельной проверки.
- Не включай платные планы, Workers Paid или платные API.
- main и остальные репозитории не затрагиваются.
