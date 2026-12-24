# Changelog

All notable changes to `@context-kit/auth-ui` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/), and this project adheres to [Semantic Versioning](https://semver.org/).

## [0.2.0] - 2026-12-24

### Breaking

- Needs `@context-kit/auth` 0.3.0 or later
- `SignIn` and `SignUp` no longer pass `callbackURL` to `signIn.email()` and `signUp.email()`. Better Auth rejects some valid paths there, such as `/orders?ids=1,2`, and the form showed that as a wrong password
- `UserButton` goes to `/sign-in` after signing out, unless you pass `onSignOut`. Set another path with `afterSignOutUrl`

### Added

- `disableSignUp` and `disablePasswordReset` props on `AuthProvider`. They remove the links from the sign-in form and make the pages a 404
- `--no-sign-up` and `--no-password-reset` options for `auth-ui init`
- After signing in, the user goes to the `?callbackUrl=` that the auth middleware sets, if it is a path on the same site
- Separate messages for too many attempts and for server errors in the sign-in form

### Changed

- `baseURL` on `AuthProvider` is optional and accepts a path. Before, the documented `baseURL="/api/auth"` threw "Invalid base URL"
- `zod` is `^4.6.6` (was `^3.24.4`), and the unused `lucide-react` dependency is gone
- `auth-ui init` writes files without semicolons, which is context-kit's format
- `react-dom` is a declared peer dependency
- `@context-kit/auth` is marked optional in `peerDependenciesMeta`, so that Bun installs the tarballs without looking it up on npm. It is still required

### Fixed

- The components can be imported from a Server Component. The build dropped the `"use client"` directive, so every page that `auth-ui init` wrote failed to render
- `auth-ui init` wrote profile pages that imported components the package does not export
- `ForgotPassword` calls `requestPasswordReset()`. Better Auth has no `forgetPassword()` endpoint anymore, so the form reported success and sent nothing
- If signing out fails, `UserButton` keeps its menu open and says so. Before, it closed the menu and called `onSignOut` although the session was still active
- If a form is submitted before JavaScript has loaded, the browser sends it with POST, so the password does not end up in the URL

## [0.1.0] - 2026-02-21

### Added

- AuthProvider context component with Better Auth client integration
- `useAuth` and `useSession` hooks for accessing auth state
- Authentication form components: SignIn, SignUp, ForgotPassword, ResetPassword
- Account management components: UserProfile, ChangePassword, SessionManagement
- UserButton component with avatar dropdown menu and sign-out action
- AuthGuard component for protecting routes with automatic redirect
- AuthRouter catch-all route component with configurable path mapping
- Pre-built page wrapper components with centered layout (SignInPage, SignUpPage, etc.)
- SocialButton component with built-in provider icons (Google, GitHub, Apple, Microsoft, Discord, Facebook, Twitter)
- UI primitives based on Radix UI: Button, Input, Label, Card, Avatar, Dialog, DropdownMenu, Form
- CLI scaffolding tool (`npx @context-kit/auth-ui init`) for generating route files
- CLI options: `--path` for route groups, `--providers` for OAuth, `--force` to overwrite
- TypeScript type exports: AuthUIContextValue, AuthClient, SessionData
- Tree-shakeable ESM bundle with three entry points: main, client, cli
- Zod-based form validation schemas
- Tailwind CSS styling with class-variance-authority and tailwind-merge
- 528 tests across 16 test files
