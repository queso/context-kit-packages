# Auto-merge rules: context-kit-packages

An automated merge check reads this file from the base branch of each pull request opened by an
agent. It runs in shadow mode: it reports "would merge" or "would hand it to a maintainer" and
merges nothing.

A merge to main publishes nothing. It runs CI again on main. A package is released only when a
maintainer pushes a `<package>-v<version>` tag or starts the `Release` workflow by hand (see
`docs/releasing.md`), so there is a manual step between a merge and anyone who installs a package.

## What "would merge" requires

- Every check in `required_checks` concluded `success` on the PR head. All of them run on every PR
  to main. `neutral` and `skipped` do not count as success.
- At most 200 changed lines and 8 files.
- Every file is in `allow_paths` and none is in `deny_paths`. `.github/**` and agent instruction
  files are always denied.
- No dependency change, no test deleted, skipped or loosened, no assertion line edited, no route
  handler or server action added or changed, and a `Refs #n` to an issue labelled `agent`.

The `auth` and `billing` packages always go to a maintainer. In `auth-ui`, only the UI primitives
and icons can pass, because the other components carry sign-in, session and redirect behaviour. In
`error-tracker`, only the browser side can pass.

`Billing against Stripe sandbox` is left out because it is skipped unless a repository variable is
set. `Build tarball` is left out because it runs only on PRs that change the release files.
`Install in context-kit (Postgres)` clones the starter's main branch, so it can fail for a reason
outside the PR. The PR then goes to a maintainer.

How the check reads a diff: a test file is one under `__tests__/`, `test/` or `tests/`, or one named
`*.test.*` or `*.spec.*`. An assertion line contains `expect`, `assert` or a matcher such as
`.toBe`. The route rule matches single added and removed lines in every file of the PR. Neither rule
sees a change inside a handler body or an expected value on a line of its own. No route handler is
in `allow_paths`, and the allowed tests are only those of the allowed code.

```yaml
max_changed_lines: 200  # small enough to read in one sitting
max_changed_files: 8  # keeps a verdict to one focused change
required_checks:
  - "Typecheck, Build & Test"  # build, typecheck and tests for every package
  - "Package tests (Postgres)"  # auth, error-tracker and billing tests against Postgres
  - "Pack & install check"  # packs each package, installs the tarball and imports every export
  - "Install in context-kit (Postgres)"  # installs auth and auth-ui in a starter app and signs in
  - "Install billing in a Next.js app (Postgres)"  # installs billing in an app, migrates and builds
  - "OKtoMerge / Review"  # review check; passes only when it concludes success
allow_paths:
  - "packages/error-tracker/src/{console-patch,init,reporter,types}.ts"  # browser reporter
  - "packages/error-tracker/src/error-boundary.tsx"  # React error boundary
  - "packages/error-tracker/src/__tests__/{console-patch,init,reporter,types}.test.ts"  # their tests
  - "packages/error-tracker/src/__tests__/error-boundary.test.tsx"  # its test
  - "packages/auth-ui/src/components/{ui,icons}/**"  # buttons, inputs, dialogs and provider icons
  - "packages/auth-ui/src/__tests__/{ui-primitives,social-icons}.test.tsx"  # their tests
  - "packages/{auth-ui,error-tracker}/{README,CHANGELOG}.md"  # package docs
  - "packages/error-tracker/docs/**"  # package docs
  - "docs/**"  # repo docs, except the release steps below
  - "README.md"  # root readme
deny_paths:
  - ".github/**"  # CI and release workflows; the check also denies these on its own
  - "packages/auth/**"  # authentication, sessions and user creation
  - "packages/billing/**"  # checkout, subscriptions, usage and Stripe webhooks
  - "packages/*/src/schema/**"  # tables that become migrations in every app that installs them
  - "packages/error-tracker/src/server/**"  # ingestion, API auth, redaction and storage
  - "packages/error-tracker/src/{server,factory,cli}.ts"  # server entry points and database access
  - "packages/*/package.json"  # version, exports and peer dependencies
  - "packages/*/tsup.config.ts"  # what the published build contains
  - "scripts/**"  # the pack and install checks that CI relies on
  - "e2e/**"  # the apps those checks install into
  - "docs/releasing.md"  # release steps
  - "**/.env*"  # environment files and secrets
  - "**/CLAUDE*.md"  # agent instructions
  - "**/AGENTS*.md"  # nested agent instructions
  - "**/.claude/**"  # agent settings at any depth
  - "AUTO_MERGE.md"  # a PR must not loosen the rules it is judged by
deny_kinds:
  - new_or_bumped_dependency  # any package.json or lockfile change
  - test_deleted_skipped_or_loosened  # deleted test, added skip/only, or fewer assertion lines
  - expected_value_edited  # a removed or edited assertion line in a test file
  # new or changed route handler or server action:
  - route_action_added_or_changed  # diff matches export ((async )?function|const) (GET|POST|PUT|PATCH|DELETE)\b|export (const )?\{[^}]*\b(GET|POST|PUT|PATCH|DELETE)\b|['"]use server['"]
  - missing_issue_reference  # PR body must say Refs #n to an issue labelled agent
```
