# @context-kit/auth-ui

Pre-built authentication UI components for Next.js App Router, powered by [Better Auth](https://www.better-auth.com/) via `@context-kit/auth`.

## Installation

```bash
bun add https://github.com/queso/context-kit-packages/releases/download/auth-v0.3.0/context-kit-auth-0.3.0.tgz \
  https://github.com/queso/context-kit-packages/releases/download/auth-ui-v0.2.0/context-kit-auth-ui-0.2.0.tgz
```

Each release attaches a tarball to a [GitHub release](https://github.com/queso/context-kit-packages/releases). The packages are not on npm yet, so `bun add @context-kit/auth-ui` does not work. To install a different version, change both version numbers in each URL.

### Peer Dependencies

- `react` >= 18
- `next` >= 14
- `react-dom` >= 18
- `@context-kit/auth` >= 0.3.0. It is required. `package.json` marks it optional only because Bun would otherwise look it up on npm, where it does not exist yet, and fail the install.

## Quick Start

Set up [`@context-kit/auth`](https://github.com/queso/context-kit-packages/tree/main/packages/auth#quick-start) first: the auth instance, the route handler and the schema. The steps below are for an app made from [context-kit](https://github.com/queso/context-kit), which has Tailwind CSS v4 and shadcn/ui.

### 1. Add the AuthProvider

In `app/layout.tsx`, import the provider and wrap the children:

```tsx
import { AuthProvider } from "@context-kit/auth-ui/client"
```

```tsx
<Providers>
  <AuthProvider disableSignUp disablePasswordReset>
    {children}
  </AuthProvider>
</Providers>
```

| Prop | Default | Description |
|------|---------|-------------|
| `baseURL` | `/api/auth` on the same origin | Where the auth routes are, as a path or an absolute URL |
| `disableSignUp` | `false` | Set it when the server has `createAuth({ disableSignUp: true })`. The sign-in form has no sign-up link, `SignUp` renders nothing, and `SignUpPage` is a 404 |
| `disablePasswordReset` | `false` | Set it when the server has no `sendResetPasswordEmail`. The sign-in form has no "Forgot your password?" link, and `ForgotPasswordPage` and `ResetPasswordPage` are a 404 |

`disableSignUp` here only changes what is shown. The option on `createAuth` is what makes the server refuse.

### 2. Let Tailwind see the package

Tailwind v4 skips `node_modules`. Add this below the imports in `app/globals.css`:

```css
@source "../node_modules/@context-kit/auth-ui/dist";
```

Without it, any class that your own code does not also use has no CSS, and the form is partly unstyled.

### 3. Allow Next.js's inline scripts

context-kit's Content Security Policy is `script-src 'self'`. Next.js puts inline scripts in every page, the browser blocks them, and no client component on the page works, including the sign-in form ([context-kit#12](https://github.com/queso/context-kit/issues/12)). Until that is fixed there, the policy has to allow them. Pick one:

- A [nonce per request](https://nextjs.org/docs/app/guides/content-security-policy) keeps the policy strict. Every page then renders dynamically.
- `'unsafe-inline'` is a smaller change, and it removes most of the policy's protection against injected scripts. Treat it as temporary.

For `'unsafe-inline'`, change `scriptSrc` in `lib/security-headers.ts`:

```ts
// Temporary, until https://github.com/queso/context-kit/issues/12 is fixed.
const scriptSrc =
  env === "development"
    ? "script-src 'self' 'unsafe-inline' 'unsafe-eval'"
    : "script-src 'self' 'unsafe-inline'"
```

Two tests in `lib/__tests__/security-headers.test.ts` assert the old value and need the same change.

### 4. Scaffold the auth pages

```bash
bun run auth-ui init --no-sign-up --no-password-reset
```

This writes `sign-in`, `profile`, `profile/password` and `profile/sessions` under `app/`. Without the two flags it also writes `sign-up`, `forgot-password` and `reset-password`. Each file is one line, for example `app/sign-in/page.tsx`:

```tsx
export { SignInPage as default } from "@context-kit/auth-ui"
```

After signing in, the user goes to the path in the page's `?callbackUrl=`, which the auth middleware sets. Only paths on the same site are followed. If the parameter is missing, the user goes to the `callbackUrl` prop (default `/`):

```tsx
import { SignInPage } from "@context-kit/auth-ui"

export default function Page() {
  return <SignInPage callbackUrl="/dashboard" />
}
```

### 5. Add a way to sign out

`UserButton` shows the signed-in user and a menu with a sign-out item. It renders nothing when signed out. The menu opens to the left, so put it at the right edge of your header:

```tsx
import { UserButton } from "@context-kit/auth-ui"

<header className="flex justify-end p-4">
  <UserButton />
</header>
```

It goes to `/sign-in` after signing out. Change that with `afterSignOutUrl`, or pass `onSignOut` from a client component to handle it yourself.

### Alternative: one catch-all route

Instead of a file per page, `AuthRouter` serves all of them from `app/[...authPath]/page.tsx`. Your own routes take precedence over it, but it also catches every unknown URL and shows its own "Page not found" with status 200, so prefer the separate files in an app with other pages:

```tsx
import { AuthRouter } from "@context-kit/auth-ui"

export default async function AuthPage({ params }: { params: Promise<{ authPath: string[] }> }) {
  return <AuthRouter params={await params} />
}
```

Default path mapping:

| Path | Component |
|------|-----------|
| `/sign-in` | SignIn |
| `/sign-up` | SignUp |
| `/forgot-password` | ForgotPassword |
| `/reset-password` | ResetPassword |
| `/profile` | UserProfile |
| `/profile/password` | ChangePassword |
| `/profile/sessions` | SessionManagement |

## Components

### Authentication Forms

| Component | Description |
|-----------|-------------|
| `SignIn` | Email/password sign-in with optional social OAuth buttons |
| `SignUp` | Registration form with email, name, and password |
| `ForgotPassword` | Request a password reset email |
| `ResetPassword` | Set a new password from a reset link |

### Account Management

| Component | Description |
|-----------|-------------|
| `UserProfile` | Edit name and email |
| `ChangePassword` | Update current password |
| `SessionManagement` | View active sessions, revoke sessions |

### Utility Components

| Component | Description |
|-----------|-------------|
| `UserButton` | Avatar dropdown with profile link and sign-out. Props: `profileUrl`, `afterSignOutUrl`, `onSignOut` |
| `AuthGuard` | Wraps protected content; redirects unauthenticated users |
| `SocialButton` | OAuth sign-in button with provider icon |
| `AuthRouter` | Catch-all route that maps paths to page components |

### Page Components

Pre-wrapped versions of each form in a centered layout. Useful for standalone pages:

`SignInPage`, `SignUpPage`, `ForgotPasswordPage`, `ResetPasswordPage`, `UserProfilePage`, `ChangePasswordPage`, `SessionManagementPage`

### Hooks

| Hook | Description |
|------|-------------|
| `useAuth()` | Returns the Better Auth client instance |
| `useSession()` | Returns `{ data, isPending, error }` for the current session |

Import hooks from the client entry point:

```tsx
import { useAuth, useSession } from "@context-kit/auth-ui/client"
```

## Social OAuth Providers

Pass a `providers` array to `SignIn` or `SignUp` to show social login buttons:

```tsx
<SignIn providers={["google", "github", "apple"]} />
```

Supported providers with built-in icons: Google, GitHub, Apple, Microsoft, Discord, Facebook, Twitter.

## Styling

Components use [Tailwind CSS](https://tailwindcss.com/) utility classes and take their colors from shadcn/ui CSS variables (`--primary`, `--border`, `--destructive`, etc.), so they follow your theme and its `.dark` variant. Tailwind has to scan the package: see [step 2](#2-let-tailwind-see-the-package). Each component accepts `className` and `classNames` props for targeted overrides.

## CLI Reference

```
bun run auth-ui init [options]

Options:
  --path <group>       Route group path (e.g. "(auth)")
  --providers <list>   Comma-separated OAuth providers (e.g. "google,github")
  --no-sign-up         Skip the sign-up page
  --no-password-reset  Skip the forgot-password and reset-password pages
  --force              Overwrite existing files
  --help, -h           Show help
```

## Entry Points

| Import Path | Contents |
|-------------|----------|
| `@context-kit/auth-ui` | All components, pages, types |
| `@context-kit/auth-ui/client` | AuthProvider, useAuth, useSession |
| `@context-kit/auth-ui/cli` | CLI scaffold function (programmatic use) |

## License

MIT
