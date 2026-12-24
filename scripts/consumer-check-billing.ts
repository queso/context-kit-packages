#!/usr/bin/env bun
// Installs the packed billing tarball into a Next.js app shaped like oktomerge (Next 16.4.6,
// TypeScript 7.0.x, drizzle-orm 0.45.3, one db/schema.ts), generates and applies the migration,
// typechecks and builds the app, records usage and calls it over HTTP. Run after `bun run build`.
//
//   DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres bun run consumer-check:billing
//
// Env:
//   DATABASE_URL           Postgres server to use. A database is created on it for the run and
//                          dropped afterwards; the one the URL names is not touched
//   CONSUMER_CHECK_OUT     keep the app, tarball and server log here instead of a temp dir
//   CONSUMER_CHECK_BUN     bun binary for the app's commands (default: bun from PATH)
//
// The app is e2e/billing-app. The README's adoption guide shows its files, and this check fails when
// the README no longer contains one of them, so change both together. No request reaches Stripe: the keys below are placeholders.

import { $, SQL } from "bun";
import { createHmac } from "crypto";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { createServer } from "net";
import { tmpdir } from "os";
import { join, resolve } from "path";

const root = resolve(import.meta.dir, "..");
const bun = process.env.CONSUMER_CHECK_BUN ?? "bun";
const out = process.env.CONSUMER_CHECK_OUT
  ? resolve(process.env.CONSUMER_CHECK_OUT)
  : mkdtempSync(join(tmpdir(), "consumer-check-billing-"));
const app = join(out, "app");
const tarballs = join(out, "tarballs");

const BILLING_TABLES = ["billing_customer", "billing_subscription", "billing_usage_report", "billing_webhook_event"];
const GUIDE_FILES = [
  "lib/billing.ts",
  "lib/usage.ts",
  "scripts/stripe-bootstrap.ts",
  "app/api/billing/webhook/route.ts",
  "app/api/cron/billing-usage/route.ts",
  "app/billing/actions.ts",
  "app/billing/[accountId]/page.tsx",
  "app/billing/[accountId]/change/page.tsx",
  "app/billing/[accountId]/success/page.tsx",
  "tests/billing.test.ts",
];
const CRON_SECRET = "consumer_check_cron";
const WEBHOOK_SECRET = "whsec_consumer_check";
const METER_ERROR_SECRET = "whsec_consumer_check_meter_errors";

const serverUrl = process.env.DATABASE_URL;
if (!serverUrl || !/^postgres(ql)?:/.test(serverUrl)) {
  console.error("DATABASE_URL must be a postgres:// or postgresql:// URL");
  process.exit(2);
}

function check(condition: unknown, message: string, detail?: unknown): asserts condition {
  if (!condition) throw new Error(detail === undefined ? message : `${message}\n  got: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
  console.log(`  ok   ${message}`);
}

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => done(port));
    });
  });
}

const port = await freePort();
const origin = `http://localhost:${port}`;
const database = `consumer_check_billing_${Date.now()}_${process.pid}`;
const appDatabaseUrl = new URL(serverUrl);
appDatabaseUrl.pathname = `/${database}`;
// Database drivers prefer these over the path, and would use the original database.
for (const name of ["dbname", "database"]) appDatabaseUrl.searchParams.delete(name);

// Stripe variables of the machine running this never reach the app, so it cannot call Stripe
// with a real key. The build gets none at all, because an app is usually built without them.
const inherited = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => name !== "NODE_ENV" && !name.startsWith("STRIPE_"))
) as Record<string, string>;
const env = { ...inherited, DATABASE_URL: appDatabaseUrl.href, NEXT_TELEMETRY_DISABLED: "1" };
const serverEnv = {
  ...env,
  STRIPE_SECRET_KEY: "rk_test_consumer_check_placeholder",
  STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
  STRIPE_METER_ERROR_WEBHOOK_SECRET: METER_ERROR_SECRET,
  CRON_SECRET,
  SITE_URL: origin,
};

function checkGuide() {
  console.log("\n== README guide");
  const readme = readFileSync(join(root, "packages", "billing", "README.md"), "utf8");
  for (const file of GUIDE_FILES) {
    const code = readFileSync(join(root, "e2e", "billing-app", file), "utf8");
    check(readme.includes(`\n${code}\`\`\``), `the README shows ${file} as it is in e2e/billing-app`);
  }
}

