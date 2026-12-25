# Environment and preparation

`createDevEnvironment()` lives in `src/environment/`. It applies integrations (again for a profile
that overrides `integrations`, `mergeProfileIntegrations`), then `resolveConfig` composes the
requested or `default` profile's `env`, `secrets`, `links`, `egressGuard`, `requireLocalHttps`, `tasks` and active apps
before `applySecretDefaults`. A named profile replaces `default`; it never layers on it.

`context.ts` resolves identity, ports and URLs once into a `DevEnvContext` that holds only the
resolved services and apps; `env-vars.ts`, `lifecycle.ts`, `servers.ts` and `run-claim.ts` build
on it, and `create-dev-environment.ts` only composes them. Extract a concern into a focused module
(logging, seeding) rather than growing the composition.

- `ctx.links` resolves live from `runs.json` and `.buncargo/links.json`; `env-vars.ts` reads it once
  per build call, so one environment never mixes two snapshots.
- `node: "project"`'s `bin` goes first on `PATH` in `buildEnvVars`, so apps, tasks, `exec`, the seed
  and generated files all get it. `buildEnvFingerprint` drops `PATH`, which is machine-specific.
- `egressGuard` proxy variables go into guarded apps, and into guarded tasks beneath the task's own
  values (`buildTaskEnv`).
- `exportedEnv` (what other checkouts may read) comes from `exportableSharedEnv`: never `.env`
  passthroughs, `buncargo env set` overrides, Infisical secrets or `secret: true` captures.
- `pipeline.ts` arms `watchLinks` before `onReady`, so link reloads (`restartOn: ["links.<alias>"]`,
  `generatedFiles` re-renders) catch a companion that starts fast.

