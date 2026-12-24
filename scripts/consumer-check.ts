#!/usr/bin/env bun
// Installs the packed auth and auth-ui tarballs into a fresh clone of context-kit on
// Postgres, wires them up the way the READMEs say, and signs in with a real browser.
// Run after `bun run build`.
//
//   DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres bun run consumer-check
//
// Env:
//   DATABASE_URL           Postgres server to use. A database is created on it for the run
//                          and dropped afterwards; the one the URL names is not touched
//   CONTEXT_KIT_REPO       repository to clone (default: https://github.com/queso/context-kit.git)
//   CONTEXT_KIT_REF        branch or tag to clone (default: main)
//   CONSUMER_CHECK_OUT     keep the app, tarballs, server log and screenshots here instead of a temp dir
//   CONSUMER_CHECK_BUN     bun binary for the app's commands (default: bun from PATH)
//   CHROME_PATH            browser to use (default: the installed Google Chrome)
//
// The app is served by Node with `next start`, because that is how context-kit runs.

import { $, SQL } from "bun";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { createServer } from "net";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { chromium, type Page } from "playwright-core";

const root = resolve(import.meta.dir, "..");
const repo = process.env.CONTEXT_KIT_REPO ?? "https://github.com/queso/context-kit.git";
const ref = process.env.CONTEXT_KIT_REF ?? "main";
const bun = process.env.CONSUMER_CHECK_BUN ?? "bun";
const out = process.env.CONSUMER_CHECK_OUT
  ? resolve(process.env.CONSUMER_CHECK_OUT)
  : mkdtempSync(join(tmpdir(), "consumer-check-"));
const app = join(out, "app");
const tarballs = join(out, "tarballs");

const EMAIL = "operator@example.com";
const PASSWORD = "correct horse battery staple";

const serverUrl = process.env.DATABASE_URL;
if (!serverUrl || !/^postgres(ql)?:/.test(serverUrl)) {
  console.error("DATABASE_URL must be a postgres:// or postgresql:// URL");
  process.exit(2);
}

function check(condition: unknown, message: string, detail?: unknown): asserts condition {
  if (!condition) throw new Error(detail === undefined ? message : `${message}\n  got: ${JSON.stringify(detail)}`);
  console.log(`  ok   ${message}`);
}

/** Replaces text that must occur exactly once, so a change in context-kit fails here by name. */
function edit(file: string, ...replacements: Array<[find: string, replace: string]>) {
  const path = join(app, file);
  let text = readFileSync(path, "utf8");
  for (const [find, replace] of replacements) {
    if (text.split(find).length !== 2) {
      throw new Error(`context-kit's ${file} no longer has exactly one ${JSON.stringify(find)}; update the READMEs and this script`);
    }
    text = text.replace(find, () => replace);
  }
  writeFileSync(path, text);
}

/**
 * Returns `text` after checking that a package's README shows it, ignoring indentation, so the
 * steps this script applies and the steps the READMEs give cannot drift apart.
 */