async function packAndInstall() {
  console.log("\n== Install into e2e/billing-app");
  rmSync(app, { recursive: true, force: true });
  rmSync(tarballs, { recursive: true, force: true });
  mkdirSync(tarballs, { recursive: true });
  cpSync(join(root, "e2e", "billing-app"), app, { recursive: true });
  await $`bun pm pack --destination ${tarballs} --quiet`.cwd(join(root, "packages", "billing")).quiet();
  const [file, ...more] = readdirSync(tarballs);
  check(file && more.length === 0, `billing packs (${file})`);
  await $`${bun} install`.cwd(app).env(env).quiet();
  await $`${bun} add ${join(tarballs, file)}`.cwd(app).env(env).quiet();
  check(true, `bun add ${file} with bun ${(await $`${bun} --version`.text()).trim()}`);

  const installed = (name: string): string =>
    JSON.parse(readFileSync(join(app, "node_modules", name, "package.json"), "utf8")).version;
  // The versions the first consumer runs. A lockfile-less install must not drift off them.
  for (const [name, wanted] of [
    ["next", /^16\.4\.6$/],
    ["typescript", /^7\.0\./],
    ["drizzle-orm", /^0\.45\.3$/],
  ] as const) {
    check(wanted.test(installed(name)), `${name} ${installed(name)}`);
  }
  // Two copies would make the package's tables a different type from the app's own.
  const copies = (await $`find node_modules -type d -path ${"*node_modules/drizzle-orm"}`.cwd(app).text()).split("\n").filter(Boolean);
  check(copies.length === 1, "one copy of drizzle-orm is installed", copies);
}

async function migrate(sql: SQL) {
  console.log("\n== Schema");
  await $`${bun} run db:generate`.cwd(app).env(env).quiet();
  const files = readdirSync(join(app, "db", "migrations")).filter((file) => file.endsWith(".sql"));
  check(files.length === 1, "drizzle-kit generate writes one migration", files);
  const created = [...readFileSync(join(app, "db", "migrations", files[0]!), "utf8").matchAll(/CREATE TABLE "([^"]+)"/g)]
    .map((match) => match[1]!)
    .sort();
  check(created.join() === ["accounts", ...BILLING_TABLES, "usage_records"].join(), `it creates the app's tables and ${BILLING_TABLES.join(", ")}`, created);
  await $`${bun} run db:migrate`.cwd(app).env(env).quiet();
  const tables = await sql`select table_name from information_schema.tables where table_schema = 'public' and table_name like 'billing_%' order by 1`;
  check(tables.map((row: { table_name: string }) => row.table_name).join() === BILLING_TABLES.join(), "drizzle-kit migrate applies it");
}

async function buildApp() {
  console.log("\n== Build and typecheck, without Stripe variables");
  for (const [label, script] of [
    ["next build succeeds", "build"],
    ["the app typechecks with TypeScript 7.0", "typecheck"],
  ] as const) {
    const run = await $`${bun} run ${script}`.cwd(app).env(env).nothrow().quiet();
    check(run.exitCode === 0, label, `${run.stdout}${run.stderr}`);
  }
  // "fake stripe:" starts the fake's own error messages, which survive minification.
  const inFake = await $`grep -rl ${"fake stripe:"} node_modules/@context-kit/billing/dist/testing/index.js`.cwd(app).nothrow().quiet();
  const inBuild = await $`grep -rl ${"fake stripe:"} .next/server .next/static`.cwd(app).nothrow().quiet();
  check(inFake.exitCode === 0 && inBuild.exitCode === 1, "the build contains none of @context-kit/billing/testing", `${inBuild.stdout}${inBuild.stderr}`);
}

/** The guide's own test: the app's webhook route and ledger against the package's fake Stripe. */
async function runAppTests() {
  console.log("\n== The app's tests, with @context-kit/billing/testing");
  const run = await $`${bun} test tests`.cwd(app).env(env).nothrow().quiet();
  check(run.exitCode === 0, "they pass", `${run.stdout}${run.stderr}`);
}

async function startServer(): Promise<Bun.Subprocess> {
  writeFileSync(join(out, "server.log"), "");
  const log = Bun.file(join(out, "server.log"));
  const server = Bun.spawn(["node", "node_modules/next/dist/bin/next", "start", "--port", String(port)], {
    cwd: app,
    env: serverEnv,
    stdout: log,
    stderr: log,
  });
  for (let attempt = 0; attempt < 120; attempt++) {
    if (server.exitCode !== null) break;
    const response = await fetch(`${origin}/billing/1`, { signal: AbortSignal.timeout(5_000) }).catch(() => null);
    if (response?.ok) return server;
    await Bun.sleep(500);
  }
  server.kill();
  throw new Error("next start did not answer /billing/1");
}

