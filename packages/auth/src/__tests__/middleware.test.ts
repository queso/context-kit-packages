import { describe, test, expect, mock, beforeAll } from "bun:test";
import type { NextMiddleware } from "next/server";
import type { AuthInstance, MiddlewareConfig, SessionData } from "../types";

// Mock next/server before any middleware import so that the module is
// resolved without needing Next.js installed as a dependency. The stubs
// replicate the surface area that createAuthMiddleware uses.
beforeAll(() => {
  mock.module("next/server", () => {
    class MockNextResponse extends Response {
      // Like the real one, reports the request headers it forwards as response headers.
      static next(init?: { request?: { headers?: Headers } }) {
        const headers = new Headers();
        const forwarded = init?.request?.headers;
        if (forwarded) {
          headers.set("x-middleware-override-headers", [...forwarded.keys()].join(","));
          forwarded.forEach((value, key) => headers.set(`x-middleware-request-${key}`, value));
        }
        return new MockNextResponse(null, { status: 200, headers });
      }

      static redirect(url: string, status: number) {
        return new MockNextResponse(null, {
          status,
          headers: { location: url },
        });
      }
    }

    return {
      NextResponse: MockNextResponse,
    };
  });
});

// Factory: create a mock AuthInstance whose getSession resolves to a given value
function createMockAuth(
  sessionResponse: SessionData | null = null
): AuthInstance {
  return {
    api: {
      getSession: mock((_opts: { headers: Headers }) =>
        Promise.resolve(sessionResponse)
      ),
    },
    handler: mock(),
  } as unknown as AuthInstance;
}

// Fixture: a valid session
const fakeSessionData: SessionData = {
  user: {
    id: "user-1",
    name: "Test User",
    email: "test@example.com",
    emailVerified: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    image: null,
  },
  session: {
    id: "session-1",
    userId: "user-1",
    token: "mock-token",
    createdAt: new Date(),
    updatedAt: new Date(),
    expiresAt: new Date(Date.now() + 86400 * 1000),
    ipAddress: null,
    userAgent: null,
  },
  expiresAt: new Date(Date.now() + 86400 * 1000).toISOString(),
};

