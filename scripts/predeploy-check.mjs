import { readFileSync, existsSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const configPath = resolve(root, process.argv[2] ?? "wrangler.test.jsonc");

function fail(message) {
  console.error(`Pre-deploy check failed: ${message}`);
  process.exit(1);
}

function readConfig(path) {
  if (!existsSync(path)) fail(`configuration not found: ${path}`);
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    fail(`configuration must be valid JSON-compatible JSONC: ${path}`);
  }
}

const config = readConfig(configPath);
const baseConfig = readConfig(resolve(root, "wrangler.jsonc"));

if (!config.name?.endsWith("-test")) fail("only a Worker whose name ends with '-test' may be deployed by this script");
if (config.workers_dev !== true) fail("test Worker must use workers.dev; custom routes/domains are not allowed");
if (config.routes !== undefined || config.custom_domains !== undefined) fail("test Worker must not declare custom routes or domains");
if (config.vars?.APP_ENV !== "test") fail("APP_ENV must be exactly 'test'");
if (!config.main || !existsSync(resolve(root, config.main))) fail("Worker entrypoint does not exist");
if (!config.assets?.directory || !existsSync(resolve(root, config.assets.directory, "index.html"))) {
  fail("static assets directory must contain index.html");
}
if (!Array.isArray(config.assets.run_worker_first) || !config.assets.run_worker_first.includes("/*")) {
  fail("assets.run_worker_first must include '/*' so Worker security headers are applied to static responses");
}

const databases = config.d1_databases ?? [];
if (databases.length !== 1 || databases[0].binding !== "DB") fail("test config must define exactly one D1 binding named DB");
const databaseId = databases[0].database_id;
if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(databaseId ?? "")) {
  fail("test D1 database_id is missing or still a placeholder");
}
if (databaseId === baseConfig.d1_databases?.[0]?.database_id) fail("test D1 must not reuse the base environment database");

const namespaces = config.kv_namespaces ?? [];
if (namespaces.length !== 1 || namespaces[0].binding !== "CACHE") fail("test config must define exactly one KV binding named CACHE");
const namespaceId = namespaces[0].id;
if (!/^[a-z0-9_-]{20,}$/i.test(namespaceId ?? "") || namespaceId.startsWith("REPLACE_WITH_")) {
  fail("test KV namespace id is missing or still a placeholder");
}
if (namespaceId === baseConfig.kv_namespaces?.[0]?.id) fail("test KV must not reuse the base environment namespace");

const migrationDir = resolve(root, databases[0].migrations_dir ?? "migrations");
if (!existsSync(migrationDir)) fail("D1 migrations directory does not exist");
const migrations = readdirSync(migrationDir)
  .filter((name) => /^\d{4}_.+\.sql$/.test(name))
  .sort();
if (migrations.length === 0) fail("no numbered SQL migrations were found");
for (let index = 0; index < migrations.length; index += 1) {
  const expectedPrefix = String(index + 1).padStart(4, "0") + "_";
  if (!migrations[index].startsWith(expectedPrefix)) {
    fail("SQL migration sequence has a gap or duplicate number");
  }
}

console.log("Pre-deploy checks passed for the isolated TEST Worker.");
console.log("Before deploying, configure HUB_ADMIN_TOKEN with: wrangler secret put HUB_ADMIN_TOKEN --config wrangler.test.jsonc");