function postEvent(event: Record<string, unknown>, secret: string): Promise<Response> {
  const body = JSON.stringify(event);
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  return fetch(`${origin}/api/billing/webhook`, {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": `t=${timestamp},v1=${signature}` },
    body,
    signal: AbortSignal.timeout(15_000),
  });
}

/**
 * Subscriptions as the webhook would have stored them: account 1 on Pro, 2 without one, 3 on
 * Fleet since `joined`, and 4 on Pro with a failed payment.
 */
const joined = new Date();
async function seed(sql: SQL) {
  const start = new Date(Date.now() - 86_400_000);
  const end = new Date(Date.now() + 20 * 86_400_000);
  await sql`insert into accounts (id, login) values (1, 'octo'), (2, 'hexa'), (3, 'joined'), (4, 'late')`;
  const since = (plan: string, from: Date) => JSON.stringify([{ plan, from: from.toISOString() }]);
  const pro = since("pro", new Date("2026-01-01T00:00:00Z"));
  await sql`insert into billing_customer (subject_id, stripe_customer_id, livemode) values ('1', 'cus_consumer_check', false)`;
  await sql`
    insert into billing_subscription
      (stripe_subscription_id, subject_id, stripe_customer_id, status, plan_key, plan_history, current_period_start, current_period_end, past_due_since, livemode, synced_at)
    values
      ('sub_consumer_check', '1', 'cus_consumer_check', 'active', 'pro', ${pro}::jsonb, ${start}, ${end}, null, false, now()),
      ('sub_joined', '3', 'cus_joined', 'active', 'fleet', ${since("fleet", joined)}::jsonb, ${joined}, ${end}, null, false, now()),
      ('sub_late', '4', 'cus_late', 'past_due', 'pro', ${pro}::jsonb, ${start}, ${end}, now(), false, now())`;
}

async function checkUsage(sql: SQL) {
  console.log("\n== Usage");
  await $`${bun} scripts/record-usage.ts`.cwd(app).env(serverEnv).quiet();
  const rows = await sql`select source_id, value::int as value, status from billing_usage_report order by 1`;
  // Pro includes 250: the first run stays inside it, the second passes it by 20, and its repeat adds nothing.
  const got = rows.map((row: { source_id: string; value: number; status: string }) => `${row.source_id} ${row.value} ${row.status}`);
  check(got.slice(0, 2).join() === "run_1 0 skipped,run_2 20 pending", "240 and 30 credits on Pro enqueue 20 credits of overage, once", got);
  check(got[2] === "run_3 10 pending", "a run whose plan ended meanwhile is billed under the plan that let it in", got);
  check(got[3] === "run_4 0 skipped", "a run of last month counts against last month's allowance", got);
  check(got[4] === "run_5 10 pending", "overage starts at the allowance of the month the account joined in", got);
  // 260 credits on an allowance of 250 were billed as 10 of overage. Of the next 60, 50 fit in the 300 it has now.
  check(got[5] === "run_6 10 pending", "a larger allowance is used up before more overage is billed", got);
}