describe("createAuthMiddleware", () => {
  test("redirects unauthenticated page request to /sign-in", async () => {
    const { createAuthMiddleware } = await import("../middleware");
    const auth = createMockAuth(null);
    const middleware = createAuthMiddleware(auth, {
      protectedRoutes: ["/dashboard"],
    });

    const request = new Request("http://localhost:3000/dashboard");
    const response = await middleware(request as never);

    expect(response.status).toBe(302);
    const location = response.headers.get("location");
    expect(location).toContain("/sign-in");
  });

  test("includes callbackUrl in redirect to sign-in", async () => {
    const { createAuthMiddleware } = await import("../middleware");
    const auth = createMockAuth(null);
    const middleware = createAuthMiddleware(auth, {
      protectedRoutes: ["/dashboard"],
    });

    const request = new Request("http://localhost:3000/dashboard");
    const response = await middleware(request as never);

    expect(response.status).toBe(302);
    const location = response.headers.get("location");
    expect(location).toContain("callbackUrl=%2Fdashboard");
  });

  test("includes callbackUrl in redirect when using custom signInPath", async () => {
    const { createAuthMiddleware } = await import("../middleware");
    const auth = createMockAuth(null);
    const middleware = createAuthMiddleware(auth, {
      protectedRoutes: ["/settings"],
      signInPath: "/login",
    });

    const request = new Request("http://localhost:3000/settings");
    const response = await middleware(request as never);

    expect(response.status).toBe(302);
    const location = response.headers.get("location");
    expect(location).toContain("/login");
    expect(location).toContain("callbackUrl=%2Fsettings");
  });

  test("returns 401 for unauthenticated API request to protected route", async () => {
    const { createAuthMiddleware } = await import("../middleware");
    const auth = createMockAuth(null);
    const middleware = createAuthMiddleware(auth, {
      protectedRoutes: ["/api/data"],
    });

    const request = new Request("http://localhost:3000/api/data");
    const response = await middleware(request as never);

    expect(response.status).toBe(401);
  });

  test("passes through authenticated request to protected route", async () => {
    const { createAuthMiddleware } = await import("../middleware");
    const auth = createMockAuth(fakeSessionData);
    const middleware = createAuthMiddleware(auth, {
      protectedRoutes: ["/dashboard"],
    });

    const request = new Request("http://localhost:3000/dashboard", {
      headers: { cookie: "better-auth.session_token=mock-token" },
    });
    const response = await middleware(request as never);

    // NextResponse.next() passes through (200, not a redirect)
    expect(response.status).toBe(200);
  });

  test("passes through unprotected route regardless of auth state", async () => {
    const { createAuthMiddleware } = await import("../middleware");
    const auth = createMockAuth(null);
    const middleware = createAuthMiddleware(auth, {
      protectedRoutes: ["/dashboard"],
    });

    const request = new Request("http://localhost:3000/about");
    const response = await middleware(request as never);

    // Unprotected route should pass through without checking session
    expect(response.status).toBe(200);
  });

  test("uses custom signInPath for redirect", async () => {
    const { createAuthMiddleware } = await import("../middleware");
    const auth = createMockAuth(null);
    const middleware = createAuthMiddleware(auth, {
      protectedRoutes: ["/dashboard"],
      signInPath: "/login",
    });

    const request = new Request("http://localhost:3000/dashboard");
    const response = await middleware(request as never);

    expect(response.status).toBe(302);
    const location = response.headers.get("location");
    expect(location).toContain("/login");
  });

  test("matches multiple route patterns", async () => {
    const { createAuthMiddleware } = await import("../middleware");
    const auth = createMockAuth(null);
    const middleware = createAuthMiddleware(auth, {
      protectedRoutes: ["/dashboard", "/settings", "/api/private"],
    });

    // All protected routes should trigger protection
    const dashboardReq = new Request("http://localhost:3000/dashboard");
    const dashboardRes = await middleware(dashboardReq as never);
    expect(dashboardRes.status).toBe(302);

    const settingsReq = new Request("http://localhost:3000/settings");
    const settingsRes = await middleware(settingsReq as never);
    expect(settingsRes.status).toBe(302);

    const apiReq = new Request("http://localhost:3000/api/private");
    const apiRes = await middleware(apiReq as never);
    expect(apiRes.status).toBe(401);
  });

  test("matches RegExp patterns in protectedRoutes", async () => {
    const { createAuthMiddleware } = await import("../middleware");
    const auth = createMockAuth(null);
    const middleware = createAuthMiddleware(auth, {
      // Protect any path under /admin or /org/*/settings
      protectedRoutes: [/^\/admin/, /^\/org\/[^/]+\/settings/],
    });

    // Paths matching the RegExp patterns should be protected
    const adminReq = new Request("http://localhost:3000/admin/users");
    const adminRes = await middleware(adminReq as never);
    expect(adminRes.status).toBe(302);

    const orgSettingsReq = new Request(
      "http://localhost:3000/org/acme/settings"
    );
    const orgSettingsRes = await middleware(orgSettingsReq as never);
    expect(orgSettingsRes.status).toBe(302);

    // A path that does not match any pattern should pass through
    const publicReq = new Request("http://localhost:3000/pricing");
    const publicRes = await middleware(publicReq as never);
    expect(publicRes.status).toBe(200);
  });
});

