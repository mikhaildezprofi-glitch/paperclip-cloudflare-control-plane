declare namespace Cloudflare {
  interface Env {
    DB: D1Database;
    CACHE: KVNamespace;
    ASSETS: Fetcher;
    HUB_ADMIN_TOKEN: string;
    APP_ENV: string;
    HERMES_API_URL?: string;
    HERMES_API_KEY?: string;
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
  }
}