async function checkHttp(sql: SQL) {
  console.log("\n== HTTP");
  const page = async (path: string) => (await (await fetch(`${origin}/billing/${path}`, { signal: AbortSignal.timeout(15_000) })).text()).replace(/<!-- -->/g, "");
  const active = await page("1?notice=allowance_used");
  check(active.includes("Plan: pro, 250 credits a month"), "the billing page shows the stored plan", active.slice(0, 2000));
  check(active.includes("Change to team") && !active.includes("Choose team"), "it offers an active subscriber a plan change", active.slice(0, 2000));
  check(active.includes("You have used more this month"), "it shows the notice of a refused downgrade", active.slice(0, 2000));
  const none = await page("2");
  check(none.includes("Choose team") && !none.includes("Change to team"), "it offers Checkout without a subscription", none.slice(0, 2000));
  // Fleet's 2000 credits, for the share of the month from `joined` on.
  const [start, end] = [0, 1].map((n) => Date.UTC(joined.getUTCFullYear(), joined.getUTCMonth() + n, 1)) as [number, number];
  const allowance = Math.floor((2000 * (end - joined.getTime())) / (end - start));
  const partial = await page("3");
  check(partial.includes("Plan: fleet, 2000 credits a month") && partial.includes(`This month: ${allowance} credits`), "it shows the smaller allowance of the month a plan starts in", partial.slice(0, 2000));
  const late = await page("4");
  check(late.includes("needs attention") && !late.includes("Change to team") && !late.includes("Choose team"), "it offers no plan while a payment is overdue", late.slice(0, 2000));
  // Nothing is enqueued yet, so the reporter has nothing to send to Stripe.
  const cron = (secret: string) =>
    fetch(`${origin}/api/cron/billing-usage`, { headers: { authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(15_000) });
  const sameLength = `x${CRON_SECRET.slice(1)}`;
  const refused = [(await cron("wrong")).status, (await cron(sameLength)).status, (await cron("")).status];
  check(refused.every((status) => status === 401), "the usage job refuses a wrong secret of any length (401)", refused);
  const report = await cron(CRON_SECRET);
  check(report.status === 200, "the usage job runs with the right one (200)", report.status);

  // An event type the package does not act on: it is verified and stored, and Stripe is not called.
  const event = { id: "evt_consumer_check", object: "event", type: "customer.created", livemode: false, data: { object: { id: "cus_1", object: "customer" } } };
  const forged = await postEvent(event, "whsec_someone_else");
  check(forged.status === 400, "the webhook refuses a wrong signature (400)", forged.status);
  const signed = await postEvent(event, WEBHOOK_SECRET);
  check(signed.status === 200, "the webhook accepts a signed event (200)", signed.status);
  const live = await postEvent({ ...event, id: "evt_live", livemode: true }, WEBHOOK_SECRET);
  check(live.status === 500, "a live event is refused while the key is a sandbox key (500)", live.status);
  const log = readFileSync(join(out, "server.log"), "utf8");
  check(log.includes("evt_live") && log.includes("not of the same mode"), "the refusal reaches the app's logger through onError", log.slice(-2000));
  // Another product in the same Stripe account. Stripe is not called for it either.
  const theirs = { id: "sub_1", object: "subscription", metadata: { context_kit_billing: "another-app" } };
  const foreign = await postEvent({ ...event, id: "evt_another_app", type: "customer.subscription.updated", data: { object: theirs } }, WEBHOOK_SECRET);
  check(foreign.status === 200 && (await foreign.json()).outcome === "ignored", "another app's subscription event is acknowledged and ignored (200)", foreign.status);
  // A thin event of a type the package ignores, so nothing is fetched from Stripe either.
  const thin = { id: "evt_consumer_check_thin", object: "v2.core.event", type: "v1.customer.created", livemode: false, created: new Date().toISOString() };
  const crossed = await postEvent(thin, WEBHOOK_SECRET);
  check(crossed.status === 400, "a thin event signed with the snapshot secret is refused (400)", crossed.status);
  const thinSigned = await postEvent(thin, METER_ERROR_SECRET);
  check(thinSigned.status === 200, "the same route accepts a signed thin event (200)", thinSigned.status);
  const rows = await sql`select stripe_event_id from billing_webhook_event order by 1`;
  const stored = rows.map((row: { stripe_event_id: string }) => row.stripe_event_id);
  check(stored.join() === ["evt_another_app", event.id, thin.id].join(), "only the signed events are stored", stored);
}

const admin = new SQL(serverUrl);
const sql = new SQL(appDatabaseUrl.href); // connects on its first query
let server: Bun.Subprocess | undefined;
let failure: unknown;
try {
  await admin.unsafe(`create database ${database}`);
  checkGuide();
  await packAndInstall();
  await migrate(sql);
  await seed(sql);
  await buildApp();
  server = await startServer();
  await checkHttp(sql);
  await checkUsage(sql);
  await runAppTests();
} catch (error) {
  failure = error;
} finally {
  server?.kill();
  await server?.exited;
  await sql.close();
  // If the server cannot be reached, `failure` already says so.
  await admin.unsafe(`drop database if exists ${database} with (force)`).catch((error) => (failure ??= error));
  await admin.close();
}

if (failure) {
  const { stdout, stderr } = failure as { stdout?: Buffer; stderr?: Buffer };
  console.error(`\nFAIL ${failure instanceof Error ? failure.message : String(failure)}`);
  if (stdout || stderr) console.error(`${stdout ?? ""}${stderr ?? ""}`);
  const log = await Bun.file(join(out, "server.log")).text().catch(() => "");
  if (log) console.error(`\nServer log:\n${log.split("\n").slice(-40).join("\n")}`);
  console.error(`\nconsumer-check:billing failed (output in ${out})`);
  process.exit(1);
}
console.log(`\nconsumer-check:billing: ok${process.env.CONSUMER_CHECK_OUT ? ` (output in ${out})` : ""}`);
if (!process.env.CONSUMER_CHECK_OUT) rmSync(out, { recursive: true, force: true });
process.exit(0);