function documented(dir: "auth" | "auth-ui", text: string): string {
  const flatten = (value: string) => value.replace(/\s+/g, " ").trim();
  if (!flatten(readFileSync(join(root, "packages", dir, "README.md"), "utf8")).includes(flatten(text))) {
    throw new Error(`packages/${dir}/README.md does not contain this step:\n${text}`);
  }
  return text;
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
const database = `consumer_check_${Date.now()}_${process.pid}`;
const appDatabaseUrl = new URL(serverUrl);
appDatabaseUrl.pathname = `/${database}`;
// Database drivers prefer these over the path, and would use the original database.
for (const name of ["dbname", "database"]) appDatabaseUrl.searchParams.delete(name);

// NODE_ENV is left out on purpose: `next build` and `next start` set it, and the other
// commands run as they would on a developer's machine.
const { NODE_ENV: _nodeEnv, ...inherited } = process.env;
const env = {
  ...inherited,
  DATABASE_URL: appDatabaseUrl.href,
  BETTER_AUTH_SECRET: "consumer-check-only-secret-0123456789abcdef",
  BETTER_AUTH_URL: origin,
  NEXT_TELEMETRY_DISABLED: "1",
};

async function packAndInstall() {
  console.log(`\n== Install into a fresh clone of ${repo} (${ref})`);
  rmSync(app, { recursive: true, force: true });
  rmSync(tarballs, { recursive: true, force: true });
  mkdirSync(tarballs, { recursive: true });
  await $`git clone --quiet --depth 1 --branch ${ref} ${repo} ${app}`;
  console.log(`  context-kit ${(await $`git log -1 --format=${"%H %s"}`.cwd(app).text()).trim()}`);
  console.log(`  bun ${(await $`${bun} --version`.text()).trim()}, node ${(await $`node --version`.text()).trim()}`);

  for (const dir of ["auth", "auth-ui"]) {
    await $`bun pm pack --destination ${tarballs} --quiet`.cwd(join(root, "packages", dir)).quiet();
  }
  const files = readdirSync(tarballs).sort().map((file) => join(tarballs, file));
  check(files.length === 2, "both packages pack", files.map((file) => file.split("/").pop()));

  await $`${bun} install --frozen-lockfile`.cwd(app).env(env).quiet();
  await $`${bun} add ${files}`.cwd(app).env(env).quiet();
  check(true, `bun add ${files.map((file) => file.split("/").pop()).join(" ")}`);

  const listed = (await $`find node_modules -type d -name drizzle-orm -path ${"*node_modules/drizzle-orm"}`.cwd(app).text())
    .split("\n")
    .filter(Boolean);
  check(listed.length === 1, "one copy of drizzle-orm is installed", listed);
  for (const name of ["next", "react", "drizzle-orm", "better-auth", "typescript"]) {
    const { version } = JSON.parse(readFileSync(join(app, "node_modules", name, "package.json"), "utf8"));
    console.log(`       ${name} ${version}`);
  }
}

async function wire() {
  console.log("\n== Wire up the app");
  cpSync(join(root, "e2e", "context-kit"), app, { recursive: true });
  for (const file of ["lib/auth.ts", "app/api/auth/[...all]/route.ts"]) {
    documented("auth", readFileSync(join(app, file), "utf8"));
  }
  edit("db/schema/postgres.ts", ["export {}", documented("auth", 'export * from "@context-kit/auth/schema/postgres"')]);
  edit("app/globals.css", [
    '@import "shadcn/tailwind.css";',
    `@import "shadcn/tailwind.css";\n\n${documented("auth-ui", '@source "../node_modules/@context-kit/auth-ui/dist";')}`,
  ]);
  edit(
    "app/layout.tsx",
    [
      'import type { Metadata } from "next"',
      `${documented("auth-ui", 'import { AuthProvider } from "@context-kit/auth-ui/client"')}\nimport type { Metadata } from "next"`,
    ],
    [
      "        <Providers>{children}</Providers>",
      documented(
        "auth-ui",
        `        <Providers>
          <AuthProvider disableSignUp disablePasswordReset>
            {children}
          </AuthProvider>
        </Providers>`,
      ),
    ],
  );
  edit(
    "middleware.ts",
    [
      'import { type NextRequest, NextResponse } from "next/server"',
      `${documented("auth", 'import { createAuthMiddleware } from "@context-kit/auth/middleware"')}
import { type NextRequest, NextResponse } from "next/server"
import { auth } from "@/lib/auth"`,
    ],
    [
      'import { checkRateLimit, getRateLimitRetryAfter } from "@/lib/rate-limiter"',
      `import { checkRateLimit, getRateLimitRetryAfter } from "@/lib/rate-limiter"
${documented("auth", 'import { buildContentSecurityPolicy } from "@/lib/security-headers"')}`,
    ],
    ['  matcher: ["/api/:path*"],', documented("auth", '  matcher: ["/((?!_next/static/|_next/image$|favicon\\\\.ico$).*)"],')],
    [
      "export async function middleware(request: NextRequest) {",
      `${documented(
        "auth",
        `const authMiddleware = createAuthMiddleware(auth, {
  protectedRoutes: ["/dashboard", "/api"],
  publicRoutes: ["/api/health", "/api/webhooks"],
})

async function pageMiddleware(request: NextRequest) {
  const nonce = btoa(crypto.randomUUID())
  const policy = buildContentSecurityPolicy(process.env.NODE_ENV, nonce)

  // Next.js reads the nonce from this request header and puts it on its own scripts.
  const requestHeaders = new Headers(request.headers)
  requestHeaders.set("Content-Security-Policy", policy)
  requestHeaders.set("X-Nonce", nonce)

  const response = await authMiddleware(request, { requestHeaders })
  response.headers.set("Content-Security-Policy", policy)
  return response
}`,
      )}

export async function middleware(request: NextRequest) {
  ${documented("auth", 'if (!request.nextUrl.pathname.startsWith("/api/")) return pageMiddleware(request)')}
`,
    ],
    ["const response = NextResponse.next()", documented("auth", "const response = await authMiddleware(request)")],
  );
  edit("lib/security-headers.ts", [
    `function buildContentSecurityPolicy(env: string): string {
  const scriptSrc = env === "development" ? "script-src 'self' 'unsafe-eval'" : "script-src 'self'"`,
    documented(
      "auth",
      `export function buildContentSecurityPolicy(env: string, nonce?: string): string {
  const scriptSrc = [
    "script-src 'self'",
    nonce && \`'nonce-\${nonce}' 'strict-dynamic'\`,
    env === "development" && "'unsafe-eval'",
  ]
    .filter(Boolean)
    .join(" ")`,
    ),
  ]);
  edit("next.config.ts", [
    `  async headers() {
    return [
      {
        source: "/:path*",
        headers: getSecurityHeaders(),
      },
    ]
  },`,
    documented(
      "auth",
      `  async headers() {
    const isPolicy = ({ key }: { key: string }) => key === "Content-Security-Policy"
    return [
      { source: "/:path*", headers: getSecurityHeaders().filter((header) => !isPolicy(header)) },
      { source: "/api/:path*", headers: getSecurityHeaders().filter(isPolicy) },
    ]
  },`,
    ),
  ]);
  edit(
    "app/layout.tsx",
    [
      'import { Geist, Geist_Mono } from "next/font/google"',
      `import { Geist, Geist_Mono } from "next/font/google"\n${documented("auth", 'import { connection } from "next/server"')}`,
    ],
    ["export default function RootLayout({", documented("auth", "export default async function RootLayout({")],
    ["}>) {\n  return (", `}>) {\n  ${documented("auth", "await connection()")}\n\n  return (`],
  );

  await $`${bun} run auth-ui init --no-sign-up --no-password-reset`.cwd(app).env(env).quiet();
  documented("auth-ui", "bun run auth-ui init --no-sign-up --no-password-reset");
  check(existsSync(join(app, "app/sign-in/page.tsx")), "auth-ui init writes a sign-in page");
  check(!existsSync(join(app, "app/sign-up")), "auth-ui init --no-sign-up writes no sign-up page");
  check(!existsSync(join(app, "app/forgot-password")), "auth-ui init --no-password-reset writes no forgot-password page");
}

async function migrateAndCreateUser(sql: SQL) {
  console.log("\n== Schema and first user");
  await $`${bun} run db:generate`.cwd(app).env(env).quiet();
  const migrations = readdirSync(join(app, "db/migrations/postgres")).filter((file) => file.endsWith(".sql"));
  check(migrations.length === 1, "db:generate writes a migration", migrations);
  await $`${bun} run db:migrate`.cwd(app).env(env).quiet();
  const tables = await sql`select table_name from information_schema.tables where table_schema = 'public' order by 1`;
  const names = tables.map((row: { table_name: string }) => row.table_name);
  check(names.join() === "account,session,user,verification", "db:migrate creates the four tables", names);

  const create = (password: string) =>
    $`printf %s ${password} | ${bun} run context-kit-auth create-user --email ${EMAIL} --name Operator --password-stdin`
      .cwd(app)
      .env(env)
      .nothrow()
      .quiet();
  const short = await create("short");
  check(short.exitCode === 1 && /at least 8/.test(short.stderr.toString()), "create-user refuses a short password", short.stderr.toString());
  const created = await create(PASSWORD);
  check(created.exitCode === 0 && created.stdout.includes(`Created user ${EMAIL}`), "create-user creates the first user", created.stderr.toString());
  const again = await create(PASSWORD);
  check(again.exitCode === 1 && /already exists/.test(again.stderr.toString()), "create-user refuses a second user with the same email", again.stderr.toString());
}

async function buildApp() {
  console.log("\n== Typecheck and build the app");
  const steps: Array<[label: string, script: string]> = [
    ["the app typechecks with its own TypeScript", "typecheck"],
    ["next build succeeds", "build"],
  ];
  for (const [label, script] of steps) {
    const run = await $`${bun} run ${script}`.cwd(app).env(env).nothrow().quiet();
    check(run.exitCode === 0, label, `${run.stdout}${run.stderr}`);
  }
}

async function startServer(): Promise<Bun.Subprocess> {
  writeFileSync(join(out, "server.log"), ""); // the child writes from the start without truncating
  const log = Bun.file(join(out, "server.log"));
  const server = Bun.spawn(["node", "node_modules/next/dist/bin/next", "start", "--port", String(port)], {
    cwd: app,
    env,
    stdout: log,
    stderr: log,
  });
  for (let attempt = 0; attempt < 120; attempt++) {
    if (server.exitCode !== null) break;
    const response = await request("/api/health", { signal: AbortSignal.timeout(5_000) }).catch(() => null);
    if (response?.ok) return server;
    await Bun.sleep(500);
  }
  server.kill();
  throw new Error(`next start did not become healthy:\n${readFileSync(join(out, "server.log"), "utf8")}`);
}

/** `fetch` that fails instead of waiting forever on a server that accepts and never answers. */
function request(path: string, init?: RequestInit): Promise<Response> {
  return fetch(`${origin}${path}`, { signal: AbortSignal.timeout(15_000), ...init });
}

async function checkHttp() {
  console.log("\n== HTTP, signed out");
  const signUp = await request("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ email: "intruder@example.com", password: PASSWORD, name: "Intruder" }),
  });
  const refusal = await signUp.json();
  check(signUp.status === 400 && refusal.code === "EMAIL_PASSWORD_SIGN_UP_DISABLED", `sign-up is refused by the server (400 ${refusal.code})`, refusal);

  for (const path of ["/dashboard?tab=a", "/%64ashboard"]) {
    const page = await request(path, { redirect: "manual" });
    const location = page.headers.get("location") ?? "";
    check(page.status === 302 && location.includes("/sign-in?callbackUrl="), `GET ${path} redirects (302 ${location})`, page.status);
  }
  const api = await request("/api/private");
  check(
    api.status === 401 && api.headers.has("x-correlation-id"),
    "GET /api/private answers 401, with context-kit's own headers",
    api.status,
  );
  const preflight = await request("/api/private", { method: "OPTIONS" });
  check(preflight.status === 204, "a CORS preflight is answered without a session", preflight.status);
  const webhook = await request("/api/webhooks/example", { method: "POST", body: '{"id":1}' });
  check(webhook.status === 200 && (await webhook.json()).received.id === 1, "POST /api/webhooks/example answers 200 without a session", webhook.status);
  const signUpPage = await request("/sign-up");
  check(signUpPage.status === 404, "GET /sign-up is a 404", signUpPage.status);

  const nonceOf = (page: Response) =>
    page.headers.get("content-security-policy")?.match(/script-src 'self' 'nonce-([^']+)' 'strict-dynamic';/)?.[1];
  const signIn = await request("/sign-in");
  const nonce = nonceOf(signIn);
  const scripts = (await signIn.text()).match(/<script\b[^>]*>/g) ?? [];
  check(
    nonce && scripts.length > 0 && scripts.every((tag) => tag.includes(`nonce="${nonce}"`)),
    `script-src has a nonce and no 'unsafe-inline', and all ${scripts.length} script tags of /sign-in have the nonce`,
    { policy: signIn.headers.get("content-security-policy"), scripts },
  );
  // `next start` also finds the nonce in the response's policy. X-Nonce is only on the request.
  const noncePage = await request("/nonce");
  const nextNonce = nonceOf(noncePage);
  const html = await noncePage.text();
  check(nextNonce && html.includes(`<output>${nextNonce}</output>`), "requestHeaders reach the page", html.match(/<output>.*?<\/output>/g));
  check(nonce !== nextNonce, "each request gets a new nonce");
  // These start like a path the matcher skips. The rest are skipped, so they must not answer with HTML.
  for (const path of ["/favicon.icox", "/faviconxico", "/_next/staticx", "/_next/imagex"]) {
    const page = await request(path);
    check(page.status === 404 && nonceOf(page), `GET ${path} is a 404 with a policy`, {
      status: page.status,
      policy: page.headers.get("content-security-policy"),
    });
  }
  for (const path of ["/favicon.ico", "/_next/static/no-such-file.js", "/_next/image"]) {
    const asset = await request(path);
    const type = asset.headers.get("content-type") ?? "";
    check(!type.includes("html"), `GET ${path} is not HTML (${asset.status} ${type || "no content type"})`, type);
  }
  check(
    api.headers.get("content-security-policy")?.includes("script-src 'self';"),
    "/api keeps context-kit's own policy",
    api.headers.get("content-security-policy"),
  );
}

