#!/usr/bin/env bun
// `context-kit-auth create-user`: creates a user through the app's own auth instance.
//
// Runs on Bun, which loads `.env` and resolves the app's TypeScript and its `@/*` path
// alias. It imports the app's auth module, so the user goes into whatever database the
// app is configured for, with the app's password rules.

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createUser } from "./create-user";
import type { AuthInstance } from "./types";

const DEFAULT_AUTH_FILES = ["lib/auth.ts", "src/lib/auth.ts"];

const HELP = `Usage: context-kit-auth create-user --email <email> [options]

Creates a user who can sign in with an email and password. Works when public sign-up is off.
Asks for the password, without showing it, unless an option below provides it.

Options:
  --email <email>        Email address to sign in with
  --password <password>  Password. It ends up in your shell history
  --password-stdin       Read the password from standard input, for use in scripts
  --name <name>          Display name (default: the email address)
  --auth <file>          Module that exports \`auth\` (default: ${DEFAULT_AUTH_FILES.join(" or ")})
  --help, -h             Show this help
`;

async function loadAuth(file: string | undefined): Promise<AuthInstance> {
  const candidates = file ? [file] : DEFAULT_AUTH_FILES;
  const path = candidates.map((candidate) => resolve(candidate)).find((candidate) => existsSync(candidate));
  if (!path) {
    throw new Error(
      `Could not find ${candidates.join(" or ")}. Run this from the project root, or pass --auth <file>.`
    );
  }
  const { auth } = (await import(pathToFileURL(path).href)) as { auth?: AuthInstance };
  if (!auth?.$context) {
    throw new Error(`${path} does not export \`auth\` as created by createAuth().`);
  }
  return auth;
}

/** Asks for the password twice on the terminal. The prompts go to stderr, the typing nowhere. */
async function promptPassword(): Promise<string> {
  const readline = createInterface({
    input: process.stdin,
    output: new Writable({ write: (_chunk, _encoding, done) => done() }),
    terminal: true,
    historySize: 0,
  });
  // One iterator for both answers, so that two lines pasted at once are not lost.
  const lines = readline[Symbol.asyncIterator]();
  const cancelled = new Promise<never>((_, reject) => {
    readline.once("SIGINT", () => reject(new Error("Cancelled.")));
  });
  const ask = async (label: string) => {
    process.stderr.write(label);
    try {
      const line = await Promise.race([lines.next(), cancelled]);
      if (line.done) throw new Error("Cancelled.");
      return line.value;
    } finally {
      process.stderr.write("\n");
    }
  };
  try {
    const password = await ask("Password: ");
    if ((await ask("Repeat password: ")) !== password) throw new Error("The passwords do not match.");
    return password;
  } finally {
    readline.close();
  }
}

async function readPassword(values: { password?: string; "password-stdin"?: boolean }): Promise<string> {
  if (values.password !== undefined && values["password-stdin"]) {
    throw new Error("Pass --password or --password-stdin, not both.");
  }
  if (values["password-stdin"]) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
    // `echo` and here-strings add a line ending that is not part of the password.
    return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
  }
  if (values.password !== undefined) return values.password;
  if (process.stdin.isTTY) return promptPassword();
  throw new Error("--password or --password-stdin is required when there is no terminal to ask on.");
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      email: { type: "string" },
      password: { type: "string" },
      "password-stdin": { type: "boolean" },
      name: { type: "string" },
      auth: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (values.help) {
    console.log(HELP);
    return;
  }
  if (positionals.length !== 1 || positionals[0] !== "create-user") {
    throw new Error(`Expected the command "create-user".\n\n${HELP}`);
  }
  if (!values.email) throw new Error("--email is required.");

  const password = await readPassword(values);
  const user = await createUser(await loadAuth(values.auth), {
    email: values.email,
    password,
    name: values.name,
  });
  console.log(`Created user ${user.email} (${user.id}).`);
}

// The app's database pool keeps the process alive, so exit explicitly.
main().then(
  () => process.exit(0),
  (error: unknown) => {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
);
