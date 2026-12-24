export { createAuth } from "./create-auth";
export { toNextJsHandler } from "./handler";
export { createUser } from "./create-user";
export { getSession, getUser, requireSession, requireUser } from "./session";

export type {
  AuthConfig,
  AuthDialect,
  AuthInstance,
  CreateUserInput,
  MiddlewareConfig,
  MiddlewareInit,
  RequireSessionOptions,
  SessionData,
  PasswordRules,
  // Better Auth re-exports
  BetterAuthPlugin,
  SocialProviders,
  User,
  Session,
} from "./types";
