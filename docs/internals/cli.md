# CLI

`src/cli/bin.ts` is the executable; `runCli` is published through `buncargo/api`. `run-cli.ts` is the dev
flow; `dev-flags.ts` (the dev command's spec and the rules between its flags), `dev-hosts.ts`
and `dev-tunnels.ts` hold the pieces it orchestrates.

## Commands, flags and errors

- `version-guard.ts` runs first in `bin.ts`: inside a project whose `node_modules/buncargo` (the
  first found from the working directory up to the repository root) is another version, it
  `execve`s that package's `bin` with the same arguments, so the pid, stdio and signals stay the
  run's. `BUNCARGO_REEXEC` stops a second hand-over and is removed before anything starts, so
  apps never inherit it. A `package.json` listing buncargo with nothing installed, when a
  lockfile sits at or above it (`lockfileDir`) and the command runs the project
  (`refreshesStaleInstall`), installs there through `installCheckout` (its
  `stillNeeded` asks the version guard again under the checkout's lock) and decides again, so it
  hands over to the locked version; without a lockfile, or when the install still leaves it
  missing, it is a `CliError` (`notInstalledError`) naming the workspace root's install command. A CLI run from `src/` is never replaced: that is someone testing the source. It
  reads files only; a matching version costs a few `stat`s.
- Before that decision, a checkout installs itself (`checkout-install.ts`): when a `package.json`
  from the working directory up lists buncargo and the first lockfile (`bun.lock`,
  `pnpm-lock.yaml`, `yarn.lock`, or `package-lock.json`) above it has no `node_modules` beside it,
  or one installed from another lockfile, the guard runs that package manager's frozen-lockfile
  install (`detectPackageManager`) there and decides again, so the fresh install can still hand
  over. A missing `node_modules` installs for every command (none of the project's buncargo runs
  without it); a stale one only for the commands that run the project's code
  (`refreshesStaleInstall`). `stop`, `status` and BuncargoBar's buttons must neither reinstall
  under a running run nor fail on a broken lockfile. "Installed from" is `install-stamp.ts`'s hash
  of the active lockfile (the detected package manager's lockfile): Bun 1.4 writes nothing into
  `node_modules` on a no-op install, so no file of its own can say, and `git checkout` rewrites
  the lockfile's time without its content. A checkout with no stamp falls back to `node_modules`
  being newer than the lockfile, so one installed by hand is left alone. The install's stdout goes
  to stderr (a `--json` command's stdout stays one document), waits on a per-checkout lock
  (several agents in one fresh worktree install once), and runs with `BUNCARGO_INSTALLING=1`, so a
  buncargo in a postinstall script does not start another. Under the lock and before spawning,
  `unsetConfigVariables` (`package-manager.ts`) reads the config files the manager reads
  (`configFiles`: `.npmrc`, plus `.yarnrc.yml` for Yarn, in the checkout only: `~/.npmrc` often
  names tokens for registries the project never uses, and an unset one there only warns) for `${NAME}` without a fallback whose variable is unset or empty; any
  such reference is a `CliError` and no install. A private-registry 401 fails a pnpm install after
  it unlinked the packages it meant to relink (the project's own buncargo included), so refusing
  keeps the stale but working `node_modules`, and a failed install's error says it may be partly
  unlinked. `BUNCARGO_SKIP_INSTALL=1` (`skipInstall`) skips both install sites: a stale checkout
  starts with a one-line stale warning, a missing `node_modules` is a `CliError`. It is an
  environment variable, not a flag, because the guard reads raw `process.argv` before any command
  parses it and the project commands (`exec`, `run`) pass their arguments on. The guard never
  installs from source or after a hand-over. An install that replaces the package this process runs from re-executes it,
  since the rest of its modules load lazily.
- Every command module exports one `defineCommand({ spec, exits, json?, run })` (`command-spec.ts`),
  or a `defineGroup` of them for subcommands (`files`, `ports`, `hosts`, …). The spec is the only
  description of what the command accepts: `parseArgs(spec, argv)` reads it (over `node:util`
  `parseArgs` tokens), and the same spec renders `--help`, the root help row and, with `exits`,
  the `help agents exits` table. Add a flag to the spec and read it from `parsed.values`, typed
  by the spec; never look at argv again. Rules between flags (`--keep` needs `--detach`) live
  beside the spec and throw `argumentsError`.
- `parseArgs` is strict on purpose: an ignored flag was a silent wrong answer (`status --jsno`
  printed prose and exited 0, `dev --profile` ran the default profile). A separated value that
  starts with `-` is refused rather than read, so `--profile --apps=x` cannot name a profile
  `--apps=x`. An optional value (`--expose[=x]`) is only ever inline, or `dev --expose api` would
  be ambiguous now that `dev` takes app names. `forwardUnknown` is for `prisma` alone, whose
  arguments are Prisma's.
- `exits` lists every code a command returns. `1` is failure or bad arguments everywhere; the
  others mean one thing per command, and `stop`, `send` and `restart` share theirs (2 no such
  target, 3 refused) because BuncargoBar and agents branch on them.
- `commands/registry.ts` lists the top-level commands as lazy loaders: `bin.ts` loads only the one
  it runs, and only the root help and `help agents exits` load them all (about 70 ms). buncargo
  reads only the first argument as the command, so `--help dev` is help and `--json runs` is an
  unknown command. `cli-output.test.ts` pins every command's `--help` and the root. A changed or
  removed line in its snapshot is a breaking change; an added command or flag only adds lines.
- Each JSON document a command prints has a type in `json-documents.ts`, which the command builds
  with `satisfies`, and a test that pins its keys: scripts and agents parse them.
- Failures inside a command flow throw `CliError` (`errors.ts`) so the flow can release tunnels,
  host routes and the terminal before exiting 1. Argv problems are an `ArgumentsError`, which
  `runCommand` prints and turns into exit 1.
- `log.ts` is the CLI status and error facade (`info`/`success`/`done`/`warn`/`error`/`hint`/`fail`);
  `src/environment/logging.ts` stays responsible for the rich environment banner.
- `commands/` contains command-specific behavior; `commands/inspect/` holds `ls`, `status` and
  `doctor`. `stop-all.ts` sits alongside them but is not a command: it backs `dev --down --all`.

## The dev flow

- `takeover.ts` answers the dead end where every selected app was already running: the run used
  to print "nothing to start" and exit, leaving the developer to find the other window. It
  prompts, and on `y` (or `--takeover`) stops those ports' owners and spawns them here. Reuse stays
  the default and a bare Enter declines, because taking over kills servers in a terminal the
  developer may not be looking at. Only apps with a `devCommand` are candidates: stopping the port
  of one buncargo does not spawn would leave it down instead of moving it. The other run tears
  itself down safely: `releaseNamedHosts` drops only routes carrying its own pid, and
  `env.releaseRun()` releases the containers to the watchdog's idle hold rather than stopping them.
  The decision is made *before* `logSelectedAppsSummary` and the banner, so both describe the run
  that actually happens and the reclaimed hostnames are the ones printed. `run-cli.ts` then calls
  `activateNamedHosts` a second time with the taken-over app names. The first attempt left the
  other run as the routes' owner (`keep`), and that `buncargo dev` is still alive after its server
  is killed, so its exit would delete the routes and the new run's named URLs would 404. The
  `takeover` option moves those routes, and only those, to this run's pid.
- An app whose port is busy but fails its health check is never reused. `port-reuse.ts` stops a
  leftover of this checkout that no live run lists (a dev server that outlived a run killed hard),
  since the spawner would kill it anyway. A live sibling run's server is handed to the takeover
  instead, never killed during classification: only the takeover retries the named hosts that run
  still owns. A `--detach` run's server is taken over without asking, as `stop` does; one in a
  terminal is asked about, and without a terminal the run refuses and names `--takeover`. A
  Lullu `dev --detach` whose Astro server answered 500 used to block every later `dev` with no
  way through but finding and stopping it.
- `checks.ts` runs `SetupCheck`s (core from `core-checks.ts`, then the config's, then
  integrations'). `dev` runs only `fast !== false` ones before anything starts, not in the one-shot
  modes; warnings are printed and never stop it. `commands/setup.ts` offers each fix (`--yes` or CI
  runs them all; a terminal-less run without `--yes` only reports), then checks again. `doctor`
  lists them. A check that throws counts as failed. A passing check may carry a `detail`: the
  Firebase Node check does when it compared versions, which tells that pass from its vacuous one.
- `commands/inspect/doctor.ts` checks the config's environment, or `--profile`'s (built with
  `withProfile`, as `dev --profile` is). Without `--profile` it builds each other profile that
  overrides `integrations` and runs only the `setupChecks` of the integrations that profile
  changes (`changedIntegrationChecks`: one it leaves alone is the same object in both
  environments); what those ask the machine again (the Functions workers, Java, Node,
  `git check-ignore`) is read once per doctor run (`shareReads`, `core/read-scope.ts`); `profileOnlyResults`
  keeps the ones whose outcome (ok and detail) differs from the selected environment's, named
  `(profile <name>)`, and their failures are warnings so the exit code stays the default
  environment's. With no services (`usesContainers`) the runtime notes and `checkSelectedRuntime`
  are skipped, and the printed `status` neither lists containers nor prints `composeFile` and
  `runtime`, nor asks the runtime. `--json` keeps its shape (a key may be added, never dropped):
  `usesContainers: false`, `containers: []`, and `composeFile` and `runtime` as before, the runtime
  probed only there. A port held by a process under the checkout is named after the live run's
  app on that port (`liveAppOnPort`), or warned about when no live run serves it.
  Doctor lists each candidate runtime's containers once per run (`Reachable`, a map of the
  runtimes whose listing answered, from `containerRuntimeCandidates` with the config's runtime and
  binary): the listing is the probe, as in the sweep. Every check reads it: the port owners from
  each reachable runtime's listing (the selected one's first, none when none answers), the orphan
  sweep through an adapter that answers `containers()` from it, the prunable volumes from what the
  sweep left plus the other runtimes' listings, and the core "Container runtime is running" check
  (`allChecks`' `runtimeUp`). A runtime `checkSelectedRuntime` finds or starts (`--fix`) is listed
  then and added. `runs.json` and its liveness are read once beside the listing
  (`readRunsAndLiveness`, which the sweep and the Functions worker check share inside the run's
  `shareReads`) for the port owners' live runs, the links, the run registry report and the
  prunable volumes, less the runs the sweep retired. Against a running Docker doctor spawns one
  `docker ps` and the prunable volumes' `docker volume ls` (it spawned five); against a stopped one
  the failed listing and `ensureRunning`'s `docker version` and `docker context show`.
- `preflight.ts` runs `config.preflight` (and integrations') after the fast checks, with the real
  terminal, filtered by each step's `apps`. A throw is a `CliError` with the step's name.
- `dev-detach.ts` is `dev --detach`: the same argv without the flag, re-run with `detached: true`
  (its own session, so a harness's SIGTERM does not reach it) and, on Linux with a user manager,
  in a systemd scope of its own (`process/user-scope.ts`), so restarting the service the harness
  runs as does not kill it with that service's cgroup. Its output goes to
  `.buncargo/logs/detached-<pid>.log`, one per run, with `detached.log` a link to the newest: a
  second `dev --detach` in the checkout starts while the first still writes its log, and a shared
  log rotated aside was renamed over by the third. A run's log and report are pruned once it is
  dead and they are a minute old, keeping the newest ended run's log. The parent waits on the run
  registry entry whose `pid` is the child's until every app has settled, woken by `runs.json` or
  its `detached-report-<pid>.json` being rewritten, the child's exit, the end of the report grace,
  or the registry watcher's 2 s fallback (`watchRegistryFiles`); an empty `apps` list is the claim, not "done", unless the
  selection has no app to spawn. Whether it has one is the child's to say, in its report
  (`expectApps`): the parent never loads the config, which cost a second environment build on
  every `dev --detach`. A config error reaches the parent as the child's exit. A child that exits 0 had nothing to keep
  running (every app reused) and is a success, as it is for attached `dev`; its exit is checked before the entry,
  which can outlive it. The run hands the parent its failures in
  `.buncargo/logs/detached-report-<pid>.json`, one per run for the same reason
  (`run-failure.ts`: the cause, the step's last lines, the setup warnings, what to run next), and the parent prints them last. Parsing the log for the
  cause failed: agents read `dev | tail`, and the tail was a warning of kilobytes. An app that
  crashed while it started reads `failed` from its exit before it is parked and reported, so the
  parent gives a settled run's down apps `REPORT_GRACE_MS` for their reports before printing.
  Still starting at the timeout exits 2, as `wait` does, apart from a failure's 1. With `--timing`
  or `--timing-json` (`detachedTiming`), the run's timer is wrapped (`reportingDetachedTiming`) so
  its `report()` also writes the breakdown into the report as `startup`. The run reports at
  `onReady`, after a `seed.afterApps`, so the parent waits for `startup` only when the run's entry
  has no seed pending (`seedWaitVerdict` from `wait.ts`): asking for the timing never changes when
  `dev --detach` returns. Kanpla's `--timing` returned at the seed's end (22 s warm, 47 s cold)
  where plain `--detach` returned at 12 s. With a seed still running it prints a hint instead, and
  the document carries `seed` (`status: "running"`) without `startup`. `--wait-seed` (a
  `DETACH_ONLY_FLAGS` entry) also waits while that verdict is `pending`, then for `startup`; a
  `failed` seed makes the outcome `failed` (exit 1, as `wait --seed`), with the seed as a failure
  block, and the timeout message names the seed when the apps are up.
  `--keep` is not passed on: the child learns it from `BUNCARGO_DETACHED`
  (`1` or `keep`), and records the idle limit the watchdog enforces
  ([run registry](./run-registry-and-sweep.md#detached-runs-that-end)).
- A bare `stop` is `stop --all`: agents and project docs wrote `buncargo stop` meaning "stop my
  run" and got an error 26 times. The terminal-run confirmation still applies, so it stops a
  detached run without asking and refuses (exit 3) one in another terminal when there is no
  terminal to ask in. `down` is an alias (`resolveCommandAlias` in `commands/registry.ts`, kept out
  of help) that prints a hint naming `stop`.
- `dev-flags.ts`' `destructiveModeGate`: `--reset` and `--down --all` ask in a terminal and refuse
  without one unless `--yes`. CI is exempt. An agent ran `--reset` to fix a migration and deleted a
  developer's data.
- `bar-offer.ts` is the one-question offer of the menu bar app inside `dev`, and `commands/bar.ts`
  the `install`/`status`/`open`/`uninstall`/`reset` group over `core/menubar.ts`. The offer's gates
  are checked cheapest-first and bail on two `existsSync` calls in the common case, because `dev`
  runs constantly.

## Other commands

- `commands/run.ts` is `exec` (which injects the app's secrets) for the resolved tasks: the
  config's with the active profile's `tasks` applied. An unknown name that a profile defines says
  which `--profile` runs it. `requiredServices` start through `env.withServices`. Both `run` and `exec` (and `loadLiveEnv`
  for `env`) load through `commands/load-env.ts` (`loadCommandEnv`), which inherits the checkout's
  active run `profile`, live ports, active named URLs, and captures from `runs.json` when
  `--profile` is omitted (falling back cleanly if the recorded profile was removed from
  `dev.config.ts`). It claims with the CLI's idle
  hold, not the library's keep-forever default. Extra argv goes through `withAppendedArgs`
  (`sh -c '<cmd> "$@"'`), so nothing is re-parsed. Tasks are published into the run entry for
  BuncargoBar's run button, which calls `buncargo run` *unscoped*: `--root`/`--run` name a run, and
  a task only needs the checkout (the working directory).
- `commands/ci.ts` runs on
  `env.withSuffix("ci-<id>", { data: "tmpfs", ports: "assigned" })`, starts services with
  `withServices` (`after: { stop: { removeVolumes: true } }`), forces the seed (a CI database is
  never warm) and runs the command; `--schema=push` is the preparation's `schema: "push"`. The suffix is not optional: on the
  shared project that teardown deletes a developer's dev database. The id is per run because two runs on one `-ci` project took
  each other's stack down mid-test (lasauna), and tmpfs because a killed run's volume was nobody's to
  remove. A suffixed environment writes its own compose file, or it would overwrite the dev
  run's; `ci` deletes its file after the teardown. Its services publish on Docker-assigned ports
  (`127.0.0.1::5432`, read back from the listing; see `container-runtimes.md`). `--profile` lives in `dev-flags.ts`; `selectProfileApps` in
  `run-cli.ts` turns it (or a `default` profile) into the same selection `--apps` makes, through
  `profileAppLimit` (`apps: "all"` selects every app).
- `agents-guide.ts` is the one copy of the agent guide (`help agents`) and the `AGENTS.md` block
  `setup --agents` keeps between `<!-- buncargo:start/end -->` markers. It lives in code, not
  `docs/`, so the guide an agent reads matches the installed version. The core stays under 40
  lines with the never-rules and failure recipes first, and the rest is `help agents <topic>`:
  agents read it through `| head -60` or a grep, and the 12 KB single page they cut that way
  never showed them the database and port-block recipes.
- `commands/ports.ts` shows the offset claims and `pin`s one: it checks every port of the block
  through `withBindProbe` and the claims before writing the claim. `release`
  drops another checkout's claims under the claims lock, refusing while that checkout has a live or
  held run.
- `commands/links.ts` is the `links` group (`links`, `links pin <name> <path>`,
  `links unpin <name>`) over `core/links.ts`: inspects configured cross-repo links (`--json`,
  `--profile`, `--check`), pins a link alias to a specific checkout/worktree in
  `<root>/.buncargo/links.json` (refusing self-pins and live checkouts running a different
  project), and clears pins back to auto-discovery. `run-cli.ts` runs the link check ahead of
  side-effecting steps (`--replace-stale`, port allocation, named hosts, interactive prompts) and
  forwards optional link warnings to both the TUI Overview and `DetachedReport` (`linkWarnings`).
  With `--with-links` (`dev-links.ts`), `dev` spawns missing `required: true` upstream links via
  `buncargo dev --detach` (without `--with-links`, preventing cycles, and stripping
  `BUNCARGO_DETACHED`) before validating links, and starts missing optional downstream links once
  this checkout's apps are flushed as ready in `runs.json`.
- `commands/send.ts` types into an app over the same request-file channel as `restart`
  (`restart-requests.ts`, one file per kind: a line per request, renamed aside before it is read).
  The run delivers it to `output.screens`, so only an app with a pseudo-terminal reads keys. Each
  request carries an id, and the run answers it in `send/<session>.replies/<id>`, typed or why
  not, so `send` can exit 3 rather than report keys that reached nothing.
- `commands/restart.ts` never writes the app's row: only the run knows a restart began, and it
  marks the row `starting` itself. A library `start()` records pids but reads no requests, so a
  row the command marked stayed `starting` and `restart && wait --app` hung. Like `send`, each
  request carries an id the run answers in `restart/<session>.replies/<id>`: `began` once the
  supervisor replaced the process, `failed` with why, or `not-ours` for an app it did not spawn.
  An app the run left out is started instead (`dev-late-start.ts`): `started` with the apps it
  took on (none when it is already starting), or `refused` (a missing service, a held lease, a
  preflight that needs a terminal). Asked before the run binds `output.startApp` (its seed after
  the apps, a later wave: `dev --detach` returns while `seed.afterApps` with `beforeApps: false`
  still runs), `restartReply` marks the request queued (`<id>.queued` beside the reply, so a reply
  file stays one answer, read then removed) and awaits `RunOutput.whenStartAppBound()`, which
  resolves `undefined` when the output closes first: then it answers `failed` (the run ended). A
  refusal there would be wrong: the app exists and the run starts it once it can. With
  no run listing the app, the command asks the one run of the
  checkout that spawned apps (`runsThatCanStart`, which `status` uses too), preferring a run that
  already has the app's row, and asks for `--run` when there are several; that run's `not-ours`
  then means no such app (exit 2). A left-out app still `starting` answers `started` with none, so
  a retry is not a restart of it.
  The command first waits for the request file to be taken (`dev` reads it from before its first
  app spawns, so a pid means a reader if there is one); a request nobody takes is withdrawn and
  the command exits 3. These waits, and `send`'s for its reply, wake when the request file is
  renamed away or the reply (or its `.queued` marker) lands (`watchRegistryFiles` on those paths),
  with a 250 ms fallback read for a change the watcher missed, instead of polling every 4–50 ms.
  A replies directory the wait had to make for its watcher is removed with it while still empty,
  so a run that never answers leaves none behind. The answer waits out the app's `stopGraceMs`, since the old process
  stops before the new one spawns; a queued request waits until `--wait`'s deadline, which counts
  from the request (`queuedUntil`, `Infinity` without `--wait`), with a check every second that
  the run's entry is still live (`awaitRestartReply`'s `runAlive`), and the command says what it
  waits for (the entry's `seed` while it runs). A queued request stays the run's once the command
  gives up or is interrupted: the app starts when the startup is done. `began` carries `reseed` (the seed
  command) when the run reruns the seed once the app is ready again (`restartReply` asks the
  run's `SeedRuns.rerunsAfterRestart` after the restart replaced the process): an app
  `reseedingApps` names, one whose restart stopped a running seed, or one the run's own seed,
  not yet begun, waits on. `--wait` then reads the app's row in `wait`'s `pollRuns` loop with its `healthVerdict` (one reader, not a
  second), woken by each rewrite of `runs.json` (`watchCheckoutRuns`, fallback
  `RestartTimeouts.fallbackMs`), through `rowAfterRequest`: only a pid newer than the one before the request, or a
  pid-less row once it was seen `starting`, because the `restarting` mark and the new pid are
  queued registry patches that can land after the answer. A name with no row is a reactive
  task, which has no readiness, so `--wait` returns at once. With `reseed` it then waits for an
  entry `seed` that started after the request, ended, and follows this app's restart
  (`seedRerunVerdict`: `rerunAfter` names it, or it is the run's own seed). `--timeout` is `wait`'s (`validateTimeoutSeconds`, `waitDeadline`).
  On every read `RestartSteps` turns what it reads into steps, each once: the new pid, the row's
  `milestones` (timed by their `at`, the run's clock when it saw the line, and keyed by it, since
  the row keeps only the last 20), `ready`, and the seed rerun's start and end (by its
  `startedAt` and `durationMs`). All go into `wait.steps`; the ones the verdict lines do not
  already say print as they are seen, to stdout, or to stderr with `--json` so stdout stays one
  document.
  Each app's answer becomes one `RestartResultJson` (`restartApp`, with `queued`, `reseed` and
  `wait`), printed as lines or, with `--json`, collected into one `RestartJson`; `restartExit`
  maps it to the exit code (4 to 6 only for `--wait`).
- `commands/wait.ts` has one loop, `pollRuns(read, settle, { deadline, interrupted, next })`:
  every mode, `--hold` and `restart --wait` read on each rewrite of `runs.json`
  (`watchCheckoutRuns`, with its 2 s fallback for a run killed without writing) until `settle`
  answers, a caught SIGINT/SIGTERM (`watchingRuns`) wins over what the read found, and the
  deadline ends it after the read had its say. The app modes differ only in an `AppWait`
  (`healthWait`, `stepWait`, `warmedWait`: which rows, how a row settles, what a timeout says).
  It reads the app's row (`findApp`, newest run first), and with `--step=<regex>`
  `stepVerdict` walks its `milestones` at or after `--since` (`parseStepSince`: a `30s`-style
  duration or a timestamp; default the wait's start), each once (keyed by `at` and text): the
  first match exits 0, a `failed` step before it 3, an app gone down 1, the deadline 2. `--hold`
  and `--step` exclude each other, and the flags' `validate` checks the regex and `--since`. The
  steps print as they are seen. A `failed` step is checked before the pattern, so "functions
  failed to reload" never satisfies `--step=reload`. Steps are stamped by the run when it saw
  them; a wait started right after an edit needs no `--since`, and one reaching back past the
  previous reload can match that.
  `--warmed` reads the app's row in the newest run that spawned it (a `reused` row records no
  steps): `warmVerdict` matches its `warm` list (recorded on the row by `run-publish.ts`) against
  the current process's `warmed <path> in` / `warming <path> …` steps, those from before the call
  included. Exits: 0 every path warmed, 3 one failed, 4 no `warm` list, 1 the app went down, 2 the
  deadline. It excludes `--step`, `--since` and `--hold`.
  `--seed` reads no app: `newestLiveRun` and `seedWaitVerdict` judge that run's `seed` (the latest,
  its own or a rerun) on each rewrite, `pending` while it runs or while `seedPlanned` says one is
  to come, so a wait begun before the seed starts does not read "no seed". Exits: 0 succeeded or
  not needed, 1 failed, 2 deadline, 4 no seed after the apps, 5 no live run (`sawRun` tells "it
  ended" from "there was none"). It takes no app flag, and `--json` (`WaitSeedJson`) only with it.
- `commands/inspect/status.ts` lists each spawning run's left-out apps (`startableIn`), planned by
  the same `planLateStart` the run uses (`dev-late-start.ts`), from the config and the run's rows
  and services rather than a registry field: the run has nothing to publish that its rows don't
  say. A script's `start()` run is listed too, and `restart` then exits 3 for it. The seed is
  different: no row says it still runs, so the run publishes it (`RunEntry.seed`) and
  `seedStatusLine` prints it under the apps, with its duration read against an injected `now`.
- `commands/inspect/file-table.ts` reads the machine's open-file table (`sysctl` /
  `/proc/sys/fs/file-nr`); `doctor` runs the full `lsof` for the top holders only past half full,
  because it takes seconds on a crowded machine.
- `commands/secrets.ts` is `ls` (key names and their source) and `check` (each config scope
  readable or not, with its key count). `check`'s exit codes are `SECRETS_CHECK_EXIT`, a
  contract for agents: 2 always means "log in" and wins over 3 (a scope unreadable for another
  reason), because a login may fix the rest. No subcommand prints a value, on purpose
  ([secrets](./secrets.md)). Its help keeps one usage line per subcommand, so adding `check`
  only added lines.
- `commands/sql.ts` runs the preset's own client inside the service's container through
  `interactiveExecArgv` (the one adapter method that hands back argv for inherited stdio). The
  client runs in the container, so psql's `-- -f file` is read on the host and fed to its stdin
  as bytes. Piped stdin goes to psql unread (`-f -`, so a dump of any size or encoding passes
  through as it did); `sql` reads it only for `--json`, which has to see the SQL to decide whether
  to wrap it. Grouped psql options that do their own work (`-lqt`, `-tAc`) leave stdin alone. `--json` for
  Postgres wraps the query in `json_agg` only when `sql-statements.ts` reads it, outside strings, quoted identifiers and
  comments, as one `SELECT`/`WITH` that writes nothing; anything else, or anything it cannot read
  with certainty, runs plain with a note. Wrapped, an `UPDATE` or a second statement was a syntax
  error quoting the wrapper. The user's text sits on lines of its own inside the wrapper (a
  trailing `--` comment would swallow the closing parenthesis), and psql's `LINE n:` is shifted
  back on stderr. The alias is read as `alias.*`, because a bare `json_agg(q)` aggregated a column
  named `q` instead of the row.
  `--create-scratch` always prefixes `scratch_`, so `--drop-scratch` cannot reach a database the
  project uses, and uses two `-c`s because `CREATE DATABASE` refuses the transaction one
  multi-statement `-c` becomes. It starts the database service when it is down, through
  `withStartedDatabase` (`commands/database.ts`, which `prisma` uses too: claim, start, release,
  with SIGINT/SIGTERM/SIGHUP cancelling the start)
  with no idle hold, as `dev --up-only` leaves its containers: the command that uses the scratch
  database runs after `sql` exits, and a three-minute hold would stop it under a test suite.
  `exec --db` and `prisma --db` (`databaseOverrides` in `commands/database.ts`, beside the URL,
  port and scratch-name rules `sql` shares) check the database exists with one Bun SQL query, and
  refuse when nothing points at the service's database, rather than run the command against the
  checkout's own data.
- `src/config/discover-apps.ts`: `discoverApps` marks its apps with an enumerable symbol (it
  survives spreads) for `build --discovered`.

## Check and predeploy

`commands/check/` is `buncargo check`. `planCheck` (`plan.ts`) is a pure function from the config,
the files, the mode and `CheckRun` (`keepGoing`, `reuse`, `write`) to a list of named steps; the
command reads the files and the repository first, then filters the list (`--only`, `--skip`),
prints it (`--list`) or runs it (`runner.ts`). `check` is strictly read-only by default (`bun fmt
--check`, `biome check`, no gate `fix`): it writes only when `--fix` (or its alias `--write`) is
passed, and refuses `--fix`/`--write` with `--staged`. Step names are the filter's contract, so a
chunked step (`biome (200 files)`) keeps one name, and validation refuses a gate named like a
built-in step or an earlier gate. `docs.ts` is also `check docs`. Deferred tests
(`check.testDeferred`) are a pass with a count by default: a non-zero default fails every check in
every repo with database tests. They used to run with no database, every test skipped, and `check`
printed `PASS`.

Steps run one at a time with their output buffered: the point is one line per step and the tail of the failure, not a live log. A run stops at its first
failing step unless `--keep-going`: agents read the output when the process ends, so a formatting
failure known at once was read after a 24 s typecheck. The verdict is the exit code alone and is
the last line by itself, exactly `PASS` or `FAIL: <step names>`, with each failure's rerun command
above it: agents read `check | tail`, guessed at words to grep for, and a
format step once printed ✓ over a command that never ran. The typecheck is spawned
as `buncargo typecheck --changed` through `buncargoCli()`, so it takes a check slot and reads
`typecheck.concurrency` the same way a typecheck run by hand does; the nearby tests take no slot
(they are a handful). A root-wide file selects every gate for the reason it selects every
workspace in `typecheck --changed` (`isRootWideFile`).

Passes are reused (`core/check-passes.ts`, `<root>/.buncargo/check-passes.json`): a command that
passed on the same working tree within 30 minutes is not run again. One change paid for the same
typecheck three times: on its own, in `check`, and in the hook's `check --staged` seconds later.

- The tree is `HEAD`'s tree plus the content of every path `git status` lists, untracked files
  included and the staging letters left out. Every step reads the files on disk, never the index,
  so the tree `check` passed on is the tree its pre-commit hook sees after `git add`.
- A pass is keyed by the command's words and working directory. `check` and `check --staged` share
  a gate's command (and, when both run read-only on identical file lists, the formatter and Biome
  too); `--fix` / `--write` runs a distinct command key so a writing pass is never confused with a
  read-only check.
- The typecheck step is never reused as a step: which workspaces `--changed` selects depends on
  the merge base, which the tree does not hold. `buncargo typecheck` reuses per workspace job
  instead, so `check` always spawns it and repeats the `N of M reused (…)` part of its last line.
  It takes its check slot only once a job has to run: a hook whose every pass is reused would
  otherwise queue behind other checkouts' typechecks for up to 15 minutes.
- A pass is recorded only when the tree after the run is the tree the step started on. A formatter
  that wrote, a gate's `fix`, or an edit made while the typecheck ran leaves a pass that stands
  for no tree.
- Ignored files are not part of the tree. `node_modules` is covered because `bun.lock` is tracked
  and `check` and `typecheck` install when it moves; a generated client is not, which is what the
  30 minutes, a gate's `reuse: false` and `--no-reuse` are for. CI never reuses: a self-hosted
  runner keeps its checkout.

`commands/predeploy.ts` runs on a deploy host, not in a checkout: it never builds an environment,
so no ports, containers or secrets, and the migrations and seed see only the host's variables.
It reuses the dev run's migration list (`migrationsFor` in `src/prisma/migrations-for.ts`)
without `requiredServices` filtering, since a deploy has no local services to select. It fails
closed: an environment no variable names is not seeded, because the default seed is the dev
run's, which in one project created a super admin with a known password on a deploy that set
neither variable. It is not in the auto-install commands: a deploy image's install layer comes
from a cache older than its `bun.lock`. Unlike `typecheck`, a config that fails to import is an
error here: migrating with half a config is worse than failing the deploy.
`loader/config-settings.ts` is the one loader for these config-only commands.

## Typecheck

`src/typecheck/typecheck.ts` runs a real process pool (`execAsync`); `scheduling.ts` is
longest-first (cached durations, then descending file count) and holds the CPU/CI concurrency
default. The CLI spec lives in `src/cli/commands/typecheck.ts` (`--concurrency`, `--only`).
`config-settings.ts` reads only the config's `typecheck` key (`include`/`exclude`, validated by
`validateTypecheckShape`) by importing the module, never building an environment; an `include`
entry with nothing to check is a failed result, not a skip. `project-tsc.ts` finds the project's
own `tsc` for both the root config and tsconfig-only includes. Do not shell out to
`bun run --filter --parallel typecheck`: Bun's workspace graph would serialize dependents.
`--bail` (what `check` passes) aborts the pool on the first failure and reorders it
(`orderForFirstFailure`): the longest jobs still start first, one fewer than the pool holds, and
the last slot takes the rest shortest first. Longest-first alone held a 2 s workspace's error
behind every longer job.