`context.ts` builds every environment from `resolveCheckoutView` and `sharedEnv`
(`core/checkout-view.ts`), which `getEnvVar` also answers from, so `getEnvVar` can never drift
into a second copy missing captures, `BUNCARGO_WORKSPACE_ID` or the CA path. `getEnvVar` memoises
the view per config object, keyed by root and `process.env`, and reads live state (named URLs,
captures) on every call. The context never shares that memo: an environment built after an
allocation must read the new block. `prepareStartAsync` validates the selected services once, then
allocates with a port lookup. Only successful allocation publishes the selection and updates the
existing port maps. What `start()` leaves to the CLI is in
[what only `buncargo dev` does](./overview.md#what-only-buncargo-dev-does).

## One pipeline

`start()` and `buncargo dev` are the same three phases, so claims, leases, app rows, hooks and the
seed decision cannot drift between them (a parity test in `run-cli.test.ts` compares the two).

- `prepare()` (`lifecycle.ts`) claims the run, prepares services and returns a `Prepared`,
  including the seed's place: run, overlapping the apps, after prerequisite apps, or left out. When
  no synchronous pre-app seed blocks apps (no seed configured, `seed.beforeApps === false`, or a
  service-free `seed.afterApps`), no runtime-assigned services or user `beforeServers` hook apply,
  and at least one startable app declares no `requiredServices`, `prepare()` syncs dotenv and
  generated files first and starts containers + migrations + `afterContainersReady` (plus any
  `afterPreparation` late services) in the background as `Prepared.servicesReady`, so service-free
  apps spawn immediately while service-requiring apps, seeds and `onReady` wait on it. When every
  migration explicitly declares Compose `requiredServices` forming a proper subset of
  `earlyServices` (and no `beforeMigrations` hook or runtime-assigned ports apply), `ensureSubset`
  notifies `onServiceReady` per container so migrations start as soon as their required services
  pass readiness instead of waiting for slower sibling containers. Integration
  per-app setup (`BuncargoIntegration.beforeApp`, e.g. Firebase's `functionsBuild` and
  `functionsEnv`) runs inside each app's own DAG node in `startPhase` alongside per-app `prebuild`,
  so it neither blocks sibling apps nor disables container/app overlap. Early exits and `stop()`
  cancel and drain `servicesReady`.
- `claimApps()` and `spawn()` (`pipeline.ts`) take leases through a `LeasePolicy` (the library's
  never asks; `dev`'s asks or takes over), publish rows, then run the session with the
  environment's hooks, health, captures and app-only watchdog.
- The CLI reaches the phases through `internalsOf(env)` (`internals.ts`), kept off
  `DevEnvironment`, and adds only terminal concerns between them: classification, takeover,
  prompts, banner, output sink.
- Which steps a selection gets is `planPreparation` (`plan-preparation.ts`), pure.
- `withServices` is the one way a command starts services for itself (`run`, `sql`, `prisma`,
  `ci`).

A `stop()` reads the registry under the project's lifecycle lock, which every start takes before
its containers, and keeps the services while another live run of the project uses them
(`run-keep.ts`, shared with `buncargo stop`). `force` is the way past it.

## Seeding

`seeding.ts` owns the only seed path: `runSeedIfNeeded` backs `start()` and `env.runSeed()` (which
`dev --seed` calls forced). A failed seed fails `start()`; it never logs and continues.

- With `seed.afterApps`, `prepare()` defers the seed as `{ kind: "after-apps" }`, and
  `server-session.ts` runs it once those apps are ready, either blocking the remaining apps or
  overlapping them (`beforeApps: false`), joined before `afterServers` and readiness. Any selected
  `afterPreparation` service forces the serial path.
- `dev --seed` and `ci --seed` start only the `afterApps` prerequisites (reusing healthy running
  ones) and run the forced seed through one path, `seedWithPrerequisites` in `pipeline.ts`, then stop their temporary apps through `stopDevServers` so
  `stopGraceMs` is honored.
- A selection that leaves out an `afterApps` app skips the seed with a line naming the selection
  that would seed (`seedSkippedLine`); `dev --seed` refuses that selection up front.
- Seed output goes to the run's output sink as `seed` when there is one (both views show it and
  `seed.log` keeps it), else it is prefixed by `exec`'s `outputPrefix`.
- `checkTable` seeds only on an answer: no rows, or a missing table or database (SQLSTATE 42P01, 3D000). `Bun.SQL` is
  asked, then `psql`, again until a deadline while the database is unreachable or starting. No answer
  throws `SeedCheckError`, a failed seed whose reason also goes to `seed.log`.
- `checkTable` and the migration reads query through `src/prisma/postgres-query.ts`, which ends an
  unanswered query by closing the client: `query.cancel()` raises a second, uncaught error, which
  ends a dev run.

`seed-runs.ts` runs every seed beside or after the apps one at a time and records each on the
run's entry (`RunEntry.seed`), because with `beforeApps: false` every app reads `ready` in
`status` while the seed still fills them.

- **Rerun after restart** (`buncargo dev` only): for the `after-apps` seed's apps with
  `ephemeralData` (`reseedingApps`), readiness after an app was ready once (`isReadyAgain`) queues
  a rerun, forced past `seed.check`, which would read services that kept their data. A failed rerun
  is announced, never the run's end. A library `start()` passes no apps, so it never reruns.
- **Interrupted seed**: every seed is interruptible, because `dev --detach` returns before an
  `after-apps` seed and a `restart` right after it lands on that seed. A prerequisite
  (`seedPrerequisites`: `seed.afterApps` plus what they `startAfter`, transitively) leaving `ready`
  aborts the attempt, which is neither recorded nor counted as failed, and the same seed reruns,
  forced, once every needed app is `ready` again, with those apps as its `rerunAfter`. A
  prerequisite that failed fails the seed instead, rather than waiting for an app nobody may
  restart. The seed's own promise settles only at the end, so `afterAppsTask` never sees an
  interrupted attempt. That rerun covers a reseeding app's restart, so it queues no second rerun.
  This holds in a library `start()` too: it is the same `spawn()`.
- `rerunsAfterRestart` is what the CLI's restart answer (`reseed`) asks once the restart replaced
  the process.

## Secrets prefetch

`prefetch-secrets.ts` starts the distinct selected scopes (apps', the seed's, migrations',
integrations') as soon as the start has planned its preparation (not in containers-only mode); it awaits only their CLI session before the claim, so an expired
session stops it before any container ([secrets](./secrets.md)). Consumers await the shared cache
and own their warn-once messages. Cancelling releases the CLI lock; a failed startup drains
fetches. The `secrets` timing measures consumer waits, which can overlap other phases.

## Logging selection

`logInfo` takes an optional `EnvironmentLogSelection`; CLI classification and the library
lifecycle pass the run's selection (tunnel banners too), and integration hints run only for
displayed apps. Omit it for full configuration listings.

## Captures and generated files

`environment/captures.ts` is the one place a capture changes state (public URLs, `captured`,
hooks, generated files); `setPublicUrls` replaces the map, so captures merge into it. A capture's
`label` and `env` make a value generic: `env.details()` (labelled captures, then integrations'
`describe`) feeds `buncargo env`, the registry's `details` and BuncargoBar, and `env` names go into
the shared env beneath `config.env`. `url`/`open` resolve app names, capture names, then labels,
so no integration needs URL commands of its own. `generated-files.ts` writes atomically and skips
unchanged content.

## Prisma

- `src/prisma/version.ts` reads the installed major, and everything that differs asks it at the
  moment it runs, never once per process: an install may replace Prisma under a live
  environment. `prismaApplyCommand` (`migrations-for.ts`) is the one place that picks the command
  a start or a deploy runs.
- `src/prisma/prisma8.ts` is what Prisma 8 answers differently. It drives the CLI through an
  injected `RunPrisma`, reads its `--json` documents, and maps `db verify`'s exit codes (2 could
  not run, 4 drift) onto `migrate diff`'s (1 and 2), which `ci --migrate-check` promises. An
  answer it does not recognise is a failure, never a pass.
- Prisma 8 starts are not skipped: whether `db migrate` has work depends on the emitted contract
  too, whose path only `prisma.config.ts` knows. The `_prisma_migrations` checks do not run
  there either: a database Prisma 7 made keeps that table, and it says nothing any more. It
  only tells `prisma8Advice` who made an unsigned database.
- `db migrate` and `db update` move the `db` ref in the checkout, where a plain `prisma migration
  plan` starts. Only `dev`'s own migrations may: a pushed contract there would make the next
  plan find nothing.
- `src/prisma/migrations-applied.ts` skips the automatic Prisma 7 deploy only when a bounded, cancellable
  query against the loopback Postgres shows every local migration applied and no failed or
  rolled-back attempt. Uncertainty runs deploy. An overridden database URL never skips based on
  the local service.
- `PrismaRunner.run` guards what Prisma is pointed at, for the library and `buncargo prisma`
  alike. Only inherited variables (the shell's, the secrets') count as foreign; whatever the config
  computes or `prisma.urlEnvVar` names is buncargo's own.
- The squashed-chain check reads `_prisma_migrations` the same bounded way, and an unreadable
  database lets Prisma run: a false exit 4 tells an agent to reset data it should keep.
