# CLI

`src/cli/bin.ts` is the executable; `runCli` is published through `buncargo/api`. `run-cli.ts` is the dev
flow; `dev-flags.ts` (the dev command's spec and the rules between its flags), `dev-hosts.ts`
and `dev-tunnels.ts` hold the pieces it orchestrates.

## Version guard and checkout install

`version-guard.ts` runs first in `bin.ts`, reading files only (a matching version costs a few
`stat`s).

- Inside a project whose nearest `node_modules/buncargo` (working directory up to the repository
  root) is another version, it `execve`s that package's `bin` with the same arguments, so the pid,
  stdio and signals stay the run's. `BUNCARGO_REEXEC` stops a second hand-over and is removed
  before anything starts, so apps never inherit it. A CLI run from `src/` is never replaced: that
  is someone testing the source.
- Before deciding, a checkout installs itself (`checkout-install.ts`) when a `package.json` lists
  buncargo and the first lockfile above it has no `node_modules` beside it, or one installed from
  another lockfile; then it decides again, so the fresh install can still hand over. A missing
  `node_modules` installs for every command; a stale one only for commands that run the project's
  code (`refreshesStaleInstall`), because `stop`, `status` and BuncargoBar's buttons must neither
  reinstall under a running run nor fail on a broken lockfile. With no lockfile, or when the
  install still leaves buncargo missing, it is a `CliError` naming the install command.
- "Installed from" is `install-stamp.ts`'s hash of the active lockfile. No file of the install's
  own can say it: Bun 1.4 writes nothing into `node_modules` on a no-op install, and `git checkout`
  rewrites the lockfile's time without its content. A checkout with no stamp falls back to
  `node_modules` being newer than the lockfile, so one installed by hand is left alone.
- The install writes its stdout to stderr (a `--json` command's stdout stays one document), waits
  on a per-checkout lock (several agents in one fresh worktree install once), and sets
  `BUNCARGO_INSTALLING=1` so a buncargo in a postinstall script does not start another.
- Under the lock, `unsetConfigVariables` (`package-manager.ts`) refuses to install when the
  checkout's `.npmrc` (or `.yarnrc.yml`) has a `${NAME}` without a fallback whose variable is
  unset. A private-registry 401 fails a pnpm install after it unlinked the packages it meant to
  relink, buncargo included, so refusing keeps the stale but working `node_modules`. `~/.npmrc` is
  not read: it often names tokens for registries the project never uses.
- `BUNCARGO_SKIP_INSTALL=1` skips both install sites (stale: one warning; missing: `CliError`). It
  is an environment variable, not a flag, because the guard reads raw `process.argv` before any
  command parses it and `exec`/`run` pass their arguments on.
- The guard never installs from source or after a hand-over. An install that replaces the package
  this process runs from re-executes it, since the rest of its modules load lazily.

## Commands, flags and errors

- Every command module exports one `defineCommand({ spec, exits, json?, run })` (`command-spec.ts`),
  or a `defineGroup` of them. The spec is the only description of what a command accepts:
  `parseArgs(spec, argv)` reads it, and the same spec renders `--help`, the root help row and, with
  `exits`, the `help agents exits` table. Read flags from `parsed.values`, never argv. Rules
  between flags (`--keep` needs `--detach`) live beside the spec and throw `argumentsError`.
- `parseArgs` is strict because an ignored flag is a silent wrong answer (`status --jsno` printing
  prose and exiting 0). A separated value starting with `-` is refused, so `--profile --apps=x`
  cannot name a profile `--apps=x`. An optional value (`--expose[=x]`) is only ever inline, or
  `dev --expose api` would be ambiguous now that `dev` takes app names. `forwardUnknown` is for
  `prisma` alone, whose arguments are Prisma's.
- `exits` lists every code a command returns. `1` is failure or bad arguments everywhere; the
  others mean one thing per command, and `stop`, `send` and `restart` share theirs (2 no such
  target, 3 refused) because BuncargoBar and agents branch on them.
- `commands/registry.ts` lists top-level commands as lazy loaders: `bin.ts` loads only the one it
  runs (all of them cost about 70 ms). Only the first argument is the command, so `--help dev` is
  help and `--json runs` is an unknown command.
- `cli-output.test.ts` pins every `--help`. A changed or removed snapshot line is a breaking
  change; an added command or flag only adds lines.
- Each `--json` document has a type in `json-documents.ts`, built with `satisfies`, and a test that
  pins its keys: scripts and agents parse them. A key may be added, never dropped. `start` (alias
  `up`), `logs`, `ls` (and its hidden `ps` alias), `url`, `stop`, and `wait` (both `--seed` and
  `--app`) all support `--json`, and `dispatchCommand` wraps `--json` runs in `log.withJsonOutput`
  so progress and warning lines route to stderr while stdout carries one JSON document. `logs --json`
  emits structured error envelopes on failure, `wait --app` fails fast with exit 5 when no live run
  exists, and `status --fast` skips container listing, port probing and log error scanning while
  still marking ports owned by live runs. `dev --detach` supports `--wait-warmed`, validates
  `--profile` / `<app>` synchronously before daemonizing, and merges compatible additive requests
  into an active live supervisor (`profile-compat.ts`) instead of spawning a second one (returning
  exit 2 with `PROFILE_CONFLICT` when profile runtime config differs). User-facing command hints,
  help text, and error footers interpolate `cliName()` (`BUNCARGO_CLI_NAME`, defaulting to
  `buncargo`) so repo wrappers surface their own binary name. On passthrough commands (`run`, etc.),
  an unknown flag after a positional appends a hint showing where to insert `--`.
- Failures inside a command flow throw `CliError` (`errors.ts`) so the flow can release tunnels,
  host routes and the terminal before exiting 1. Argv problems are an `ArgumentsError`.
  `stop-all.ts` is not a command: it backs `dev --down --all`.

## The dev flow

- **Takeover and live attach** (`takeover.ts`, `dev-attach.ts`): when every selected app is
  already running, an interactive TUI `dev` looks for the live run of this stack (same
  `projectName`) that runs every one of them itself (`selectAttachableRun`) and opens the TUI
  connected to it (`attachToExistingRun`): its log files replayed and followed through
  `readLogLines` (`app-logs.ts`), its rows mirrored from `runs.json`, `r` sent as a restart
  request and `s` as `stopTarget` without force, so a reused row or the other terminal's attached
  app is refused. The TUI starts before the history replays: `RunOutput` keeps no Overview
  backlog for a late subscriber. Watching is not running: the viewer releases its claim, so
  readers that take a checkout's newest live run (`wait --seed`, `env`) read the run doing the
  work. It claims again the moment the watched run ends, before the idle hold could take the
  containers; claiming again resumes the service watch the release suspended. `t` (or a click on
  the sidebar box) first runs a containers-only `prepare`, since a `buncargo stop` downs the
  services once no claim is left, then the takeover below. `q` returns with the other run
  untouched and prints this run's hosts warnings, which the Overview showed. The registry's
  `captures` back the apps' actions; reactive tasks get no pane, since the registry keeps no state
  of them. Every restart wait ends with the viewer, so `q` never waits out its timers. A seed or `--with-links` still to run, `--no-tui`, or no single
  run serving every app keeps the prompt instead, since attaching would skip that work. An
  after-apps seed is not left to run when the run serving its apps took it on (`runTookOnSeed`:
  its `seed` or `seedPlanned`, and the seed did not fail); `seed.check` never runs for the viewer.
- **Takeover prompt** (`takeover.ts`): `y` (or `--takeover`) stops those ports' owners and
  spawns them here. Reuse stays the default and a bare Enter declines, because taking over kills
  servers in a terminal the developer may not be looking at. Only apps with a `devCommand` are
  candidates: stopping one buncargo does not spawn would leave it down. The decision is made
  before the selection summary and banner, so both describe the run that happens. `run-cli.ts`
  then calls `activateNamedHosts` again with the taken-over apps: the first attempt left the
  other run as the routes' owner, and that `buncargo dev` is still alive after its server is
  killed, so its exit would delete the routes and the new run's URLs would 404. The `takeover`
  option moves those routes, and only those, to this run's pid. The other run tears down safely:
  `releaseNamedHosts` drops only routes carrying its own pid, and `env.releaseRun()` hands
  containers to the watchdog's idle hold.
- **Unhealthy port** (`port-reuse.ts`): an app whose port is busy but fails its health check is
  never reused, or one broken server blocks every later `dev`. A leftover of this checkout no live
  run lists is stopped (the spawner would kill it anyway). A live sibling run's server goes to
  the takeover, never killed during classification, since only the takeover retries the named
  hosts that run owns. A `--detach` run's server is taken over without asking, as `stop` does; one
  in a terminal is asked about; without a terminal the run refuses and names `--takeover`.
- **Checks** (`checks.ts`): core checks (`core-checks.ts`), then the config's, then integrations'.
  `dev` runs only `fast !== false` ones before anything starts and never stops on a warning;
  `setup` offers each fix (`--yes` or CI runs them all; no terminal without `--yes` only reports)
  and checks again. A check that throws has failed. A pass may carry a `detail` that tells a real
  comparison from a vacuous pass. For generated files marked `gitignore`, `doctor` and `setup`
  ask Git about all relative paths in one batch. The fix and the recheck each ask again so they
  see any changes to `.gitignore` made by earlier fixes.
- **Doctor** (`commands/inspect/doctor.ts`) checks the config's environment, or `--profile`'s.
  Without `--profile` it also builds each profile that overrides `integrations` and runs only the
  checks of the integrations that profile changes (an untouched one is the same object in both);
  results that differ are named `(profile <name>)` and fail only as warnings, so the exit code
  stays the default environment's. What those checks ask the machine is read once per doctor run
  (`shareReads`, `core/read-scope.ts`).
  - Doctor lists each candidate runtime's containers once, and that listing is the probe, as in
    the sweep: port owners, the orphan sweep, prunable volumes and the "Container runtime is
    running" check all read it. `runs.json` and liveness are read once beside it
    (`readRunsAndLiveness`). Keep it that way: against a running Docker doctor spawns one
    `docker ps` plus the prunable volumes' `docker volume ls`.
  - With no services (`usesContainers`) it skips the runtime checks and never asks the runtime
    for human output; `--json` keeps its shape (`usesContainers: false`, `containers: []`).
  - A port held by a process under the checkout is named after the live run's app on it
    (`liveAppOnPort`), or warned about when no live run serves it.
  - `commands/inspect/file-table.ts` runs the full `lsof` only past half the open-file table,
    because it takes seconds on a crowded machine.
- `preflight.ts` runs `config.preflight` (and integrations') after the fast checks, with the real
  terminal, filtered by each step's `apps`. A throw is a `CliError` with the step's name.
- `destructiveModeGate` (`dev-flags.ts`): `--reset` and `--down --all` ask in a terminal and
  refuse without one unless `--yes` (CI exempt), because an agent "fixing" a migration with
  `--reset` deletes a developer's data.
- `bar-offer.ts` (the menu bar offer inside `dev`) checks its gates cheapest-first and bails on two
  `existsSync` calls in the common case, because `dev` runs constantly.

### `dev --detach`

`dev-detach.ts` re-runs the same argv without the flag, `detached: true`: its own session, so a
harness's SIGTERM does not reach it, and on Linux with a user manager its own systemd scope
(`process/user-scope.ts`), so restarting the service the harness runs as does not kill it with
that cgroup.

- Logs and reports are one per run (`.buncargo/logs/detached-<pid>.log`, `detached.log` linking
  the newest; `detached-report-<pid>.json`), because a second `dev --detach` starts while the first
  still writes, and a shared, rotated file gets renamed over. `app-logs.ts` owns their names and
  prunes them on every run start, attached or detached, beside the run directories: once the run
  is dead and they are a minute old, keeping the newest ended run's log. A
  `detached-starting-<pid>.log` (the log before the run has a pid) goes once that `dev --detach` is
  dead and the file is a minute old. Removal is best effort, since `AppLogs` prunes as it opens.
- The parent resolves the config location once. It evaluates the config only to validate an
  explicit app or profile or to plan reuse of a live supervisor. `live-start.ts` shares this path
  with `start`. It requests missing apps in parallel and checks the requested rows together in
  the same session, including apps already starting. All waits share the original deadline.
  A vanished session fails the request.
- For a fresh run the parent waits on the registry entry whose `pid` is the child's,
  woken by `runs.json` or the report changing, the child's exit, or `watchRegistryFiles`' 2 s
  fallback. Whether the selection has an app to spawn is the child's to say (`expectApps`), so an
  empty `apps` list means "claimed", not "done". A config error reaches the parent as the child's
  exit. A child that exits 0 had nothing to keep running (every app reused), which is success; its
  exit is checked before the entry, which can outlive it.
- Failures come back in the report (`run-failure.ts`: cause, the step's last lines, setup warnings,
  what to run next), printed last, because agents read `dev | tail` and parsing the log put a
  kilobytes-long warning there instead of the cause. An app that crashed while starting reads
  `failed` before it is reported, so a settled run's down apps get `REPORT_GRACE_MS` for their
  reports.
- Still starting at the timeout exits 2, as `wait` does; a failure exits 1.
- With `--timing`/`--timing-json` the run also writes its breakdown into the report as `startup`.
  The run reports at `onReady`, after a `seed.afterApps`, so the parent waits for `startup` only
  when no seed is pending (`seedWaitVerdict`): asking for timing must never change when
  `dev --detach` returns. With a seed running it prints a hint and the document carries `seed`
  without `startup`. `--wait-seed` waits through that seed; a failed seed is exit 1.
- `--keep` is not passed on: the child learns it from `BUNCARGO_DETACHED` (`1` or `keep`) and
  records the idle limit the watchdog enforces
  ([run registry](./run-registry-and-sweep.md#detached-runs-that-end)).

### `stop`

A bare `stop` is `stop --all`, because agents and project docs write `buncargo stop` meaning "stop
my run". The terminal-run confirmation still applies: a detached run stops without asking; one in
another terminal is refused (exit 3) when there is no terminal to ask in. `down` is a hidden alias
(`resolveCommandAlias`) that hints at `stop`.

## Other commands

- **`run` and `exec`** (`commands/run.ts`): `run` is `exec` for the resolved tasks (the active
  profile's `tasks` applied); an unknown name a profile defines says which `--profile` runs it.
  Both load through `loadCommandEnv` (`commands/load-env.ts`), which inherits the checkout's active
  run's profile, ports, named URLs and captures from `runs.json` when `--profile` is omitted, and
  claims with the CLI's idle hold, not the library's keep-forever default. Extra argv goes through
  `withAppendedArgs` (`sh -c '<cmd> "$@"'`), so nothing is re-parsed. BuncargoBar calls
  `buncargo run` *unscoped*: a task needs only the checkout (the working directory), not a run.
- **`ci`** (`commands/ci.ts`) runs on `env.withSuffix("ci-<id>", { data: "tmpfs", ports: "assigned" })`
  and tears down with `removeVolumes: true`. The suffix is mandatory: on the shared project that
  teardown deletes the developer's database. The id is per run because two runs on one `-ci`
  project take each other's stack down mid-test, and tmpfs because a killed run's volume is
  nobody's to remove. A suffixed environment writes its own compose file (deleted after teardown),
  or it would overwrite the dev run's. Services publish on Docker-assigned ports, read back from
  the listing ([container runtimes](./container-runtimes.md)). The seed is forced: a CI database is
  never warm. A selection that cannot run it is refused before anything starts, over the same
  `planStart` closure preparation uses.
- **`help agents`** (`agents-guide.ts`) is the one copy of the agent guide and of the `AGENTS.md`
  block `setup --agents` keeps between `<!-- buncargo:start/end -->` markers. It lives in code so
  the guide matches the installed version. The core stays under 40 lines with the never-rules and
  failure recipes first; the rest is `help agents <topic>`, because agents read it through
  `| head -60` or a grep and never see what a long single page puts lower down.
- **`ports pin`** checks every port of the block (`withBindProbe`) and the claims before writing;
  `release` drops another checkout's claims under the claims lock, refusing while it has a live or
  held run.
- **`links`** (`commands/links.ts`, over `core/links.ts`) inspects links and pins an alias to a
  checkout in `<root>/.buncargo/links.json`, refusing self-pins and live checkouts running another
  project. `run-cli.ts` checks links before any side-effecting step (`--replace-stale`, port
  allocation, named hosts, prompts). `--with-links` (`dev-links.ts`) starts missing required
  upstream links with `buncargo dev --detach` without `--with-links` (no cycles) and with
  `BUNCARGO_DETACHED` stripped, and starts optional downstream links once this checkout's apps are
  ready.
- **`secrets`**: `check`'s exit codes (`SECRETS_CHECK_EXIT`) are an agent contract: 2 always means
  "log in" and wins over 3, because a login may fix the rest. No subcommand prints a value
  ([secrets](./secrets.md)).
- **`build --discovered`**: `discoverApps` (`src/config/discover-apps.ts`) marks its apps with an
  enumerable symbol because it survives spreads.

### `send` and `restart`

Both append a line per request to `<kind>/<session>` in the checkout state directory.
Opening the file can wake the run before the write. In `restart-requests.ts` a lock per kind
serializes the append, withdrawal and the rename that takes the batch. The supervisor retries
a busy lock without blocking and reads the renamed file outside the lock. A withdrawal that
leaves other requests replaces the file atomically so their waiters still see it as pending.

The run answers each id in `<kind>/<session>.replies/<id>`. A restart request nobody takes is
withdrawn (exit 3). `dev` reads the file from before its first spawn, so a pid means a reader
if there is one. Waits wake on the rename or the reply (`watchRegistryFiles`) with a 250 ms
fallback read. A replies directory a wait created is removed with it while empty.

- `send` reaches `output.screens`, so only an app with a pseudo-terminal reads keys.
- `restart` never writes the app's row: only the run knows a restart began, and a library
  `start()` records pids but reads no requests, so a row the command marked would stay `starting`
  forever. Answers: `began` (with `reseed` when the run reruns the seed after it), `failed`,
  `not-ours`, or, for an app the run left out (`dev-late-start.ts`), `started` with the apps it
  took on or `refused` (a service that will not start, a held lease, a preflight needing a terminal).
- A request that arrives before the run binds `output.startApp` (its seed after the apps, a later
  wave) is marked queued (`<id>.queued` beside the reply, so a reply file stays one answer) and
  awaits `RunOutput.whenStartAppBound()`; refusing it would be wrong, because the app exists and
  starts once it can. A queued request stays the run's after the command gives up. Its wait lasts
  until `--wait`'s deadline (counted from the request) while checking each second that the run's
  entry is live.
- With no run listing the app, the command asks the one run of the checkout that spawned apps
  (`runsThatCanStart`, shared with `status`), preferring one with the app's row, and asks for
  `--run` when there are several; that run's `not-ours` is "no such app" (exit 2). A left-out app
  already `starting` answers `started` with none, so a retry is not a restart.
- The answer waits out the app's `stopGraceMs`, since the old process stops first.
- `--wait` reads the row in `wait`'s loop through `rowAfterRequest`: only a pid newer than the one
  before the request, or a pid-less row once seen `starting`, because the `restarting` mark and the
  new pid are queued registry patches that can land after the answer. A name with no row is a
  reactive task, which has no readiness. With `reseed` it then waits for a seed that started after
  the request and follows this restart (`seedRerunVerdict`). A seed already recorded before the
  request is excluded even if its start and the request share a millisecond. Steps (new pid, `milestones` keyed by
  their `at` since the row keeps only the last 20, ready, the seed rerun) print once each, to
  stderr under `--json`. Exits 4–6 exist only for `--wait`.

### `wait`

`commands/wait.ts` has one loop, `pollRuns`: every mode, `--hold` and `restart --wait` read on each
rewrite of `runs.json` (`watchCheckoutRuns`, 2 s fallback for a run killed without writing). A
caught SIGINT/SIGTERM wins over what the read found; the deadline ends it only after the read had
its say. App modes differ only in an `AppWait` (`healthWait`, `stepWait`, `warmedWait`).

- `--step=<regex>` matches the row's `milestones` at or after `--since` (default: the wait's
  start). A `failed` step is checked before the pattern, so "functions failed to reload" never
  satisfies `--step=reload`. Steps are stamped by the run when it saw them, so a wait started right
  after an edit needs no `--since`, and one reaching back past the previous reload can match that.
- `--warmed` reads the newest run that spawned the app (a `reused` row records no steps) and
  matches its `warm` list against the current process's warm steps, earlier ones included.
- `--seed` reads no app: it judges the newest live run's latest `seed`, `pending` while it runs or
  while `seedPlanned` says one is coming, so a wait begun before the seed starts does not read "no
  seed". `sawRun` tells "it ended" from "there was none".

`status` lists each spawning run's left-out apps by the same `planLateStart` the run uses, from
the config and the run's rows, so the run publishes nothing extra for them. The seed is different:
no row says it still runs, so the run publishes `RunEntry.seed`.

### `sql`

- `commands/sql.ts` runs the preset's client inside the service's container through the adapter's
  `execArgv` (argv for the caller's own stdio). Because the client is in the container, psql's
  `-- -f file` is read on the host and fed to stdin. Piped stdin goes to psql unread (`-f -`), so a
  dump of any size or encoding passes through; `sql` reads it only for `--json`. Grouped options
  that do their own work (`-lqt`, `-tAc`) leave stdin alone.
- `--json` for Postgres wraps the query in `json_agg` only when `sql-statements.ts` reads it,
  outside strings, quoted identifiers and comments, as one `SELECT`/`WITH` that writes nothing;
  anything else, or anything uncertain, runs plain with a note, because a wrapped `UPDATE` or
  second statement is a syntax error quoting the wrapper. The user's text sits on its own lines (a
  trailing `--` comment would swallow the closing parenthesis), psql's `LINE n:` is shifted back,
  and the alias is read as `alias.*` (a bare `json_agg(q)` aggregates a column named `q`).
- `--create-scratch` always prefixes `scratch_`, so `--drop-scratch` cannot reach a database the
  project uses, and uses two `-c`s because `CREATE DATABASE` refuses the transaction one
  multi-statement `-c` becomes.
- A down database starts through `withStartedDatabase` (`commands/database.ts`, shared with
  `prisma`) with no idle hold, as `dev --up-only` leaves it: the command that uses the scratch
  database runs after `sql` exits, and a hold would stop it under a test suite.
- `exec --db` and `prisma --db` (`databaseOverrides`) check the database exists and refuse when
  nothing points at it, rather than run against the checkout's own data.

## Check and predeploy

`commands/check/` is `buncargo check`. `planCheck` (`plan.ts`) is pure: config, files, mode and
`CheckRun` in, named steps out; the command filters (`--only`, `--skip`), lists or runs them
(`runner.ts`).

- `check` is read-only unless `--fix` (alias `--write`), which `--staged` refuses.
- With `check.docs.paths`, `check docs` sends the distinct missing paths across all Markdown
  files to one `git check-ignore`, keeping trailing slashes for directory rules.
  For groups of 64 to 1,024 plain names that fit in 16 KiB, passing them after `--` lets
  Git scan the index once. Other groups use NUL-delimited input and output via `--stdin -z`,
  including paths Git might quote.
  If Git rejects a batch, Buncargo separates paths beyond symlinks and retries the rest
  together. If the batch still fails, `git ls-files --stage -z` identifies submodules
  even when they have no checkout. Paths inside them get individual checks too.
  When Git cannot list the index or too few paths remain to group, an empty ignore
  query tests whether retries can work at all. Outside a repository this avoids
  a failed process per file. Other unresolved paths each get a separate check.
  Only successful Git queries determine which files are ignored. Setup uses the same
  recovery for generated files. Checkout file sync refuses the whole batch on failure.
- Step names are the filter's contract: a chunked step (`biome (200 files)`) keeps one name, and a
  gate named like a built-in step or an earlier gate is refused.
- The same `--only` and `--skip` filter that selects plan steps decides whether to look
  for tests at all. `testsFor` groups ordinary sources under one test glob per directory.
  A test like `a.b.c.test.ts` matches a changed source named `a.b.c`,
  `a.b` or `a` before its extension. When several folders are involved it lists each
  shared ancestor once, then scans each known directory directly. Symlinks, missing or
  inaccessible directories and paths with glob syntax or hidden entries still go through
  Bun's root-based glob. Changed tests and `testAlso` join the same set before
  `testExclude`, existence checks and sorting.
- Deferred tests (`check.testDeferred`) count as a pass with a count, not a skip that reads
  `PASS` when every database test was skipped, and not a failure in every repo with database tests.
- Steps run one at a time, output buffered: one line per step and the failure's tail. The first
  failure stops the run unless `--keep-going`, because agents read output only when the process
  ends. The last line alone is the verdict, exactly `PASS` or `FAIL: <step names>`, with each
  failure's rerun command above it: agents read `check | tail`.
- The typecheck is spawned as `buncargo typecheck --changed` (`buncargoCli()`), so it takes a check
  slot and reads `typecheck.concurrency` as a typecheck run by hand does. A root-wide file selects
  every gate, as it selects every workspace (`isRootWideFile`).

Passes are reused (`core/check-passes.ts`, `<root>/.buncargo/check-passes.json`) within 30 minutes
on the same working tree, so a change does not pay for the same typecheck on its own, in `check`
and in the hook's `check --staged`.

- The tree is `HEAD`'s plus the content of every path `git status` lists, untracked included and
  staging ignored. Steps read files on disk, never the index, so the tree `check` passed on is the
  tree its pre-commit hook sees after `git add`.
- A pass is keyed by the command's words and working directory. `--fix` is a distinct key, so a
  writing pass is never taken for a read-only one.
- The typecheck step itself is never reused (which workspaces `--changed` selects depends on the
  merge base, which the tree does not hold); `buncargo typecheck` reuses per workspace job and
  takes its check slot only once a job has to run, or a fully reused hook would queue behind other
  checkouts' typechecks.
- A pass is recorded only when the tree after the step is the tree it started on (a formatter that
  wrote, a gate's `fix`, an edit during the run).
- Ignored files are not in the tree: `node_modules` is covered through the tracked `bun.lock`; a
  generated client is not, which is what the 30 minutes, `reuse: false` and `--no-reuse` are for.
  CI never reuses: a self-hosted runner keeps its checkout.

`commands/predeploy.ts` runs on a deploy host: it never builds an environment, so the migrations
and seed see only the host's variables. It reuses `migrationsFor` without `requiredServices`
filtering. It fails closed: an environment no variable names is not seeded, because the default
seed is the dev one (a known admin password on a deploy is the failure). It is not an
auto-install command: a deploy image's install layer comes from a cache older than its
`bun.lock`. A config that fails to import is an error: migrating with half a config is worse than
failing the deploy. `loader/config-settings.ts` is the one loader for config-only commands.

## Typecheck

`src/typecheck/typecheck.ts` runs a real process pool (`execAsync`); `scheduling.ts` orders it
longest-first (cached durations, then file count). Never shell out to
`bun run --filter --parallel typecheck`: Bun's workspace graph serializes dependents. The config's
`typecheck` key is read by importing the module, never building an environment; an `include`
entry with nothing to check is a failure, not a skip. `project-tsc.ts` finds the project's own
`tsc`. `--bail` (what `check` passes) reorders the pool (`orderForFirstFailure`): the longest jobs
start first in all but one slot, which takes the rest shortest-first, so a quick workspace's error
is not held behind every long job.

`--changed` checks for root-wide filenames before matching individual workspaces.
`src/typecheck/changed.ts` builds a set of workspace and included paths once per diff.
It walks each changed file's parent directories from nearest to farthest. An included
root (`.`) is the fallback. It follows dependents through packages without a typecheck
script and keeps every selected job in the original order.
