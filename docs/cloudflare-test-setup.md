# Изолированное тестовое окружение Cloudflare

Эта инструкция относится только к **wrangler.test.jsonc**. Не используйте для неё D1/KV из других проектов или production.

## 1. Уже созданные ресурсы

Для этого проекта созданы отдельные ресурсы:

- D1 database: **paperclip-control-plane-test**
- KV namespace: **paperclip-control-plane-test**

Их ID уже внесены в **wrangler.test.jsonc**. D1 привязана как **DB**, KV как **CACHE**. Имя KV binding должно быть именно **CACHE**, даже если в панели Cloudflare namespace отображается под другим именем.

Не переносите эти ID в **wrangler.jsonc** и не заменяйте ими ресурсы других проектов.

## 2. Как будет выполняться безопасное развёртывание

Для работы без локального компьютера используем Cloudflare Workers Builds с GitHub. Официальные инструкции:

- https://developers.cloudflare.com/workers/ci-cd/builds/
- https://developers.cloudflare.com/workers/ci-cd/builds/configuration/

Параметры проекта:

| Настройка | Значение |
|---|---|
| Worker name | paperclip-cloudflare-control-plane-test |
| Repository | mikhaildezprofi-glitch/paperclip-cloudflare-control-plane |
| Production branch | feature/cloudflare-control-plane-foundation |
| Root directory | корень репозитория (/) |
| Build command | оставить пустым |
| Deploy command | pnpm run deploy |
| Preview builds | отключить |

**Критически важно:** production branch в Workers Builds здесь означает только ветку, которую Cloudflare Builds автоматически разворачивает для этого отдельного тестового Worker. Это не GitHub main и не production-среда других проектов. Не подключайте к этому Worker ветку main.

Не подключайте Workers Builds и не нажимайте Save and Deploy до отдельного подтверждения. После подключения каждый push в указанную ветку может автоматически запускать deploy.

Workers Builds автоматически создаёт свой токен развёртывания Cloudflare; отдельный Cloudflare API token в GitHub Secrets добавлять не нужно.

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

## 5. Проверка после развёртывания

Cloudflare покажет workers.dev URL тестового Worker. Проверки:

- GET /health должен вернуть status: ok и environment: test.
- GET /api/organizations без Bearer token должен вернуть отказ авторизации.
- После установки HUB_ADMIN_TOKEN панель должна подключаться к API с этим токеном.
- В D1 должны быть применены все миграции с 0001 по 0009.

Не регистрируй реальные рабочие агенты и не передавай реальные задачи в тестовое окружение.

## Границы безопасности

- Документация сама по себе не создаёт Worker и не запускает deploy.
- Никаких production ID, секретов или API-ключей других проектов здесь нет.
- Hermes пока не подключается. Не добавляй HERMES_API_URL или HERMES_API_KEY до отдельной проверки.
- Не включай платные планы, Workers Paid или платные API.
- main и остальные репозитории не затрагиваются.
