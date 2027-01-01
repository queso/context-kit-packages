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
const dir = mkdtempSync(join(tmpdir(), "shopify-consumer-"));
const pkg = join(import.meta.dir, "../packages/shopify");
const manifest = await Bun.file(join(pkg, "package.json")).json();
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
        ...manifest.devDependencies,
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
      .replace('"./index"', '"@context-kit/shopify"')
      .replace('"./schema/postgres"', '"@context-kit/shopify/schema/postgres"'),
  );
  await $`bun test --timeout 30000`.cwd(dir);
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
      const unused = async () => { throw new Error("fixture"); };
      return app.webhook(request,{uninstall:unused, dataRequest:unused, redactShop:unused, redactCustomer:unused});
    }
  `,
  );
  await $`NEXT_TELEMETRY_DISABLED=1 node node_modules/next/dist/bin/next build`.cwd(
    dir,
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}
