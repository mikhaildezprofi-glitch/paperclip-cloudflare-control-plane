import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.resolve("migrations"));

  return {
    plugins: [
      cloudflareTest({
        main: "./src/index.ts",
        remoteBindings: false,
        miniflare: {
          compatibilityDate: "2026-12-01",
          bindings: {
            HUB_ADMIN_TOKEN: "integration-admin-token",
            APP_ENV: "test",
            TASK_DISPATCH_QUEUE_ENABLED: "false",
            HERMES_DAILY_RUN_LIMIT: "1000",
            HERMES_API_URL: "https://hermes.test",
            HERMES_API_KEY: "integration-hermes-token",
            TEST_MIGRATIONS: migrations
          },
          d1Databases: { DB: "paperclip-integration-test" },
          kvNamespaces: { CACHE: "paperclip-integration-cache" },
          serviceBindings: {
            ASSETS: () => new Response("test asset")
          }
        }
      })
    ],
    test: {
      include: ["test/**/*.test.ts"],
      setupFiles: ["./test/apply-migrations.ts"]
    }
  };
});
