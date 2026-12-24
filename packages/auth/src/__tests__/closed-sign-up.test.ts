import { beforeAll, describe, expect, mock, test } from "bun:test";
import { eq } from "drizzle-orm";
import { createAuth } from "../create-auth";
import { createUser } from "../create-user";
import * as schema from "../schema/sqlite";
import type { AuthInstance } from "../types";
import { prepareTestDb, setupEnvGuard, testDb, validConfig } from "./helpers";

setupEnvGuard();
beforeAll(prepareTestDb);

const PASSWORD = "correct horse battery staple";
const uniqueEmail = () => `closed-${crypto.randomUUID()}@example.com`;

function post(auth: AuthInstance, path: string, body: unknown): Promise<Response> {
  return auth.handler(
    new Request(`http://localhost:3000/api/auth${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost:3000" },
      body: JSON.stringify(body),
    })
  );
}

describe("disableSignUp", () => {
  test("the sign-up endpoint refuses and writes no user", async () => {
    const auth = createAuth(validConfig({ disableSignUp: true }));
    const email = uniqueEmail();
    const response = await post(auth, "/sign-up/email", { email, password: PASSWORD, name: "X" });
    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe("EMAIL_PASSWORD_SIGN_UP_DISABLED");
    expect(await testDb.select().from(schema.user).where(eq(schema.user.email, email))).toEqual([]);
  });

  test("is off by default", async () => {
    const response = await post(createAuth(validConfig()), "/sign-up/email", {
      email: uniqueEmail(),
      password: PASSWORD,
      name: "X",
    });
    expect(response.status).toBe(200);
  });

  test("closes sign-up through every social provider", async () => {
    const credentials = { clientId: "id", clientSecret: "secret" };
    const socialProviders = { github: credentials, google: async () => credentials };

    const closed = createAuth(validConfig({ disableSignUp: true, socialProviders })).options.socialProviders;
    expect(closed?.github).toEqual({ ...credentials, disableSignUp: true });
    expect(await (closed?.google as () => Promise<unknown>)()).toEqual({ ...credentials, disableSignUp: true });

    const open = createAuth(validConfig({ socialProviders })).options.socialProviders;
    expect(open).toEqual(socialProviders);
  });
});

describe("createUser", () => {
  test("creates a user who can sign in while sign-up is off", async () => {
    const auth = createAuth(validConfig({ disableSignUp: true }));
    const email = uniqueEmail();
    const user = await createUser(auth, { email: ` ${email.toUpperCase()} `, password: PASSWORD });
    expect(user.email).toBe(email);
    expect(user.name).toBe(email);

    expect((await post(auth, "/sign-in/email", { email, password: PASSWORD })).status).toBe(200);
    expect((await post(auth, "/sign-in/email", { email, password: "wrong password" })).status).toBe(401);
  });

  test("refuses a taken email, a bad email and a password outside the rules", async () => {
    const auth = createAuth(validConfig({ passwordRules: { minLength: 12, maxLength: 64 } }));
    const email = uniqueEmail();
    await createUser(auth, { email, password: PASSWORD, name: "Op" });

    await expect(createUser(auth, { email, password: PASSWORD })).rejects.toThrow(/already exists/);
    for (const invalid of ["nope", "operator@localhost"]) {
      await expect(createUser(auth, { email: invalid, password: PASSWORD })).rejects.toThrow(/not a valid email/);
    }
    await expect(createUser(auth, { email: uniqueEmail(), password: "elevenchars" })).rejects.toThrow(/at least 12/);
    await expect(createUser(auth, { email: uniqueEmail(), password: "x".repeat(65) })).rejects.toThrow(/at most 64/);
  });

  test("removes the user when the password cannot be stored", async () => {
    const auth = createAuth(validConfig());
    const context = await auth.$context;
    const email = uniqueEmail();
    const linkAccount = context.internalAdapter.linkAccount;
    context.internalAdapter.linkAccount = mock(() => Promise.reject(new Error("disk full")));
    try {
      await expect(createUser(auth, { email, password: PASSWORD })).rejects.toThrow("disk full");
    } finally {
      context.internalAdapter.linkAccount = linkAccount;
    }
    expect(await testDb.select().from(schema.user).where(eq(schema.user.email, email))).toEqual([]);
  });

  test("reports the first error when the user cannot be removed either", async () => {
    const auth = createAuth(validConfig());
    const { internalAdapter } = await auth.$context;
    const { linkAccount, deleteUser } = internalAdapter;
    internalAdapter.linkAccount = mock(() => Promise.reject(new Error("disk full")));
    internalAdapter.deleteUser = mock(() => Promise.reject(new Error("connection lost")));
    try {
      await expect(createUser(auth, { email: uniqueEmail(), password: PASSWORD })).rejects.toThrow(
        /Delete the user with id \S+ before retrying\. Cause: disk full/
      );
    } finally {
      Object.assign(internalAdapter, { linkAccount, deleteUser });
    }
  });
});

describe("session expiry on the server", () => {
  test("the middleware does not move the expiry in the database", async () => {
    const { createAuthMiddleware } = await import("../middleware");
    const auth = createAuth(validConfig());
    const email = uniqueEmail();
    const user = await createUser(auth, { email, password: PASSWORD });
    const signIn = await post(auth, "/sign-in/email", { email, password: PASSWORD });
    const cookie = (signIn.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

    // Older than Better Auth's one-day updateAge, so a refreshing read would extend it.
    const expiresAt = new Date(Math.floor(Date.now() / 1000) * 1000 + 3 * 86_400_000);
    await testDb.update(schema.session).set({ expiresAt }).where(eq(schema.session.userId, user.id));
    const readExpiry = async () =>
      (await testDb.select().from(schema.session).where(eq(schema.session.userId, user.id)))[0]?.expiresAt;

    const middleware = createAuthMiddleware(auth, { protectedRoutes: ["/"] });
    const request = new Request("http://localhost:3000/", { headers: { cookie } });
    expect((await middleware(request as never)).status).toBe(200);
    expect(await readExpiry()).toEqual(expiresAt);

    // The browser's own call extends the row and sends the new cookie together.
    const refreshed = await auth.handler(new Request("http://localhost:3000/api/auth/get-session", { headers: { cookie } }));
    expect(refreshed.headers.get("set-cookie")).toContain("session_token");
    expect((await readExpiry())?.getTime()).toBeGreaterThan(expiresAt.getTime());
  });
});