/** Reads computed colors, to check that Tailwind generated the classes the package uses. */
async function readTheme(page: Page) {
  return page.evaluate(() => {
    const style = (selector: string) => getComputedStyle(document.querySelector(selector) as Element);
    // Resolve the app's theme variables to the same form as the computed colors.
    const probe = document.body.appendChild(document.createElement("div"));
    const resolve = (name: string) => {
      probe.style.color = `var(${name})`;
      return getComputedStyle(probe).color;
    };
    const theme = {
      page: style("body").backgroundColor,
      background: resolve("--background"),
      button: style("button[type=submit]").backgroundColor,
      primary: resolve("--primary"),
      buttonText: style("button[type=submit]").color,
      primaryForeground: resolve("--primary-foreground"),
      inputBorder: style("#sign-in-email").borderTopColor,
      input: resolve("--input"),
      inputHeight: style("#sign-in-email").height,
      inputWidth: (document.querySelector("#sign-in-email") as HTMLElement).offsetWidth,
    };
    probe.remove();
    return theme;
  });
}

async function checkBrowser() {
  console.log("\n== Browser");
  const browser = await chromium.launch(
    process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: "chrome" },
  );
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
    page.setDefaultTimeout(15_000);
    const problems: string[] = [];
    page.on("pageerror", (error) => problems.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") problems.push(`${message.text()} ${message.location().url}`.trim());
    });

    // context-kit's app/loading.tsx starts streaming before the page runs, so this redirect
    // arrives inside a 200 response and the browser follows it.
    await page.goto(`${origin}/account`);
    await page.waitForURL(`${origin}/sign-in?callbackUrl=%2Faccount`);
    check(true, "requireUser() redirects a page outside protectedRoutes");

    await page.goto(`${origin}/dashboard?tab=a`);
    check(new URL(page.url()).pathname === "/sign-in", `a protected page redirects to ${page.url().replace(origin, "")}`, page.url());
    const links = await page.locator("a").allTextContents();
    check(links.length === 0, "the sign-in page has no sign-up or forgot-password link", links);

    for (const mode of ["light", "dark"] as const) {
      await page.evaluate((dark) => document.documentElement.classList.toggle("dark", dark), mode === "dark");
      await page.waitForTimeout(300); // the button's color transition
      const theme = await readTheme(page);
      check(
        theme.page === theme.background &&
          theme.button === theme.primary &&
          theme.buttonText === theme.primaryForeground &&
          theme.inputBorder === theme.input &&
          theme.inputHeight === "36px" &&
          theme.inputWidth > 300,
        `the form uses the app's ${mode} theme (button ${theme.button})`,
        theme,
      );
      await page.screenshot({ path: join(out, `sign-in-${mode}.png`) });
    }

    check(problems.length === 0, "the sign-in page loads without console errors", problems);

    await page.getByLabel("Email").fill(EMAIL);
    await page.getByLabel("Password").fill("not the password");
    await page.getByRole("button", { name: "Sign In" }).click();
    await page.getByRole("alert").filter({ hasText: "Invalid email or password" }).waitFor();
    check(true, "a wrong password is refused");

    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign In" }).click();
    await page.getByRole("heading", { name: `Signed in as ${EMAIL}` }).waitFor();
    check(page.url() === `${origin}/dashboard?tab=a`, "sign-in returns to the protected page, which renders the user", page.url());

    const cookies = await page.context().cookies();
    const session = cookies.find((cookie) => cookie.name.endsWith("session_token"));
    check(session?.httpOnly && session.sameSite === "Lax", "the session cookie is HttpOnly and SameSite=Lax", session);

    await page.getByRole("button", { name: "Server Action says" }).click();
    await page.getByRole("button", { name: EMAIL }).waitFor();
    check(true, "getUser() works in a Server Action");
    const api = await page.request.get(`${origin}/api/private`);
    check((await api.json()).email === EMAIL, "getSession() works in a Route Handler");
    await page.goto(`${origin}/account`);
    await page.getByRole("heading", { name: `Account of ${EMAIL}` }).waitFor();
    check(true, "requireUser() returns the user when signed in");
    await page.goto(`${origin}/profile`);
    await page.getByText(EMAIL).waitFor();
    check(true, "the scaffolded profile page renders the user");

    await page.goto(`${origin}/dashboard`);
    await page.locator("button[aria-haspopup=menu]").click();
    await page.screenshot({ path: join(out, "dashboard.png") });
    await page.getByRole("menuitem", { name: "Sign out" }).click();
    await page.waitForURL(`${origin}/sign-in`);
    await page.goto(`${origin}/dashboard`);
    check(new URL(page.url()).pathname === "/sign-in", "signing out ends the session", page.url());

    for (const path of ["/", "/no-such-page"]) {
      await page.goto(`${origin}${path}`);
      await page.locator("next-route-announcer").waitFor({ state: "attached" });
    }
    check(true, "the home page and the 404 page hydrate");

    // Chrome logs the 401 of the wrong password and the 404 as console errors.
    const unexpected = problems.filter((problem) => !/status of 401 .*\/api\/auth\/sign-in\/email$|status of 404 .*\/no-such-page$/.test(problem));
    check(unexpected.length === 0, "the whole run has no other console errors", unexpected);
  } catch (error) {
    const page = browser.contexts()[0]?.pages()[0];
    await page?.screenshot({ path: join(out, "failure.png") }).catch(() => {});
    throw error;
  } finally {
    await browser.close();
  }
}

const admin = new SQL(serverUrl);
const sql = new SQL(appDatabaseUrl.href); // connects on its first query
let server: Bun.Subprocess | undefined;
let failure: unknown;
try {
  await admin.unsafe(`create database ${database}`);
  await packAndInstall();
  await wire();
  await migrateAndCreateUser(sql);
  await buildApp();
  server = await startServer();
  await checkHttp();
  await checkBrowser();
  const [{ count }] = await sql`select count(*)::int as count from "user"`;
  check(count === 1, "the database still has only the one user", count);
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
  if (server) console.error(`\nServer log:\n${readFileSync(join(out, "server.log"), "utf8").split("\n").slice(-40).join("\n")}`);
  console.error(`\nconsumer-check failed (output in ${out})`);
  process.exit(1);
}
console.log(`\nconsumer-check: ok${process.env.CONSUMER_CHECK_OUT ? ` (output in ${out})` : ""}`);
if (!process.env.CONSUMER_CHECK_OUT) rmSync(out, { recursive: true, force: true });
process.exit(0);