describe("createAuthMiddleware route rules", () => {
  async function run(url: string, config: Partial<MiddlewareConfig> = {}, session: SessionData | null = null) {
    const { createAuthMiddleware } = await import("../middleware");
    const middleware = createAuthMiddleware(createMockAuth(session), { protectedRoutes: ["/"], ...config });
    return middleware(new Request(`http://localhost:3000${url}`) as never);
  }

  test("lets unprotected and signed-in requests continue", async () => {
    expect((await run("/about", { protectedRoutes: ["/dashboard"] })).status).toBe(200);
    expect((await run("/dashboard", {}, fakeSessionData)).status).toBe(200);
  });

  test("leaves publicRoutes open, on whole path segments", async () => {
    const config = { publicRoutes: ["/api/webhooks", "/api/oauth/", /^\/status$/g] };
    for (const path of ["/api/webhooks", "/api/webhooks/shopify", "/api/oauth/tiktok/callback", "/status", "/status"]) {
      expect((await run(path, config)).status).toBe(200);
    }
    expect((await run("/api/webhooks-admin", config)).status).toBe(401);
    expect((await run("/statuses", config)).status).toBe(302);
  });

  test("always leaves the sign-in page and Better Auth's routes open", async () => {
    expect((await run("/login", { signInPath: "/login" })).status).toBe(200);
    expect((await run("/api/auth/sign-in/email")).status).toBe(200);
    expect((await run("/sign-in", { signInPath: "/login" })).status).toBe(302);
  });

  test("a sign-in page at / does not open the rest of the app", async () => {
    expect((await run("/", { signInPath: "/" })).status).toBe(200);
    expect((await run("/dashboard", { signInPath: "/" })).status).toBe(302);
  });

  test("a sign-in path with a query does not redirect to itself", async () => {
    const config = { signInPath: "/login?from=app" };
    expect((await run("/login?from=app", config)).status).toBe(200);
    expect((await run("/orders", config)).headers.get("location")).toBe(
      "http://localhost:3000/login?from=app&callbackUrl=%2Forders"
    );
  });

  test("a percent-encoded path cannot avoid protection or borrow a public prefix", async () => {
    expect((await run("/%64ashboard", { protectedRoutes: ["/dashboard"] })).status).toBe(302);
    expect((await run("/api/webhooks%2F..%2Fprivate", { publicRoutes: [/^\/api\/webhooks\//] })).status).toBe(401);
    expect((await run("/%E0%A4%A")).status).toBe(302);
  });

  test("only paths under /api get a 401", async () => {
    expect((await run("/api")).status).toBe(401);
    expect((await run("/apiary")).status).toBe(302);
    expect((await run("/%61pi/private")).status).toBe(401);
  });

  describe("requestHeaders", () => {
    async function runWith(path: string, session: SessionData | null, init: unknown) {
      const { createAuthMiddleware } = await import("../middleware");
      const middleware = createAuthMiddleware(createMockAuth(session), {
        protectedRoutes: ["/dashboard"],
        publicRoutes: ["/dashboard/help"],
      });
      return middleware(new Request(`http://localhost:3000${path}`) as never, init as never);
    }
    const requestHeaders = new Headers({ "content-security-policy": "script-src 'nonce-abc'", cookie: "a=b" });

    test.each([
      ["an unprotected page", "/sign-in", null],
      ["a public page", "/dashboard/help", null],
      ["a signed-in request", "/dashboard", fakeSessionData],
    ])("reach the app for %s", async (_label, path, session) => {
      const response = await runWith(path, session, { requestHeaders });
      expect(response.headers.get("x-middleware-override-headers")).toBe("content-security-policy,cookie");
      expect(response.headers.get("x-middleware-request-content-security-policy")).toBe("script-src 'nonce-abc'");
    });

    test("do not let a signed-out request through", async () => {
      const response = await runWith("/dashboard", null, { requestHeaders });
      expect(response.status).toBe(302);
    });

    test("are left alone without the option, also when Next.js passes its event", async () => {
      class Event {
        get request() {
          throw new Error("deprecated");
        }
      }
      for (const init of [undefined, {}, new Event()]) {
        const response = await runWith("/sign-in", null, init);
        expect(response.status).toBe(200);
        expect(response.headers.has("x-middleware-override-headers")).toBe(false);
      }
    });

    test("the function has the type Next.js expects of a middleware", async () => {
      const { createAuthMiddleware } = await import("../middleware");
      const middleware: NextMiddleware = createAuthMiddleware(createMockAuth(), { protectedRoutes: [] });
      expect(typeof middleware).toBe("function");
    });
  });

  test("callbackUrl never starts with two slashes", async () => {
    const response = await run("//evil.example/orders");
    const location = new URL(response.headers.get("location") ?? "");
    expect(location.searchParams.get("callbackUrl")).toBe("/evil.example/orders");
  });

  test("callbackUrl keeps the query and drops Next's _rsc parameter", async () => {
    const response = await run("/orders?tab=a&_rsc=abc");
    const location = new URL(response.headers.get("location") ?? "");
    expect(location.searchParams.get("callbackUrl")).toBe("/orders?tab=a");
  });
});
