import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { join, resolve } from "path";

const pkgRoot = resolve(import.meta.dir, "../..");
const cli = join(pkgRoot, "src/cli.ts");
let app: string;

// An app directory inside the package, so its imports resolve from here.
beforeAll(async () => {
  app = mkdtempSync(join(pkgRoot, ".cli-test-"));
  mkdirSync(join(app, "lib"));
  writeFileSync(
    join(app, "lib/auth.ts"),
    `import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { createAuth } from "../../src/create-auth";

export const db = drizzle(createClient({ url: "file:" + import.meta.dir + "/test.sqlite" }));
export const auth = createAuth({ db, dialect: "sqlite", disableSignUp: true });
`
  );
  writeFileSync(join(app, "lib/not-auth.ts"), "export const auth = {};\n");

  const { pushSQLiteSchema } = await import("drizzle-kit/api");
  const { createClient } = await import("@libsql/client");
  const { drizzle } = await import("drizzle-orm/libsql");
  const client = createClient({ url: `file:${join(app, "lib/test.sqlite")}` });
  const { apply } = await pushSQLiteSchema(
    await import("../schema/sqlite"),
    drizzle(client) as Parameters<typeof pushSQLiteSchema>[1]
  );
  await apply();
  client.close();
  // This writes a database file, which can pass Bun's 5 seconds when the disk is busy.
}, 60_000);

afterAll(() => rmSync(app, { recursive: true, force: true }));

const env = {
  ...process.env,
  BETTER_AUTH_SECRET: "test-secret-at-least-32-chars-long!!",
  BETTER_AUTH_URL: "http://localhost:3000",
};

function run(args: string[], stdin = "") {
  const result = Bun.spawnSync(["bun", cli, ...args], {
    cwd: app,
    stdin: Buffer.from(stdin),
    env,
  });
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}

describe("context-kit-auth create-user", () => {
  test("creates a user through the app's auth module, reading the password from stdin", () => {
    const args = ["create-user", "--email", "op@example.com", "--password-stdin"];
    const created = run(args, "correct horse battery staple\n");
    expect(created.err).toBe("");
    expect(created.out).toContain("Created user op@example.com");
    expect(created.out).not.toContain("correct horse");
    expect(created.code).toBe(0);

    const again = run(args, "correct horse battery staple\n");
    expect(again.code).toBe(1);
    expect(again.err).toContain("already exists");
  });

  test.each([
    [["create-user", "--password", "x"], /--email is required/],
    [["create-user", "--email", "a@b.co"], /--password or --password-stdin is required/],
    [["create-user", "--email", "a@b.co", "--password", "x", "--password-stdin"], /not both/],
    [["create-user", "--email", "a@b.co", "--password", "longenough", "--auth", "missing.ts"], /Could not find missing\.ts/],
    [["create-user", "--email", "a@b.co", "--password", "longenough", "--auth", "lib/not-auth.ts"], /does not export `auth`/],
    [["delete-user"], /Expected the command "create-user"/],
    [["create-user", "--emial", "a@b.co"], /--emial/],
  ])("%p fails with a message", (args, message) => {
    const result = run(args);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(message);
  });

  describe("on a terminal", () => {
    async function runOnTerminal(email: string, ...answers: string[]) {
      let screen = "";
      let sent = 0;
      const prompts = ["Password: ", "Repeat password: "];
      const child = Bun.spawn([process.execPath, cli, "create-user", "--email", email], {
        cwd: app,
        env,
        terminal: {
          cols: 80,
          rows: 24,
          data(terminal, data) {
            screen += Buffer.from(data).toString();
            while (sent < answers.length && screen.includes(prompts[sent] ?? "\0")) terminal.write(answers[sent++] ?? "");
          },
        },
      });
      return { code: await child.exited, screen };
    }

    test("asks for the password twice and does not show it", async () => {
      // \x7f is Backspace.
      const result = await runOnTerminal("tty@example.com", "correct horsex\x7f\r", "correct horse\r");
      expect(result.screen).toContain("Created user tty@example.com");
      expect(result.screen).not.toContain("correct");
      expect(result.code).toBe(0);
    });

    test("creates no user when the two do not match, or on Ctrl-C", async () => {
      const mismatch = await runOnTerminal("tty2@example.com", "correct horse\r", "correct house\r");
      expect(mismatch.screen).toContain("The passwords do not match.");
      expect(mismatch.code).toBe(1);
      const cancelled = await runOnTerminal("tty2@example.com", "correct\x03");
      expect(cancelled.screen).toContain("Cancelled.");
      expect(cancelled.code).toBe(1);
      const args = ["create-user", "--email", "tty2@example.com", "--password-stdin"];
      expect(run(args, "correct horse").code).toBe(0);
    });
  });

  test("--help prints the options", () => {
    const result = run(["--help"]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("--password-stdin");
  });
});
