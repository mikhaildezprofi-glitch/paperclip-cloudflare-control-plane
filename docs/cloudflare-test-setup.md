# Изолированное тестовое окружение Cloudflare

Эта инструкция относится только к `wrangler.test.jsonc`. Не используйте для неё D1/KV из других проектов или production.

## 1. Создать тестовую D1

В Cloudflare Dashboard откройте **Workers & Pages → D1 SQL Database → Create database**.

- Имя: `paperclip-control-plane-test`.
- Выберите доступный бесплатный вариант/регион.
- После создания скопируйте Database ID.

Официальная инструкция: https://developers.cloudflare.com/d1/get-started/

## 2. Создать тестовый KV namespace

Откройте **Workers & Pages → KV → Create namespace**.

- Имя: `paperclip-control-plane-test`.
- Скопируйте Namespace ID.

Официальная инструкция: https://developers.cloudflare.com/kv/get-started/

## 3. Заполнить только тестовую конфигурацию

В файле `wrangler.test.jsonc` замените:

- `REPLACE_WITH_TEST_D1_DATABASE_ID` на ID созданной тестовой D1.
- `REPLACE_WITH_TEST_KV_NAMESPACE_ID` на ID созданного тестового KV.

Не переносите эти ID в `wrangler.jsonc` и не используйте идентификаторы из других проектов. Pre-deploy guard отклонит placeholders и совпадения с базовыми ID.

## 4. Подготовить административный секрет

Сгенерируйте длинный случайный токен и храните его только как Cloudflare Secret с именем `HUB_ADMIN_TOKEN`. Не добавляйте его в GitHub, JSON-файлы, `vars` или сообщения.

После первого развёртывания тестового Worker секрет можно добавить через **Workers & Pages → paperclip-cloudflare-control-plane-test → Settings → Variables and Secrets → Add → Secret**.

Документация: https://developers.cloudflare.com/workers/configuration/secrets/

## 5. Применить миграции и развернуть

Команды для среды с установленными Node.js 22+ и pnpm:

```sh
pnpm install
pnpm exec wrangler d1 migrations list paperclip-control-plane-test --remote --config wrangler.test.jsonc
pnpm exec wrangler d1 migrations apply paperclip-control-plane-test --remote --config wrangler.test.jsonc
pnpm deploy
```

Команда `pnpm deploy` разворачивает только `wrangler.test.jsonc` и предварительно запускает защитную проверку. Она откажется работать, если ID не заполнены, Worker не имеет суффикс `-test`, `APP_ENV` не равен `test`, нет панели или нарушена нумерация миграций.

## 6. Проверить тестовый Worker

После deploy:

- `GET /health` должен вернуть `status: ok` и `environment: test`.
- Без Bearer token запросы к `/api/*` должны быть отклонены.
- После установки `HUB_ADMIN_TOKEN` панель должна подключаться к API.
- Не регистрируйте реальные рабочие агенты и не передавайте реальные задачи в тестовое окружение.

## Границы безопасности

- Эта инструкция не создаёт ресурсы автоматически и не запускает deploy.
- Тестовый Worker имеет отдельное имя и отдельные D1/KV.
- Hermes не подключается на этом этапе. Не добавляйте `HERMES_API_URL` или `HERMES_API_KEY` до отдельной проверки.
- Не включайте платные планы, Workers Paid или платные API.
- `main` и остальные репозитории не затрагиваются.
