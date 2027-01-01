# Releasing a package

Each package is released on its own. A release is a GitHub release whose tag is `<package>-v<version>`, for example `auth-v0.3.0`, with the package's tarball attached. Consumers install the tarball by URL:

```bash
bun add https://github.com/queso/context-kit-packages/releases/download/auth-v0.3.0/context-kit-auth-0.3.0.tgz
```

Nothing is published to npm. The workflow is `.github/workflows/release.yml`, and it uses only the repository's own `GITHUB_TOKEN` with `contents: write`.

## Cutting a release

`<package>` below is the directory name under `packages/` (`auth`, `auth-ui`, `billing`, `error-tracker`, `feature-flags`, `shopify`), and `<version>` is the new version.

1. On a branch, set `version` in `packages/<package>/package.json` to `<version>`.
2. In `packages/<package>/CHANGELOG.md`, rename `## [Unreleased]` to `## [<version>] - <YYYY-MM-DD>`, or add that section. The workflow uses the section's text as the release notes and fails if the section is missing or empty.
3. In `packages/<package>/README.md`, change the version in the install URL in both places: the tag (`<package>-v<version>`) and the file name (`context-kit-<package>-<version>.tgz`). The auth-ui README's install command also has the auth URL, so change it there too when the auth version changes. The pack check in CI fails until these URLs match the versions in `package.json`. A package that has never been released has `<version>` in its URL instead. Replace that, and the sentence above it that says the release is pending, before its first release: the release build fails while it is there.
4. Run the pack check locally:

   ```bash
   bun install
   bun run build
   bun run pack-check
   ```

   For auth and auth-ui, also run the consumer check, which needs Google Chrome and a Postgres server:

   ```bash
   DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres bun run consumer-check
   ```

   For billing, run its own consumer check, which needs a Postgres server and Node:

   ```bash
   DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres bun run consumer-check:billing
   ```

5. Open a pull request and merge it once CI is green.
6. Optional: run a dry run from the Actions tab. Open **Release**, choose **Run workflow** on `main`, enter the tag `<package>-v<version>`, and leave **dry_run** checked. The run builds, tests and packs the package, uploads the tarball as the `release-<package>-v<version>` workflow artifact, and creates no release. The job summary shows the install line and the tarball's sha512.
7. If you are releasing both auth and auth-ui, do auth first and wait until its release exists. The auth-ui install command downloads the auth tarball.
8. Tag the merge commit on `main` and push the tag. The workflow refuses a tag whose commit is not on `main`:

   ```bash
   git switch main && git pull
   git tag <package>-v<version>
   git push origin <package>-v<version>
   ```

9. The tag push starts the Release workflow. The `build` job checks that the tag's version matches `package.json` and that the tagged commit is an ancestor of `origin/main`, extracts the changelog section, runs install with a frozen lockfile, the build, the package's typecheck and tests, and the pack check. The `publish` job then creates the GitHub release with the tarball attached and the changelog section as its notes. A version with a suffix, such as `0.3.0-rc.1`, is marked as a prerelease.
10. Open the run's summary to get the install line and the sha512, and check that the release page lists the `.tgz` file.

## When a run fails

- **Version mismatch.** The tag and `package.json` disagree. Delete the tag (`git push origin :refs/tags/<tag>` and `git tag -d <tag>`), fix the version on `main`, and tag again.
- **The tagged commit is not on `main`.** Delete the tag as above, merge the commit through a pull request, and tag the merge commit.
- **A failure before the publish job.** No release exists yet. Fix the problem on `main`, then delete and re-push the tag as above.
- **The publish job failed after the build passed.** Re-run the failed job from the Actions tab, or run the workflow manually with **Use workflow from** set to the tag and **dry_run** unchecked. A non-dry manual run fails unless it runs on the tag itself, so it always builds the tagged commit.

## What the pack check covers

`scripts/pack-check.ts` runs in CI on every pull request and again in the release build. For each package it:

- packs the package with `bun pm pack` and checks that the tarball contains `dist/`, `package.json`, `README.md`, `CHANGELOG.md` and `LICENSE`, and nothing else
- checks that the packed `package.json` has no `workspace:` ranges and that every `exports` and `bin` target is in the tarball
- checks that the README's install URLs match the versions of the package and of any `@context-kit/*` package it needs, or that it shows `<version>` for a package without a release
- installs the tarball into an empty project with `bun add`, plus every declared peer dependency, with sibling `@context-kit/*` packages installed from their own tarballs. A sibling peer has to be marked optional in `peerDependenciesMeta` until the packages are on npm, because Bun looks up a required peer on the registry and fails when it is not there
- imports every entry in the `exports` map with Bun and with Node. Plain Node cannot resolve bare `next/headers`, `next/server` or `next/navigation` imports because `next` has no exports map, so that one Node failure is reported as a warning; a Next.js app resolves those imports when it bundles
- typechecks an import of every entry with TypeScript 7 and `skipLibCheck: false`. It fails on errors in the package's own `.d.ts` files and only reports errors in other packages' `.d.ts` files, such as drizzle-orm's.

## What the consumer check covers

`scripts/consumer-check.ts` runs in CI on every pull request. It packs auth and auth-ui, installs both tarballs into a fresh clone of context-kit's `main`, and applies the steps from the two READMEs. It then generates and applies the migration, creates the first user with `context-kit-auth create-user`, typechecks and builds the app, serves it with Node, and signs in and out with Chrome. It fails if a README no longer contains a step it applies, or if a file it edits has changed in context-kit. A failure can therefore come from a change in context-kit rather than from the pull request. Set `CONTEXT_KIT_REF` to a branch or tag to test against another version.

The files it adds to the app are in `e2e/context-kit`. The `consumer-check` workflow artifact has screenshots of the sign-in page and the server log.

`scripts/consumer-check-billing.ts` does the same for billing with the app in `e2e/billing-app`, which has the versions and layout of the first app to use it: Next.js 16.4.6, TypeScript 7.0, drizzle-orm 0.45.3 and one `db/schema.ts`. The adoption guide in the billing README shows the app's files, and the check fails when they differ, so change both together. It installs the tarball, checks that one copy of drizzle-orm is installed, generates and applies the migration, builds and typechecks the app without any Stripe variables, and posts a forged and a signed webhook event to the running app. It never calls Stripe.

## Tests in the release build

The release build runs the package's tests without a Postgres service, so the Postgres round-trip tests skip there. They run on every pull request in CI's `test-postgres` job.
