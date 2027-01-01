// Exercise only packed entry points, including generation of a fresh Postgres
// migration and concurrent workers. All Shopify HTTP responses are fixtures.
import { $ } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (!process.env.SHOPIFY_TEST_DATABASE_URL)
  throw Error(
    "Set SHOPIFY_TEST_DATABASE_URL to a disposable Postgres database",
  );
const pkg = join(import.meta.dir, "../packages/shopify");
const manifest = await Bun.file(join(pkg, "package.json")).json();
const dir = mkdtempSync(join(tmpdir(), "shopify-consumer-"));
try {
  await $`bun pm pack --destination ${dir} --quiet`.cwd(pkg);
  await Bun.write(
    join(dir, "package.json"),
    JSON.stringify({
      private: true,
      name: "shopify-consumer",
      dependencies: {
        "@context-kit/shopify": `file:./context-kit-shopify-${manifest.version}.tgz`,
        next: "16.4.6",
        react: "19.3.0",
        "react-dom": "19.3.0",
        "@types/react": "^19.3.0",
        "@types/node": "^26.0.0",
        "@types/bun": "^1.3.9",
        "@electric-sql/pglite": "^0.5.12",
        "drizzle-kit": "^0.31.10",
        "drizzle-orm": "^0.45.2",
        postgres: "^3.4.9",
        typescript: "^5.7.0",
      },
    }),
  );
  await $`bun install`.cwd(dir);
  await Bun.write(
    join(dir, "schema.ts"),
    'export * from "@context-kit/shopify/schema/postgres";',
  );
  await $`bun run drizzle-kit generate --dialect postgresql --schema ./schema.ts`.cwd(
    dir,
  );
  const tests = await Bun.file(join(pkg, "src/shopify.test.ts")).text();
  await Bun.write(
    join(dir, "shopify.test.ts"),
    tests
      .replaceAll('"./index"', '"@context-kit/shopify"')
      .replaceAll('"./schema/postgres"', '"@context-kit/shopify/schema/postgres"'),
  );
  await $`SHOPIFY_TEST_MIGRATIONS=./drizzle bun test --timeout 30000`.cwd(dir);
  await Bun.write(
    join(dir, "app/api/webhooks/shopify/route.ts"),
    `
    import { createShopify } from "@context-kit/shopify";
    import { drizzle } from "drizzle-orm/postgres-js";
    import * as schema from "@context-kit/shopify/schema/postgres";
    export const runtime = "nodejs";
    export async function POST(request: Request) {
      const app = createShopify({
        db: drizzle(process.env.SHOPIFY_TEST_DATABASE_URL!, {schema}),
        key: Buffer.alloc(32), secret:"fixture", clientId:"fixture", hostName:"app.example", apiVersion:"2026-10",
      });
      return app.webhook(request);
    }
  `,
  );
  await $`NEXT_TELEMETRY_DISABLED=1 node node_modules/next/dist/bin/next build`.cwd(
    dir,
  );
  // This fixture serves only a route handler. Verify Next emitted it without a page or layout.
  const routes = await Bun.file(
    join(dir, ".next/server/app-paths-manifest.json"),
  ).json();
  if (!routes["/api/webhooks/shopify/route"])
    throw Error("Next.js did not build the Shopify webhook route");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
