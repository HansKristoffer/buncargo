# Secrets

`src/core/secrets/` fetches each Infisical folder once per process, the way `hanzio/secrets` does,
with the same defaults (EU `siteUrl`). It is ported rather than depended on because hanzio's
public loader returns only named keys; sharing code needs hanzio to export an all-keys fetch and
take buncargo's machine-wide CLI lock.

- `scope.ts` is pure: scope resolution, merging, `required` keys and the `only`/`exclude` globs.
  One walk, `resolveLayers`, decides which layers a scope input reads; `resolveScopes` and
  `applySecretDefaults` both use it. `project-config.ts` holds the `<root>/.infisical.json` I/O so
  `scope.ts` stays pure.
- Profile `secrets` apply in `config/resolve.ts` before `applySecretDefaults`, so apps inherit the
  profile's environment or opt-out. An app declaring its own `path` keeps a layered profile's
  extra overlay scopes.
- `app-secrets.ts` applies layers in declared order, later over earlier.

**Never log a value, and never echo the CLI's output or a response body in an error.** There is
deliberately no command that prints a value: agents run these commands, and production
credentials must stay out of their context. `secrets ls` prints key names, `secrets check` key
counts. A failure warns once and continues, except a login error (below).

## Fetching

- `shared-request.ts` caches successful requests and gives each caller its own cancellation and
  timeout; the last waiter cancels and drains the work before rejecting.
- The CLI session token is cached per site, a universal-auth token per site and identity, both
  cleared by `clearScopeSecretsCache`: N scopes cost one sign-in and N lists. `only`/`exclude`
  apply after the cache, so scopes differing only in them share a fetch. A failed `user get token`
  is not cached. Per-request HTTP calls time out at 10 s (`REQUEST_TIMEOUT_MS`).
  A token Infisical answers 401 to is refreshed once across concurrent callers; if the refreshed
  token equals the refused one, the redundant 2nd HTTP retry is skipped, the `(siteUrl, tokenHash)`
  pair is negative-cached for the run, and CLI session refusals raise
  `InfisicalLoginError` (so `stopsTheRun` stops startup and `secrets check` exits 2). A token
  exchanged for an organization (below) expires on its own, under a session that still holds, so it
  is exchanged again before the session counts as refused.
- The Infisical CLI is only asked for `infisical user get token`, under a `withFileLock` on
  `~/.buncargo/infisical-cli`, because concurrent Infisical CLI processes hang. When
  `organizationId` differs from the token's claim, the token is exchanged with
  `select-organization` and kept in memory, so the CLI's own session is never switched.
- `user get token` must never become an interactive login: with an expired session the CLI starts
  a browser login and waits for a person forever. So its stdin is closed, its output is matched
  (never kept) against the login flow's wording, which kills it at once, and it gets
  `CLI_TIMEOUT_MS` (2 s) once it holds the lock (the lock wait is not counted: worktrees queue
  there). Each of those, and a failed or empty answer, is an `InfisicalLoginError` whose fix is
  `infisical login --domain=<siteUrl>`.
- A timeout or non-zero exit cannot tell an expired session from no network, and login advice
  cannot help offline. So, after releasing the lock, those two probe `siteUrl` once without
  credentials (any HTTP answer counts): unreachable becomes a plain `SecretsError` that warns and
  continues, and stays so for 30 s so later fetches fail at once. Only a printed login prompt, an
  empty answer or a reachable site stays a login error.
- A 403 is never a login problem. A CLI session is scoped to one organization while a login can
  span several, and Infisical has no call that names a project's organization without access to
  it. So a scope without `organizationId` that gets a 403 lists the login's organizations
  (`GET /api/v1/organization`), exchanges the session for each other one in turn and retries; the
  first that answers is remembered per site and project (`owningOrganizations`). An organization
  refusing the exchange (MFA, SSO enforcement) is skipped and named. A scope that names
  `organizationId`, a machine identity, or a login with one organization keeps the plain 403 naming
  the project and the token's organization. When every organization refuses, the error keeps the
  session's own 403 (it may be a path permission inside the right organization) and lists those
  tried.
- An `InfisicalLoginError` (`INFISICAL_AUTH_EXPIRED`) stops the run instead of warning
  (`stopsTheRun`), in CI and non-TTY shells too, so expired auth fails fast rather than letting
  apps' own loaders spawn a hanging browser login. Only a shell exporting its own Infisical token
  (`INFISICAL_TOKEN` / `INFISICAL_UNIVERSAL_AUTH_ACCESS_TOKEN`), which apps' loaders use, keeps
  warning. `setup`'s Infisical fix throws it instead of running `infisical login` without a
  terminal or in CI. `loadAppSecrets` and `resolveSecrets` rethrow it.
- `preflightStartSecrets` (`environment/prefetch-secrets.ts`) awaits every scope's fetch, so expired
  auth or a missing `required` key stops the run before its claim and first container. `start()`
  does so before the port block too; `dev` starts it right after the selection, overlaps the checks,
  preflight and port allocation, and awaits it before named hosts (before removing a stack under
  `--replace-stale`, which no retry undoes). If boot fails after containers started,
  `teardownFailedBoot` removes those containers, never a volume or another live run's services.
- `toCliError` turns any `SecretsError` into its message and `Fix:` line, which is why `errors.ts`
  imports nothing.
- Secrets are listed over HTTP (v4, imports beneath the folder's own values). A universal-auth
  identity (`infisicalMachineCredentials` in `runtime-flags.ts`, else the identity file) replaces
  the CLI for apps and commands alike.

## Where they go

- `loadAppSecrets` prints one line per scope per process naming the keys it injects, because a key
  added to the shared environment reaches every checkout on its next start (a mail key can make
  every local sign-up send real mail) and nothing else shows it. When the injected environment is
  not `dev` and matches the shell's `SECRETS_ENV`, the line is a warning. The default environment
  cannot come from the config's computed `env`: scopes resolve before the claim, and the overlay
  needs ports.
- `process/dev-servers.ts` injects app scopes in `startDevServers`, the one function both spawn
  paths reach, and refuses to spawn when a `secrets.required` key is missing everywhere.
  `server-session.ts` runs the same check first (`loadStartSecrets`), so the refusal comes before a
  production build or `beforeServers`. `secrets ls` judges with the same `missingKeys` over the same
  layers, computed env included, so it never disagrees with `dev`.
- `resolveSecrets` (`environment/env-vars.ts`) gives `exec` (and so migrations, hooks and tasks),
  the seed and prisma their scope: explicit, else the app's, else the config-level one, always
  beneath `process.env` and the computed env.
- Startup prefetch: [environment](./environment.md#secrets-prefetch).
- `fake-infisical.testing.ts` is the HTTP server and CLI the tests run against (`*.testing.ts` is
  excluded from the package).
