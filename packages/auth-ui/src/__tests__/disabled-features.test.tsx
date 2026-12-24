import { describe, expect, mock, test } from "bun:test";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import * as React from "react";

const createAuthClient = mock((_options: Record<string, unknown>) => client);
const signOut = mock(() => Promise.resolve({ data: { success: true }, error: null as unknown }));
const client = {
  useSession: () => ({
    data: { user: { id: "1", name: "Op", email: "op@example.com" }, session: { id: "s" } },
    isPending: false,
    error: null,
  }),
  signOut,
};
mock.module("@context-kit/auth/client", () => ({ createAuthClient }));

const push = mock((_url: string) => {});
const refresh = mock(() => {});
mock.module("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_HTTP_ERROR_FALLBACK;404");
  },
  useRouter: () => ({ push, refresh, replace: () => {}, back: () => {} }),
  useSearchParams: () => ({ get: () => null }),
  usePathname: () => "/",
}));

const { AuthProvider } = await import("../components/auth-provider");
const { SignIn } = await import("../components/sign-in");
const { SignUp } = await import("../components/sign-up");
const { SignUpPage } = await import("../components/pages/sign-up-page");
const { ForgotPasswordPage } = await import("../components/pages/forgot-password-page");
const { ResetPasswordPage } = await import("../components/pages/reset-password-page");
const { UserButton } = await import("../components/user-button");

describe("disableSignUp", () => {
  test("the sign-in form links to sign-up only when sign-up is on", () => {
    const { unmount } = render(<AuthProvider><SignIn /></AuthProvider>);
    expect(screen.queryByRole("link", { name: /create one/i })).not.toBeNull();
    unmount();

    render(<AuthProvider disableSignUp><SignIn /></AuthProvider>);
    expect(screen.queryByRole("link", { name: /create one/i })).toBeNull();
    expect(screen.queryByRole("link", { name: /forgot/i })).not.toBeNull();
  });

  test("the sign-up form renders nothing and the sign-up page is a 404", () => {
    const { container } = render(<AuthProvider disableSignUp><SignUp /></AuthProvider>);
    expect(container.innerHTML).toBe("");
    expect(() => render(<AuthProvider disableSignUp><SignUpPage /></AuthProvider>)).toThrow("404");
  });
});

describe("disablePasswordReset", () => {
  test("the sign-in form has no forgot-password link", () => {
    render(<AuthProvider disablePasswordReset><SignIn /></AuthProvider>);
    expect(screen.queryByRole("link", { name: /forgot/i })).toBeNull();
    expect(screen.queryByRole("link", { name: /create one/i })).not.toBeNull();
  });

  test("the forgot-password and reset-password pages are a 404", () => {
    for (const Page of [ForgotPasswordPage, ResetPasswordPage]) {
      expect(() => render(<AuthProvider disablePasswordReset><Page /></AuthProvider>)).toThrow("404");
    }
  });
});

describe("AuthProvider baseURL", () => {
  test.each([
    [undefined, {}],
    ["/api/auth", { basePath: "/api/auth" }],
    ["https://app.example", { baseURL: "https://app.example" }],
  ])("%p becomes %p", (baseURL, options) => {
    createAuthClient.mockClear();
    render(<AuthProvider baseURL={baseURL}>x</AuthProvider>);
    expect(createAuthClient.mock.calls).toEqual([[options]]);
  });
});

describe("UserButton sign-out", () => {
  async function clickSignOut(props: React.ComponentProps<typeof UserButton> = {}) {
    push.mockClear();
    refresh.mockClear();
    render(<AuthProvider><UserButton {...props} /></AuthProvider>);
    fireEvent.click(screen.getByRole("button"));
    fireEvent.click(screen.getByRole("menuitem", { name: /sign out/i }));
    await waitFor(() => expect(signOut).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  test("goes to /sign-in and drops cached pages", async () => {
    await clickSignOut();
    expect(push.mock.calls).toEqual([["/sign-in"]]);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  test("goes to afterSignOutUrl when it is set", async () => {
    await clickSignOut({ afterSignOutUrl: "/goodbye" });
    expect(push.mock.calls).toEqual([["/goodbye"]]);
  });

  test("onSignOut replaces the redirect", async () => {
    const onSignOut = mock(() => {});
    await clickSignOut({ onSignOut });
    expect(onSignOut).toHaveBeenCalledTimes(1);
    expect(push).not.toHaveBeenCalled();
  });

  test.each([
    ["answers with an error", () => signOut.mockResolvedValueOnce({ data: null as never, error: { status: 500 } })],
    ["cannot be reached", () => signOut.mockRejectedValueOnce(new Error("Failed to fetch"))],
  ])("says so and stays on the page when the server %s", async (_label, failOnce) => {
    failOnce();
    const onSignOut = mock(() => {});
    await clickSignOut({ onSignOut });
    expect((await screen.findByRole("alert")).textContent).toMatch(/could not sign out/i);
    expect(push).not.toHaveBeenCalled();
    expect(onSignOut).not.toHaveBeenCalled();
  });
});
