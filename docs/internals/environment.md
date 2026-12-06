# Environment and preparation

`createDevEnvironment()` lives in `src/environment/`. It applies integrations (re-applying
profile-overridden `integrations` via `mergeProfileIntegrations` when set), validates and
resolves the config (`resolveConfig`, composing the requested or `default` profile's `env`,
`secrets`, `links`, `egressGuard`, `tasks` (`applyProfileTasks`: replaced by name, `false`
removes) and `activeApps` (`profileAppLimit`: none for `apps: "all"` or no `apps`) before
`applySecretDefaults`); a named profile replaces `default`, never layers on it. `context.ts`
then resolves identity, ports and URLs once into a `DevEnvContext`, which holds only the resolved
services and apps (and resolves `ctx.links` live from `runs.json` + `.buncargo/links.json`).
`env-vars.ts`, `lifecycle.ts`, `servers.ts` and `run-claim.ts` are built on it, and
`create-dev-environment.ts` only composes them. `env-vars.ts` captures `ctx.links` once per
`buildAppEnvVars`, `buildEnvFingerprint`, and `buildAppEnvVarsMap` call to avoid redundant reads
and snapshot skew, puts `node: "project"`'s chosen `bin` first on `PATH` in `buildEnvVars` (so
apps, tasks, `exec`, the seed and generated files all get it; `ctx.projectNode` resolves it once,
on first read; `buildEnvFingerprint` drops `PATH`, which is machine-specific; integrations' `appEnv`
gets it as `app.path`), injects `egressGuard` proxy variables when active (into guarded apps, and into
guarded tasks through `buildTaskEnv`, beneath the task's own values), and builds `exportedEnv`
from `exportableSharedEnv` (no `.env` passthroughs, `buncargo env set` overrides, Infisical
secrets, or `secret: true` captures) merged over integration `exportEnv` hooks. `pipeline.ts`
starts the `egressGuard` proxy around app supervision and arms `watchLinks` via `onReadyWatch`
before `onReady` so reactive link reloads (`restartOn: ["links.<alias>"]`, `onChange: "restart"`,
and `generatedFiles` re-renders) catch fast companion startups. Extract a complex concern into a
focused module (logging, seeding) rather than growing the composition.

`context.ts` starts from `resolveCheckoutView` and builds every environment with `sharedEnv`
(`core/checkout-view.ts`), which `getEnvVar` also answers from. `getEnvVar` used to be a second
copy that drifted: no captures, no `BUNCARGO_WORKSPACE_ID`, no CA path. It memoises the view per config
object, keyed by root and `process.env`; live state (named URLs, captures) is read on every call.
The context never shares the memo: an environment built after an allocation must read the new
block, not the view from before it. What `start()` leaves to the CLI, and why, is in [what only `buncargo dev` does](./overview.md#what-only-buncargo-dev-does).

## Seeding

`seeding.ts` owns the only seed path: `runSeedIfNeeded` backs both `start()` and `env.runSeed()`
(which `buncargo dev --seed` calls with `force: true`). A failed seed fails `start()`; it does not
log and continue. `seed-startup.ts` shares selection for `seed.beforeApps: false`; any selected
`afterPreparation` service forces the serial path. When `seed.afterApps` is set, `planPreparation`
emits `seedAfterApps` and `prepare()` defers seeding as `PreparedSeed` `{ kind: "after-apps" }`:
`server-session.ts` passes it into `startDevServers` as an `AfterAppsTask` that waits for those
prerequisite apps to report ready before running `seed.check` and `seed.command`, either blocking
remaining apps (`beforeApps !== false`) or overlapping them (`beforeApps: false`) and joining before
`afterServers` and readiness. In `buncargo dev --seed` and `buncargo ci --seed`, the CLI starts only
the `afterApps` prerequisites (reusing healthy already-running ones untouched) through the pipeline's
`seedWithPrerequisites` (claim, open the output, spawn a session that returns once the forced seed
has run), and `dev --seed` then stops the temporary apps gracefully via `stopDevServers` so
`stopGraceMs` is honored. A selection
that leaves out an `afterApps` app (a profile's `apps`, `--apps`) gets `seedMissingApps` from
`planPreparation`: the seed is skipped, and `prepare()` logs `seedSkippedLine` (the selection plus
the missing apps is the command that seeds), while `dev --seed` refuses the selection up front
(`seedSelectionError`). `server-session.ts`
owns concurrent and post-app seed tasks, cancellation and draining, including production builds and
empty sessions kept open for tunnels or post-app seeds, and joins the seed before `afterServers` and
readiness. Concurrent output is prefixed by `exec`'s `outputPrefix` without an output sink; with one
(the CLI's run output) it goes there as `seed`, so stream mode and the TUI both show it and log it to
`seed.log`.

`seed-runs.ts` is every seed `spawn()` runs beside or after the apps (`createSeedRuns`): one at a
time, each recorded on the run's entry (`RunEntry.seed`, through the claim's `recordSeed`), because
with `beforeApps: false` every app read `ready` in `status` while the seed still filled them. In
`buncargo dev` it also reruns the seed after a restart: `reseedingApps` (pure) is the
`after-apps` seed's apps with `ephemeralData`, which the CLI hands to `spawn()`
(`reseedAfterRestart`). An app's first readiness is the run's own seed's; readiness after it was
ready once (`isReadyAgain`, from `onAppPhase`) queues a rerun, forced past `seed.check`, which reads
services that kept their data. A failed rerun is announced, never the run's end. A library
`start()` passes no apps, so it never reruns the seed for that.

Every seed it runs, the run's own included, is interruptible (`runToEnd`): `dev --detach` returns
before an `after-apps` seed, so a `restart` right after it lands on that seed. `seedPrerequisites`
(pure) is `seed.afterApps` plus what they `startAfter`, transitively (`needs`). One of them leaving
`ready` after it was ready once (a restart, a stop) aborts the running attempt, whose end is then
never recorded nor counted as failed, and the same seed runs again, forced, once every needed app
is `ready` (`down` empties): with the apps that went down as its `rerunAfter`. One that went
down failed (`onAppPhase`'s `failed`) fails the seed instead, recorded as failed, rather than
waiting for an app nobody may restart. Since the seed's
own promise only settles at the end, the core's `afterAppsTask` (and a failed first seed ending
the run) never sees an interrupted attempt. That seed covers a reseeding app's restart, so its
readiness queues no second rerun; neither does a restart before the run's own seed began, which
waits for the app if it is down. `rerunsAfterRestart` is what the CLI's restart answers (`reseed`)
ask, through `spawn()`'s `onSeedRuns`, once the restart replaced the process. This runs in a
library `start()` too: it is the same `spawn()`.

## One pipeline

`start()` and `buncargo dev` are the same three phases, so claims, leases, app rows, hooks and the
seed decision cannot drift between them (a parity test in `run-cli.test.ts` compares the two).
`prepare()` (`lifecycle.ts`) claims the run, prepares the services and returns a `Prepared`,
including the seed's place: run, overlapping the apps, after prerequisite apps (`after-apps`), or
left out. `claimApps()` and `spawn()`
(`pipeline.ts`) take the leases through a `LeasePolicy` (the library's never asks; `dev`'s asks or
takes over), publish the rows, then run the session with the environment's own hooks, health,
captures and the app-only watchdog. The CLI reaches the phases through `internalsOf(env)`
(`internals.ts`), kept off `DevEnvironment`, and adds only terminal concerns between them:
classification, takeover, prompts, the banner, the output sink. Which steps a selection gets is
`planPreparation` (`plan-preparation.ts`), pure. `withServices` is the one way a command starts
services for itself (`run`, `sql`, `prisma`, `ci`).

A `stop()` reads the registry under the project's lifecycle lock, which every start takes before
its containers, and keeps the services when another live run of the project uses them
(`run-keep.ts`, shared with `buncargo stop`). `force` is the way past it.

## Secrets prefetch

`prefetch-secrets.ts` starts the distinct selected scopes immediately after startup preparation,
except in containers-only mode, and the start then awaits only their CLI session before the
claim, so an expired session stops it before any container (see [secrets](./secrets.md)).
Consumers await the shared cache and own their warn-once messages. Prefetch cancellation releases
the CLI lock; failed startup drains fetches. The `secrets` timing measures consumer waits, which
can overlap other phases.

## Logging selection

`logInfo` accepts an optional `EnvironmentLogSelection`; CLI classification and the library
lifecycle pass the current run selection, including for tunnel banners. Integration hints run only
for displayed apps. Omit the selection for full configuration listings.

## Captures and generated files

`environment/captures.ts` is the one place a capture changes state (public URLs, `captured`,
hooks, generated files); `setPublicUrls` replaces the map, so captures merge into it. A capture's
`label` and `env` are what make a value generic: `env.details()` (labelled captures, then
integrations' `describe`) feeds `buncargo env`, the registry's `details` and BuncargoBar, and `env`
names go into the shared env beneath `config.env`. `cli/commands/open.ts` (`url`, `open`) resolves
app names, capture names, then those labels, so no integration needs its own URL commands.
`environment/generated-files.ts` writes atomically and skips unchanged content.

## Prisma

`src/prisma/migrations-applied.ts` uses a bounded, cancellable Bun SQL query against the loopback
Postgres URL to skip the automatic deploy only when every local migration is applied and no
failed or rolled-back attempt exists. Uncertainty runs deploy. `prisma.migrations` is relative to
`prisma.cwd` and also defaults `migrateCheck`; an overridden database URL never skips based on the
local service.

`PrismaRunner.run` guards what Prisma is pointed at, so the library and `buncargo prisma` share
it. Only inherited variables (the shell's, the secrets') count as foreign: whatever the config
computes or `prisma.urlEnvVar` names is buncargo's own. The squashed-chain check reads
`_prisma_migrations` the same bounded way as the deploy shortcut, and an unreadable database
lets Prisma run: a false exit 4 tells an agent to reset data it should keep.
