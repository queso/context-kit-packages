"use client";

import * as React from "react";
import { createAuthClient } from "@context-kit/auth/client";
import type { AuthClient, AuthUIContextValue } from "../types";

const AuthUIContext = React.createContext<AuthUIContextValue | null>(null);

export type AuthProviderProps = {
  /**
   * Where the auth routes are. Omit it when they are at `/api/auth` on the
   * same origin. Accepts a path (`/auth`) or an absolute URL.
   */
  baseURL?: string;
  /**
   * Set this when the server has `createAuth({ disableSignUp: true })`. The
   * sign-in form then has no sign-up link, and the sign-up page is a 404.
   */
  disableSignUp?: boolean;
  /**
   * Set this when the server has no `sendResetPasswordEmail`. The sign-in form
   * then has no "Forgot your password?" link, and the forgot-password and
   * reset-password pages are a 404.
   */
  disablePasswordReset?: boolean;
  children: React.ReactNode;
};

/** Better Auth only takes an absolute `baseURL`; a path goes in `basePath`. */
function clientOptions(baseURL: string | undefined) {
  if (!baseURL) return {};
  return baseURL.startsWith("/") ? { basePath: baseURL } : { baseURL };
}

export function AuthProvider({
  baseURL,
  disableSignUp = false,
  disablePasswordReset = false,
  children,
}: AuthProviderProps) {
  const client = React.useMemo(
    () => createAuthClient(clientOptions(baseURL)) as unknown as AuthClient,
    [baseURL]
  );
  const value = React.useMemo(
    () => ({ client, disableSignUp, disablePasswordReset }),
    [client, disableSignUp, disablePasswordReset]
  );

  return <AuthUIContext.Provider value={value}>{children}</AuthUIContext.Provider>;
}
AuthProvider.displayName = "AuthProvider";

export function useAuthContext(): AuthUIContextValue {
  const ctx = React.useContext(AuthUIContext);
  if (!ctx) {
    throw new Error(
      "useAuthContext must be used within an <AuthProvider>. " +
        "Wrap your app with <AuthProvider>."
    );
  }
  return ctx;
}
