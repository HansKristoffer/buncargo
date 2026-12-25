# Buncargo reference

## CLI reference

```bash
bunx buncargo dev                 # Start containers + selected apps
bunx buncargo dev --config=path   # Load an explicit external dev.config.ts (or set BUNCARGO_CONFIG)
bunx buncargo dev api web         # Named apps plus transitive requiredApps (--apps=api,web too)
bunx buncargo dev --profile=full  # Apply profiles.full (apps, env and secrets overrides)
bunx buncargo dev --no-tui        # Prefixed lines instead of the terminal UI
bunx buncargo dev --detach        # In the background; returns once the apps are up
bunx buncargo dev --detach --keep # Same, without the 2-hour idle limit
bunx buncargo dev --detach --json # Same, the outcome as one JSON document
bunx buncargo dev --detach --wait-seed --wait-warmed --json # Wait for apps, seed, and warm routes
bunx buncargo start admin --wait --warmed --json # Add apps/profile to the live run
bunx buncargo dev --no-watch      # Ignore the apps' watch config for this run
bunx buncargo dev --with-links    # Also start missing linked repos in the background
bunx buncargo dev --attach=expoApp
bunx buncargo dev --expose
bunx buncargo dev --expose=api
bunx buncargo dev --up-only
bunx buncargo dev --migrate
bunx buncargo dev --seed
bunx buncargo dev --down
bunx buncargo dev --down --all    # Remove every buncargo env you started on this machine
bunx buncargo dev --reset
bunx buncargo dev --reset --yes   # Without a terminal, --reset and --down --all need --yes
bunx buncargo dev --takeover        # Stop apps running elsewhere, run them here
bunx buncargo dev --keep-containers
bunx buncargo dev --replace-stale   # First remove this checkout's stacks under an old projectPrefix (keeps volumes)
bunx buncargo dev --watchdog-timeout=5
bunx buncargo dev --no-docker-autostart
bunx buncargo dev --no-hosts
bunx buncargo dev --runtime=apple  # Run services on Apple container
bunx buncargo dev --timing         # Entry through app readiness, including preparation
bunx buncargo dev --timing-json    # Same measurements and numeric counters as JSON
bunx buncargo dev expoApp -- --clear
bunx buncargo ls                    # Every buncargo environment on this machine (`--json` supported)
bunx buncargo runs                # What is running on this machine
bunx buncargo runs --json         # Same, machine-readable
bunx buncargo stop api            # Stop one dev server (`--json` supported)
bunx buncargo stop postgres       # Stop one service's container
bunx buncargo stop --all          # Stop this checkout's whole run
bunx buncargo stop                # Same as stop --all
bunx buncargo start admin web --wait # Add apps (or --profile=<name>) to the live run, or boot a fresh detached run (`--warmed`, `--json`)
bunx buncargo restart shopify     # Start a stopped app of a running dev again
bunx buncargo restart mobile      # Start an app the running dev left out
bunx buncargo restart api --wait  # Return once the new process is ready (`--warmed` also waits for warm paths)
bunx buncargo logs                # Every app's output from the current or last run (`--tail`/`-n`, `--json`)
bunx buncargo logs shopify --errors --tail=50 -f --since=5m
bunx buncargo expo sim            # Open the Expo app in this checkout's own simulator
bunx buncargo status              # One line per app (its last step under it, and the seed) first, its labelled values, then ports, containers (with services) and hosts
bunx buncargo status --json       # The same as one object, its live runs (app states, each service's `container.name` for `docker exec` or `container exec`) first
bunx buncargo status --fast --json # Instant status skipping container listing, port probing and log scanning
bunx buncargo sql                 # psql (or clickhouse-client) in this checkout's container
bunx buncargo sql -c "select count(*) from users" --json
bunx buncargo sql redis -c "GET key"
bunx buncargo sql --create-scratch=migcheck   # Empty scratch_migcheck; prints its URL
bunx buncargo sql --drop-scratch=migcheck
bunx buncargo sql --db=scratch_migcheck -c "select 1"   # An existing database, as it is
bunx buncargo sql --db=scratch_migcheck --url  # Its URL
bunx buncargo sql -- -tA -f query.sql          # psql flags after --; -f reads a host file
bunx buncargo ports               # This checkout's ports, and every checkout's offset
bunx buncargo ports pin 2500      # Keep this checkout on offset 2500
bunx buncargo ports release --root ../old-worktree   # Drop another checkout's claims
bunx buncargo ports release --idle=7d   # Free the blocks of checkouts not started for a week
bunx buncargo send expoApp i      # Type into an app that has a terminal of its own
bunx buncargo doctor
bunx buncargo doctor --fix
bunx buncargo doctor --profile=functions   # Check that profile's apps, integrations and secrets scopes
bunx buncargo hosts install
bunx buncargo hosts install --force   # Also replace a newer daemon another project installed
bunx buncargo hosts status
bunx buncargo hosts sync
bunx buncargo hosts prune
bunx buncargo hosts daemon      # Run the proxy in the foreground
bunx buncargo hosts uninstall
bunx buncargo bar install         # Install the macOS menu bar app
bunx buncargo bar status
bunx buncargo env
bunx buncargo env --profile=dev          # Apply profiles.dev env overrides
bunx buncargo env --get ports.api
bunx buncargo env --get DATABASE_URL   # Any variable the apps get
eval "$(bunx buncargo env --export)"   # All of them, as shell exports
bunx buncargo env set REDIS_URL=http://localhost:8779   # Override one for this checkout
bunx buncargo env unset REDIS_URL
bunx buncargo url                 # Every URL this run knows, by name: apps, services, captures
bunx buncargo url postgres        # A service's URL; its connection URL when it has no HTTP one
bunx buncargo url api --local     # Prefer loopback even with a named host, remote host or public tunnel
bunx buncargo url "functions inspector"  # A labelled host:port a debugger attaches to (firebase({ inspectFunctions }))
bunx buncargo open                # The primary app; or `open <name>` from `url`
bunx buncargo open shopify previewUrl  # An app's captured URL (what its action key opens)
bunx buncargo exec -- bun scripts/maintenance.ts
bunx buncargo exec --app=api -- bun scripts/inspect-runtime.ts
bunx buncargo exec --db=scratch_migcheck -- bun test   # Database URLs point at another database
bunx buncargo prisma <args>
bunx buncargo prisma migrate-check  # Fail when migrations and schema differ
bunx buncargo prisma migrate reset --yes  # Destructive: needs --yes without a terminal
bunx buncargo prisma migration new add_orders  # Write a migration and print its path, no terminal needed
bunx buncargo prisma migration check  # Fail on migration timestamps out of order with the base branch
bunx buncargo prisma --db=scratch_migcheck migrate deploy  # Against a scratch database (Prisma 8: `db migrate --no-advance-ref`)
bunx buncargo wait --app=api --hold   # Block until an app is healthy (and stay)
bunx buncargo wait --app=firebase --step="functions reloaded"  # Until an app records a step
bunx buncargo wait --app=admin --warmed       # Until every path of an app's warm list is warmed
bunx buncargo wait --seed                     # Until the run's seed (after its apps) ended
bunx buncargo dev --detach --wait-seed        # Start, and return once the seed after the apps ended
bunx buncargo generate            # Render generatedFiles without starting anything
bunx buncargo build --discovered  # Every discovered app's build, in order
bunx buncargo secrets ls --app=api [--profile=dev]   # Key names and their source, never values
bunx buncargo secrets check --json [--profile=dev]   # Is every Infisical scope readable? Exit 2: log in
bunx buncargo files status        # Each checkout file: in sync, local edits, ...
bunx buncargo files save          # This checkout's copies to the file store
bunx buncargo files pull --force  # The file store to this checkout, over local edits
bunx buncargo files diff .env.local  # Keys that differ, never values
bunx buncargo files merge .env.local # Your edits and the store's changes, key by key
bunx buncargo files export | ssh box 'cd app && bunx buncargo files import'
bunx buncargo links                 # Inspect cross-repo links, live targets, URLs and exported env
bunx buncargo links --json --check  # Same as JSON; exit 1 if a required link is down or any link is ambiguous
bunx buncargo links pin backend ../backend   # Pair this checkout with a specific worktree of a linked repo
bunx buncargo links unpin backend   # Clear the pin and return to auto-discovery
bunx buncargo shopify env         # An integration's own commands
bunx buncargo shopify login       # Log the Shopify CLI in
bunx buncargo shopify link --config=local  # Link a toml without losing it
bunx buncargo run                 # List tasks
bunx buncargo run db:seed -- --dry-run
bunx buncargo setup               # Run the fix of every failing check
bunx buncargo setup --agents      # Keep a buncargo block in AGENTS.md
bunx buncargo ci --migrate --seed -- bun test
bunx buncargo typecheck
bunx buncargo typecheck --changed  # What this branch can break
bunx buncargo typecheck --group=web  # One typecheck.groups selection (a CI job)
bunx buncargo check               # Read-only check: format, Biome, typecheck, gates and nearby tests
bunx buncargo check --fix         # Apply formatter, Biome and gate fixes in place (--write is an alias)
bunx buncargo check --staged      # The pre-commit hook: staged files, no writes
bunx buncargo check --all         # Every check but the tests (lint)
bunx buncargo check docs          # Only Markdown links and documented commands
bunx buncargo check --list --json # The steps this change would run, by name
bunx buncargo check --skip=typecheck  # Every step but these (--only=<names> for just these)
bunx buncargo check --keep-going  # Every failure in one run, not only the first
bunx buncargo predeploy           # Before a deploy: migrate, then seed when predeploy.seed says so
bunx buncargo slot -- bun test      # A heavy command in a check slot
bunx buncargo help
bunx buncargo help agents         # The guide for AI agents working in a checkout
bunx buncargo help agents db      # One topic of it (`all` prints every topic)
bunx buncargo help agents exits   # Every command's exit codes and JSON documents
bunx buncargo version
```

Every command takes only what its `--help` lists, and exits 1 naming anything else: an unknown flag, a
value on a flag that takes none (`--detach=1`), a flag that needs a value given without one (`dev
--profile`), a flag given twice, or an argument too many. A value that starts with `-` is written with
`=` (`--command=-1`). A flag with an optional value takes it only after `=`: `dev --expose=api` exposes
`api`, while `dev --expose api` exposes every `expose: true` target and starts only `api`. `-h` and
`--help` print a command's options and exit codes on every command and subcommand (`files pull --help`),
whatever else is on the line. `buncargo help agents exits` lists the exit codes beyond 0 and 1 for
every command, and the JSON documents they print.

Inside a project, the CLI runs the project's own buncargo. When `bunx buncargo` reaches a
different version (a global install, because the checkout has no `node_modules/.bin`), it prints
one line and hands over to the version in the project's `node_modules`, with the same arguments.
A checkout without `node_modules` (a fresh worktree) installs itself before any command, and one
whose lockfile (`bun.lock`, `pnpm-lock.yaml`, `yarn.lock`, or `package-lock.json`) changed since
its last install (a branch switch) before a command that runs the project (`dev`, `run`, `exec`,
`slot`, `prisma`, `build`, `generate`, `typecheck`, `check`, `ci`, `setup`; never `stop`, `status`,
`logs`, `predeploy` or the menu bar's buttons): the CLI prints one line, runs that package
manager's frozen-lockfile install (the project's postinstall scripts included, its output on stderr
so `--json` stays clean), and then runs the command. Before it installs, it reads the checkout's `.npmrc`
(with Yarn also `.yarnrc.yml`; not `~/.npmrc`, whose tokens are often for registries the project
never uses) for `${NAME}` references without a fallback (`${NAME?}` and `${NAME:-default}` are
optional): when one names a variable that is unset or empty (a private registry's token that is not
exported), it does not install and names the variables and the file, because an install that fails
halfway leaves `node_modules` partly unlinked. `BUNCARGO_SKIP_INSTALL=1` starts on the existing
`node_modules` instead, with a warning that the dependencies may be stale; without `node_modules`
it stops with the install command. When the install fails, it stops with the install's output,
says that `node_modules` may now be partly unlinked, and prints the checkout's install command to
run until it succeeds. A checkout whose `node_modules` lacks
the project's buncargo (removed, or added to the lockfile since) installs the same way before a
command that runs the project and then hands over to it; other commands stop with the install
command. A project without a lockfile whose `package.json` lists
buncargo but has none installed stops and asks you to install it, with the install command of the
package manager that owns the workspace root (`pnpm install` in a pnpm monorepo, even from a
sub-package), instead of running a version the project did not choose.

`buncargo env` prints JSON (`portOffset`, `portOffsetProvenance`: `hash` | `claim` | `env` | `shifted` | `unallocated`), including `vars`: the variables `exec`, tasks and the apps are given, without their Infisical secrets. `--get ports.api` prints one raw value for scripts, and a bare name (`--get DATABASE_URL`) reads from `vars`. `--export` prints `vars` as quoted `export` lines.

`buncargo dev --detach` starts the run in its own session, with its output in `.buncargo/logs/detached-<pid>.log` (`.buncargo/logs/detached.log` links to the newest run's) and the apps' in their run directory, and returns once every app has come up or failed: exit 0 when all are up, or when every selected app already runs elsewhere and is reused (attached `dev` exits 0 on that too); 1 when one is not up (the others keep running) or the run failed; 2 when apps are still starting after 10 minutes (the run keeps going; `buncargo wait --app=<app>` waits on). The log of the last detached run that ended is kept until a later one has ended too; every `dev` start, attached or detached, removes the older ones, as it removes run directories beyond the last ten. A failure ends the output with one block: what failed in one line (the app, the seed or the step), its last 20 lines of output, the setup checks that warned before the start, and what to run next (`buncargo logs <app>`), so `dev --detach | tail` shows the cause. Attached `dev` ends a failed start with the same block. Stop it with `buncargo stop`: a detached run is recorded as such, so `stop` does not ask for confirmation the way it does for a run in another terminal. It is the way to run `dev` from an agent or a script. `dev --detach --wait-seed` also waits for a seed that runs after the apps (`seed.afterApps`, or `beforeApps: false`), so an agent starts and seeds in one command: it exits 1 when the seed failed, as `buncargo wait --seed` does, with the seed as the failure block (the apps keep running), and 2 when the seed is still running after 10 minutes. A run with no such seed returns as without the flag. `dev --detach --json` prints the outcome as one JSON document instead, with the same exit code: `{ version: 1, outcome: "up" | "finished" | "failed" | "timeout", exitCode, pid, log, apps: [{ name, status, url, loopbackUrl }], services: [{ name, status, url, loopbackUrl }], portOffset, profile?, hostsWarnings, linkWarnings, failures, idleLimitMs, seed?, startup? }`, `seed` being the run's seed after its apps as it stood when the command returned (`status` `running`, or how it ended with its `durationMs`; absent while the run has planned it but not begun), and `startup` the `--timing` breakdown (`{ totalMs, phases, counters }`) when timing was asked for and the run had reported it: a run reports it once ready, its seed included, so it is absent while the seed still runs unless `--wait-seed` waited for it. `hostsWarnings` says why named URLs fell back to `localhost:port`, which the run reports itself; `failures` holds each failure block (`cause`, `step`, `output`, `hints`, `next`).

When a compatible run is already active, `buncargo dev --detach` reuses it and waits for the
requested apps, including any still starting. `buncargo start <app>...` adds apps to
that run and returns once the supervisor answers. Add `--wait` to wait for readiness or
`--warmed` to include the requested apps' warm routes. On a live run the wait exits 4 if an app
fails, stops or the run ends, and 5 if the timeout expires. `--timeout=0` waits indefinitely.
With no active run, `start` launches a fresh detached run.

A detached run stops by itself after 2 hours idle: no request through buncargo's named-hosts proxy to this checkout, no open connection to one of its apps' ports (a browser tab's HMR socket, a client on `localhost:port`), and no `buncargo` command run in it. `buncargo runs` and `ls` show the time left (`runs --json` gives it as `idleStopsAt`), and once the watchdog has stopped a run, `stop` and `ls` say so and why. While a `dev` in a terminal runs in the same checkout, the detached run is left alone, since that run may be serving from its apps. `dev --detach --keep` turns the limit off. Tailscale mode (`BUNCARGO_HOSTS=tailscale`) gives detached runs no limit. When neither the hosts daemon's request counts nor the machine's open connections can be read, the limit is not enforced; with named hosts on, `buncargo hosts install` updates a daemon too old to count requests. A detached run whose checkout has been deleted for 10 minutes is stopped too, `--keep` or not. A run in a terminal is never stopped either way.

`buncargo sql --create-scratch=<name>` drops and recreates an empty Postgres database `scratch_<name>` in this checkout's container and prints its URL alone on stdout, so `DATABASE_URL=$(buncargo sql --create-scratch=migcheck) bun test` works. When the database service is down, it starts that one service first (no apps, no other services), and leaves it running as `dev --up-only` does. `--drop-scratch=<name>` drops it. The prefix is always added, so neither can touch a database the project uses. A scratch database lives in the checkout's volume: `dev --reset` and `prune` remove it with the rest.

`buncargo sql [service]` runs the service's own client inside this checkout's container, with the credentials from the config: `psql` for Postgres, `clickhouse-client` for ClickHouse, `redis-cli` for Redis. Without a service it picks the first Postgres or ClickHouse one. `-c <query>` runs one query. Without `-c`, SQL piped on stdin or in a heredoc runs as a script that stops at the first error, with a non-zero exit. Arguments after `--` go to the client (`-- -tA`, `-- -v ON_ERROR_STOP=0`); psql's `-f <file>` reads the file on the host and feeds it in, since the client runs in the container (an `-o` file or `\i` would be the container's). `--db=<database>` connects to another database of this checkout's Postgres without touching it (a scratch database is `scratch_<name>`), and `--url` prints the URL of that database, or of the service's own, without connecting.

`--json` prints the rows of one `SELECT` or `WITH` query as a JSON array (Postgres) or JSON lines (ClickHouse), from `-c`, `-f` or stdin. Postgres SQL that is not a single row-returning query (an `UPDATE`, several statements, a psql meta-command) runs as plain SQL instead, with a note on stderr. Errors quote your own SQL and line numbers.

When the database is not running, `sql` exits 1 and says to start it with `buncargo dev --up-only`, which returns once the containers are up and needs no `--detach`.

Without a terminal, `dev --reset` (which deletes the checkout's volumes) and `dev --down --all` (which stops every checkout's run) refuse unless `--yes` is passed; in a terminal they ask first. CI is exempt.

`buncargo help agents` prints a short guide for AI agents working in a checkout: the rules, the commands to use and what to do when something fails, under 40 lines. `buncargo help agents <topic>` prints one topic in full (`start`, `runs`, `env`, `db`, `ports`, `logs`, `check`, `files`, `share`, `fail`, `config`), and `help agents all` all of them. `buncargo setup --agents` adds (or updates) a short block in the project's `AGENTS.md` that states the rules agents most often miss and points at the guide.

`buncargo typecheck` runs each workspace's own `typecheck` script in parallel (longest job first), plus the root `dev.config.ts` on its own. That file belongs to no workspace, so nothing else checks it. Default concurrency is the CPU count, capped at 4 locally and in CI at one process per 3.5 GB of memory (2 on a 7 GB runner, the CPU count on a large self-hosted machine); override with `--concurrency=N`, then `BUNCARGO_TYPECHECK_CONCURRENCY`, then `typecheck.concurrency` in the config, in that order, so a CI runner sizes itself over the config's local value. `--only=platform` (path or basename) checks one workspace. `--changed[=<ref>]` checks only what the branch can break: the workspaces holding files changed since the merge base with `<ref>` (default `origin/HEAD`, then `origin/main`, then `main`), committed, uncommitted, untracked or deleted, plus every workspace that depends on one of them through `package.json`, transitively. A root `package.json`, lockfile, `tsconfig*.json` or `dev.config.ts` among them checks everything, the root config included; otherwise the root config is skipped. `--bail` stops at the first workspace that fails: the checks still running are terminated, and the shorter workspaces start first beside the longest one, so a two-second workspace's error is not held behind a thirty-second one. A workspace that passed on this exact working tree in the last 30 minutes is not checked again, and its line names the run it passed in; `--no-reuse` checks it anyway, and CI always does (see [check](#buncargo-check-and-buncargo-predeploy)).

A typecheck holds one of the check slots while it runs (`BUNCARGO_CHECK_SLOTS`, default 3, `0` turns the cap off). The slots are shared by every checkout of one user on the machine, in `~/.buncargo/check-slots/`. Coding agents in many worktrees otherwise start several native `tsc` runs at once, each peaking at several GB, and run the machine out of memory. A typecheck that finds every slot taken prints who holds them and its place in line, and waits for up to 15 minutes, repeating that line every 30 seconds; past that it runs without a slot and says so. `buncargo status --json` shows the slots as `checkSlots`: the capacity, the holders and how many checks wait. A slot is a kernel lock on a file, so a killed holder's slot frees at once. `buncargo slot -- <command>` takes a slot for any other heavy command, such as a test suite, and runs it with the shell's own environment; `exec --slot` does the same with the checkout environment added. Their children see `BUNCARGO_CHECK_SLOT`, so a `buncargo typecheck` inside does not wait for a second slot. CI takes no slot. The config run generates `.buncargo/config-typecheck.tsconfig.json` and records durations in `.buncargo/typecheck-timings.json` and passes in `.buncargo/check-passes.json`; keep `.buncargo/` in `.gitignore`.

Workspaces are discovered from the root `package.json` `workspaces` (else `apps/*`, `packages/*`, `modules`), keeping those whose `package.json` has a `typecheck` script. `typecheck` in `dev.config.ts` changes that set:

```typescript
typecheck: {
	include: ["scripts", "tools/*"], // checked beside the discovered workspaces
	exclude: ["legacy", "packages/old-*"], // left out: path, glob or basename
},
```

`include` takes directories relative to the root, globs allowed: a root `scripts/` folder, a package outside `workspaces`. Each runs its own `typecheck` script when its `package.json` has one, else `tsc --noEmit -p tsconfig.json` with the project's TypeScript. An entry that matches no directory, or a directory with neither a script nor a `tsconfig.json`, fails the typecheck instead of being skipped. `exclude` removes workspaces, discovered or included, by path, glob or basename (like `--only`). Both are validated with the config; absolute paths and paths leaving the root are rejected. `buncargo typecheck` reads only this key of the config module, without building an environment; a config that fails to import is a warning there, since its own typecheck reports the problem.

`typecheck.scripts` names the `package.json` scripts that check a workspace, as in `scripts: ["typecheck", "typecheck:e2e", "typecheck:node"]` (default `["typecheck"]`). A workspace with any of them is discovered, and each one it has is its own job in the pool, `--changed` and the check slot, reported as `apps/web#typecheck:e2e` after the first script.

`typecheck.concurrency` sets the default `--concurrency`. `typecheck.groups` names selections for `--group=<name>`, so CI can split the check across runners without listing workspaces; a new workspace joins the group that excludes rather than lists:

```typescript
typecheck: {
	concurrency: 2,
	groups: {
		platform: { only: ["platform"], rootConfig: false },
		rest: { exclude: ["platform"] }, // everything else, the root config included
	},
},
```

From code, `runWorkspaceTypecheck(options)` (exported from `buncargo/api`) runs the same checks and resolves to a `TypecheckResult`; it takes the flags above as `concurrency`, `only`, `changedFiles`, `include`, `exclude` and `bail`, and reuses passes only when given `reuse: { by: "<what a later run calls this one>" }`. Pass `signal` (an `AbortSignal`) to cancel a run: the checks it started are terminated with their child processes, none is started after, and the promise rejects with the abort reason. `buncargo typecheck` does this on Ctrl-C or `SIGTERM` and exits 130 or 143.

## Execute with the checkout environment

Use `exec` for maintenance scripts and tooling that need the checkout's allocated
URLs and environment:

```sh
bunx buncargo exec --cwd=packages/prisma -- bun seed.ts --profile=internal
```

Shared generated values are always available. `--app` adds that app's environment
overlay and uses its configured directory; otherwise the working directory is the
repository root. An explicit relative `--cwd` resolves from that root, including
when the command is launched inside a workspace. `--profile=<name>` applies that
profile's `env`, `secrets`, and `links` overrides; when `--profile` is omitted
and this checkout has an active run in `~/.buncargo/runs.json`, `exec` (and
`run` and `env`) automatically inherit that active run's profile, live allocated
ports, active named URLs, and captured values instead of falling back to the
`default` profile.

`--db=<name>` points every variable whose URL names this checkout's Postgres
database (same host, port and database, such as `DATABASE_URL` and a
`DATABASE_URL_DIRECT`) at database `<name>` on the same server, keeping the
user, password and query string; a shadow database's URL keeps its own. The
database must exist: `buncargo sql --create-scratch=<name>` makes one, as
`scratch_<name>`. The rewritten names go to stderr. With nothing to rewrite, or
the database missing, `exec` exits 1 without running the command.

`--slot` runs the command inside one of the check slots (see
[typecheck](#cli-reference)), for checks heavy enough to crowd out other
checkouts that also need the checkout's URLs or secrets. A command that must
not see them, such as a unit test suite that mocks Redis unless `REDIS_URL` is
set, takes its slot with `bunx buncargo slot -- bun test` instead, which adds
nothing to the environment.

The required `--` separates buncargo options from unchanged child arguments.
Invoke a shell explicitly for shell syntax, for example `-- sh -c 'command1 && command2'`.
Standard streams, interrupt signals and the child's exit status propagate to the
caller. Exec does not start apps or infrastructure, migrate, generate, or seed.

Exec and environment reads reuse persisted checkout ports without probing
running services as foreign occupants. On a cold checkout, they compute a
deterministic allocation without starting infrastructure or writing the allocation;
those endpoints are a preview until `dev` resolves conflicts and persists them.
Read-only commands retain existing persisted endpoints across base-port edits;
new keys use the persisted offset until startup reconciles. `buncargo prisma`
starts the database, so it allocates and claims the block first, as `dev` does.
An explicit `BUNCARGO_PORT_OFFSET` overrides allocation.

Programmatically, `env.exec(["bun", "scripts/maintenance.ts"], { app: "api", cwd: "." })`
uses the same environment and directory rules. String commands use a shell; argv
arrays preserve each argument. It returns `{ exitCode, stdout, stderr }` and throws
on failure unless `throwOnError: false` is supplied.

## Checks, tasks and profiles

```typescript
import { defineDevConfig, exists, service } from "buncargo";

export default defineDevConfig({
	projectPrefix: "shop",
	services: { postgres: service.postgres() },
	apps: {
		shopify: { port: 3000, devCommand: "bun run dev", cwd: "apps/shopify" },
		api: { port: 4000, devCommand: "bun run dev", cwd: "apps/api", requiredServices: ["postgres"] },
		forecastService: { port: 4100, devCommand: "bun run dev", cwd: "apps/forecast" },
	},
	setupChecks: [
		{
			name: "GraphQL types",
			check: () => exists("packages/shopify-admin-graphql/graphql/generated"),
			fix: "bun run graphql-codegen",
		},
	],
	tasks: {
		"shop:seed": {
			command: "bun scripts/shop-seed.ts",
			description: "Seed the dev store",
			app: "api",
			requiredServices: ["postgres"],
		},
	},
	profiles: {
		default: { apps: ["shopify"] },
		full: { apps: ["shopify", "forecastService"] },
		api: { apps: ["api"] },
	},
});
```

**Setup checks** (`setupChecks`) are preconditions of the checkout. `buncargo dev` runs the fast ones before it starts anything and stops with each failing check's fix, instead of failing deep inside whichever app imports the missing file first. `buncargo setup` runs all of them: core checks (Bun matches `.bun-version`, the container runtime is up, `.buncargo/` and `gitignore: true` generated files are ignored, Infisical is readable, the Prisma client matches the schema; not on Prisma 8, whose contract is committed), then the config's, then the integrations' (Shopify: CLI version, login, link, `web_directories`, tomls agreeing). It offers each fix in turn, runs them all with `--yes` or in CI, and checks again. It is idempotent. `buncargo doctor` lists them too. A check returns `true`, `false` or `{ ok, detail }`; `fix` is a command or a function; `fast: false` keeps an expensive check out of `dev`; `severity: "warning"` reports without failing (`doctor` marks it `⚠ warning:`, not `✓`). A check that throws counts as failed. `exists(path)` resolves against the monorepo root, whatever directory `dev` was started from.

**Tasks** are the finite commands a project runs on demand or reactively during `buncargo dev`. `buncargo run shop:seed` is `exec` with that app's env, secrets and working directory, after starting `requiredServices` (and their Compose dependencies) if they are down. Set `secrets: false` on a task to skip Infisical (faster startup and offline execution for local-only tasks), or pass a `SecretsScopeInput` to override the task's Infisical scope. When `--profile` is omitted and this checkout has an active run in `~/.buncargo/runs.json`, `buncargo run` inherits the active run's profile, live ports, named URLs, and captures (pass `--profile=<name>` to override). Services a task starts are held on the same idle timer as a `dev` run's. Arguments after `--` are appended to the command without being re-parsed by the shell (passing an unknown flag after the task name suggests inserting `--`). `buncargo run` alone lists the tasks, `buncargo help` shows them too, and BuncargoBar puts a run button next to each one. A task runs behind the [egress guard](#egress-guard) when it sets `egressGuard: true`, or when it borrows a guarded app's env with `app` and does not set `egressGuard: false`; `buncargo run` starts a proxy of its own for it with the config's rules, since a run's proxy belongs to that run's process.

Tasks can also run **reactively** during `buncargo dev` (and library `env.start()`) for finite codegen workflows such as OpenAPI client generation against a running local backend:

```typescript
export default defineDevConfig({
	projectPrefix: "myapp",
	services: {},
	apps: {
		core: {
			port: 8080,
			devCommand: "pnpm run dev",
			healthEndpoint: "/health",
		},
	},
	tasks: {
		"gen:core-client": {
			description: "Regenerate OpenAPI client from the local core backend",
			command: "pnpm bb:gen-core",
			// Runs once `core` is healthy on initial boot, and again whenever `core` restarts and becomes healthy
			onAppReady: ["core"],
			// Optional: also re-run when local schema files change (disabled by `buncargo dev --no-watch`)
			watch: { paths: ["packages/schemas"], ignore: ["**/generated/**"], debounceMs: 250 },
		},
	},
});
```

- **Triggers:** `onAppReady` waits until every listed app is healthy on initial boot and re-runs whenever any of those apps restarts and becomes healthy again (e.g. a Fastify server restarts after a Zod route edit and the task fetches `$CORE_LOOPBACK_URL/docs/yaml`). `watch` runs the finite command when watched files change (exit code `0` is success, never a crashed worker; disabled by `--no-watch`); its `paths` are relative to the task's `cwd`, else its app's `cwd`, else the root (see [watching files](#watching-files)). Both can be combined on one task, and any reactive task can also be triggered manually via `buncargo run <name>` or by pressing `r` in its TUI pane.
- **Single-flight & non-fatal:** When triggers fire while a task is already running, buncargo coalesces them into at most one follow-up run so generators never overlap. Failures (e.g. a mid-edit syntax error) report in the task's TUI pane (`exit <n>`) and `.buncargo/logs/<run>/<name>.log` without killing the dev session, and recover on the next trigger.
- **Environment:** Each run receives the resolved run environment (active profile, Infisical secrets, live loopback and named URLs of the running apps), behind the run's egress guard when the task is guarded (`egressGuard: true`, or a guarded `app`). Reactive task names cannot collide with `apps.<name>`, `services.<name>`, or the reserved log names `buncargo`, `seed`, and `egress`.

**Profiles** replace a `dev:*` script per combination of apps or environment mode (such as local emulators vs cloud dev). A profile may set any of these, and `{}` is the base config with nothing overridden:

- `apps`: the apps to run, plus their `requiredApps`, like `--apps`. `"all"`, or no `apps`, runs every app, the apps integrations add included.
- `env`: static values or an `(ports, urls, ctx) => ...` builder composed over the config's `env`; setting a key to `undefined` drops an inherited computed variable such as an emulator host.
- `secrets`: overrides merged onto the config-level `secrets`, a layered scope list, or `false` to disable secret fetching.
- `links`: `false` disables a configured cross-repo link in this profile; `{ required?, apps?, services?, onChange?, profile? }` overrides its requirements.
- `egressGuard`: `boolean | EgressGuardConfig` enables, disables, or customizes the local outbound proxy.
- `tasks`: tasks added by name, typed and validated like the config's. One named like a config-level task replaces it, and `false` removes it. `buncargo run`, the reactive tasks of `dev` and the `tasks` a run publishes to `~/.buncargo/runs.json` (BuncargoBar's run buttons) are the active profile's. `buncargo run <task>` for a task only a profile has fails and names the `--profile` to run it with.
- `integrations`: `false` drops the integrations; an array replaces the ones with the same `name` and appends new ones (e.g. adding `firebase()` in one profile); an object gives options to configured integrations by name, merged over the ones they were made with, so the profile restates none of the options it keeps. The merge is shallow: an option the profile sets (`functionsEnv`, `emulators`) replaces the integration's whole value for it. `firebase()`, `shopify()` and `expo()` take them, and `defineDevConfig` checks them against each factory's options. Naming an integration the config does not have, or one that does not take options (a custom integration without `withOptions`), is a config error that names the profile and the integration.

```typescript
profiles: {
	default: { apps: ["firebase", "admin"] },
	all: { apps: "all" },
	functions: {
		apps: "all",
		integrations: { firebase: { emulators: ["auth", "firestore", "functions"], functionsEnv: { secrets: { path: "/functions" } } } },
		tasks: { functions: { command: "bun run build:functions --watch", app: "firebase" } },
	},
},
```

A profile named `default` applies automatically when no `--profile` is passed and no active run is recorded. A named profile replaces `default` rather than adding to it: `--profile=functions` above runs every app, and a profile that omits `apps` does too. `buncargo dev --profile=full` applies that profile's overrides and records the active profile on the run entry in `~/.buncargo/runs.json`. When a profile omits an integration's app (such as `firebase`), that integration automatically skips emulator env vars, credential isolation, and setup checks. `buncargo env`, `buncargo exec`, `buncargo run`, `buncargo generate`, `buncargo status`, `buncargo url`, and `buncargo open` inherit the active run's profile automatically unless `--profile=<name>` is passed; `buncargo links`, `buncargo ci`, `buncargo secrets ls`, `buncargo secrets check`, and `getEnvVar(config, name, { profile })` accept a profile too. `--profile` and `--apps` cannot be combined on `dev`.

## Cross-repo linking

When a system spans multiple Git repositories (such as a frontend/monorepo and a separate backend repository), each repository keeps its own `dev.config.ts`, port block, container stack and Git worktrees. Repos discover each other through `~/.buncargo/runs.json` without loading one another's configs, so bidirectional links stay cycle-free and fast:

```typescript
// Repo A (e.g. monorepo with Firebase emulators)
export default defineDevConfig({
	projectPrefix: "myapp",
	services: {},
	integrations: [firebase({ projectId: "demo-myapp" })], // auto-exports emulator hosts & project IDs
	exportEnv: ["NEXT_PUBLIC_FIREBASE_CONFIG"],            // optional extra non-secret shared keys
	links: {
		backend: { project: "myapp-backend", path: "../backend" }, // optional by default
	},
	env: (_ports, _urls, ctx) => ({
		// Defined when `myapp-backend` is running locally; undefined otherwise (cloud/Infisical fallback)
		BACKEND_CORE_URL: ctx.links.backend?.urls.core,
	}),
	profiles: {
		cloud: { links: { backend: false } }, // ignore any local backend run
	},
});
```

```typescript
// Repo B (separate backend repo linking back to Repo A)
export default defineDevConfig({
	projectPrefix: "myapp-backend",
	services: { postgres: service.postgres() },
	links: {
		mono: { project: "myapp", path: "../myapp", required: true, apps: ["firebase", "api"] },
	},
	apps: {
		core: {
			port: 8080,
			devCommand: "pnpm run dev",
			envVars: (_ports, _urls, ctx) => ({
				MONO_BASE_URL: ctx.links.mono?.loopbackUrls.api,
				FIRESTORE_EMULATOR_HOST: ctx.links.mono?.env.FIRESTORE_EMULATOR_HOST,
				FIREBASE_AUTH_EMULATOR_HOST: ctx.links.mono?.env.FIREBASE_AUTH_EMULATOR_HOST,
				GCLOUD_PROJECT: ctx.links.mono?.env.GCLOUD_PROJECT,
			}),
		},
	},
});
```

- **Resolution & worktree isolation:** When one live checkout of `project` is running, buncargo links to it automatically (`auto`). When two or more worktrees of `project` run at once, buncargo refuses to guess (`ambiguous`) and prints the candidates with the exact `bunx buncargo links pin <name> <path>` command. A pin lives in `<root>/.buncargo/links.json` and never falls back to another worktree when the pinned checkout is stopped; `bunx buncargo links unpin <name>` returns to auto-discovery.
- **Live refresh, reactive reload & companion startup:** `ctx.links` and `env.links` read live state from `~/.buncargo/runs.json` on each `buildEnvVars()` / `buildAppEnvVars()` / `getEnvVar()` call. Apps listing `"links.<alias>"` in `restartOn` (or any link setting `onChange: "restart"`) restart with fresh env, and `generatedFiles` re-render, once a linked repo settles to ready, updates its URLs/exports, or stops (in-flight `"starting"` transitions are ignored). Run `bunx buncargo dev --with-links` to start missing `required: true` upstream repos in the background before startup and missing optional downstream repos once this checkout is ready (passing each link's optional `profile` without recursing `--with-links`).
- **Non-secret exports only:** `runs.json` publishes only keys explicitly listed in `exportEnv` (and non-secret integration vars such as `buncargo/firebase`'s emulator hosts and project IDs, published only while `firebase` is active in the run). Infisical secrets, `.env` files, `buncargo env set` overrides, and `secret: true` captures are never written to `runs.json`.
- **Inspection:** `bunx buncargo links` (`--json`, `--check`, `--profile`), `bunx buncargo env --get links.<name>.urls.<app>`, `bunx buncargo status --json` (`links`) and `bunx buncargo doctor` all surface link status and remediation hints.
- **Direct sibling lookup helpers (`lookupRunningApp`, `lookupRunningService`):** For lightweight two-repo lookups directly inside `dev.config.ts` (`env`, `apps.<name>.envVars`, or tasks) without configuring declarative `links`, import `lookupRunningApp` or `lookupRunningService` from `buncargo` (or `buncargo/api`):

```typescript
import { defineDevConfig, lookupRunningApp } from "buncargo";

export default defineDevConfig({
	projectPrefix: "acme",
	services: {},
	env: () => ({
		// Resolves the live local backend's loopback URL when running; undefined falls back to cloud/Infisical
		BB_CORE_URL: lookupRunningApp("acme-backend", "core")?.loopbackUrl,
	}),
});
```

Both helpers read `~/.buncargo/runs.json` synchronously and return a `RunningEndpoint` (`{ name, kind, projectPrefix, projectName, root, worktree, branch?, profile?, port, url, loopbackUrl, publicUrl?, status }`) or `undefined` when the sibling is not running. When multiple worktrees of `projectPrefix` are active at once, resolution is deterministic: an explicit override (`options.overrideEnvVar` or `BUNCARGO_LINK_<PROJECT_PREFIX>`, matching branch, worktree name, `projectName`, or checkout path) or filter (`options.root`, `options.worktree`) wins first; otherwise a checkout on the same Git branch as the current repository wins (override via `options.branch` or disable with `branch: false`); otherwise the most recently started active run wins.

## `buncargo check` and `buncargo predeploy`

`buncargo check` is one read-only check for the change in front of you. It runs `bun fmt --check` on the changed files when `check.format` is set, Biome (`biome check`) on the changed files when the root has a `biome.json`, the docs check when a Markdown file changed, `buncargo typecheck --changed`, the config's gates, and the tests beside the changed files (`a.ts` → `a.test.ts`, `a.*.test.ts`). Pass `--fix` (or `--write`) to apply formatter, Biome and gate fixes in place; without it, `check` never modifies files on disk. It prints one line per step and the tail of a failing step's output, and stops at the first step that fails, with the typecheck stopping at its first failing workspace, so a failure is printed when it is known; `--keep-going` runs every step for the full report. The output ends with one line per failed step, with its exit code and the command to rerun it, and then the verdict alone on the last line: exactly `PASS`, or `FAIL: ` and the names of the failed steps, so `| tail -1` is the whole answer. A step passes only on exit code 0: one killed by a signal, or that cannot start at all (`E2BIG`, a missing binary), fails. The exit code is 1 when any step failed. "Changed" means since the merge base with `origin`'s default branch (or `--base=<ref>`), committed or not, plus untracked files. `--staged` checks the staged files only, writes nothing and runs no tests: the pre-commit hook. `--all` checks every file, workspace and gate, without tests: `bun run lint`.

Each step has a name: `bun-version`, `format`, `biome`, `docs`, `typecheck`, a gate's `name`, and `tests`. `--list` prints the steps the change selects without running them (`--json` for one document with each step's name, label and command, and the deferred tests); `--only=<names>` and `--skip=<names>` (comma-separated) run a subset, so a CI job can run the typecheck on its own runner and `check --skip=typecheck` on another. A name that is neither built in nor a gate is an error. Under GitHub Actions each step is a collapsed `::group::`, a failed step prints its whole output, and an `::error` annotation names the step and the command to rerun it. Elsewhere a failed step prints its last 80 lines, and a failed `bun test` prints each failed test with its error and the totals.

A step that passed on this exact working tree in the last 30 minutes is not run again; its line names the run it passed in, as in ``✓ i18n reused (passed 14s ago in `buncargo check`)``. The tree is every tracked and untracked file as it is on disk, staged or not, so the pre-commit hook's `check --staged` right after a green `check` runs only the formatter and Biome on the staged files, and a `check` after a `buncargo typecheck` reuses each workspace's typecheck. Any edit runs the steps again. Files git ignores are not compared: `node_modules` follows `bun.lock`, which buncargo installs when it moves, but a generated client is yours to keep current. A gate that reads more than that, such as a database or the network, sets `reuse: false` and always runs. `--no-reuse` runs every step, and CI never reuses. The passes are kept in `.buncargo/check-passes.json`.

When the checkout has a `.bun-version`, a different Bun fails the check with `check.format` set (`bun fmt` formats differently across versions) and is a warning otherwise.

```typescript
check: {
	gates: [
		{ name: "i18n", command: "bun run i18n:check", when: ["**/locales/**"] },
		{ name: "web boundary", command: "bun run check:boundary", cwd: "apps/web", when: ["apps/web/**", "packages/**"] },
		{ name: "codegen", command: "bun run gen --check", staged: false },
	],
	testCommand: "bun test --parallel=4 --isolate", // default: bun test
	testExclude: ["**/e2e/**"],
	format: ["**/*.{ts,tsx,vue}"], // bun fmt; true for every file it knows
	testAlso: [{ when: ["apps/api/src/routes/**"], tests: ["apps/api/test/routes.test.ts"] }],
	testDeferred: { files: ["**/*.database.test.ts"], command: "bunx buncargo ci -- bun test" },
},
```

`testAlso` runs tests that guard files they do not sit next to: a changed file matching `when` adds the `tests` (paths or globs). `testDeferred` names tests that need services, such as a database: `check` selects them as usual but does not run them, and says so above the verdict: `1 test file not run`, with the command that runs them (`command`, default `testCommand`, followed by the files). The verdict stays `PASS` and the exit code 0; `strict: true` makes it `FAIL: tests` and 1.

`check.format` formats with Bun's own formatter (`bun fmt`, configured in `bunfig.toml` `[fmt]`) and leaves Biome to lint: turn Biome's formatter off (`"formatter": { "enabled": false }`). `true` formats every file `bun fmt` knows; globs limit it, as in `format: ["**/*.{ts,tsx,vue}"]`. Every mode checks read-only (`bun fmt --check`) by default; pass `--fix` (or `--write`) to write matching files in place (rejected with `--staged`). It runs from the root, so `.prettierignore` applies even to the files passed by name.

A gate runs when a changed file matches one of its `when` globs, or always without `when`; a change to a root manifest, lockfile, `tsconfig*.json` or `dev.config.ts` selects every gate. `staged: false` keeps a slow gate out of the pre-commit hook, and `rootWide: false` keeps a gate with `when` from running on a root file change. `reuse: false` runs a gate even when it passed on this exact working tree a moment ago. A gate's `fix` (a shell command, as in `{ name: "codegen", command: "bun run gen --check", fix: "bun run gen" }`) runs when the gate fails and `--fix` (or `--write`) was passed, and the gate is checked again; without `--fix`/`--write` (and in `--staged`), gates only report. `check.docs: false` turns the docs check off; `check.docs: { paths: true }` adds backticked paths to it (see below). `buncargo check docs` runs only that check over every Markdown file, and ends with `✓ docs: <n> files, 0 problems`: relative links whose target does not exist (anchors, URLs, code fences and `{{...}}` placeholders are skipped), and a `bun --cwd` command with `run` after the directory, which Bun parses as a run with no script and exits 0 on (write `bun run --cwd <dir> <script>`).

With `paths`, it also reports a backticked path whose first segment is a directory at the root and that exists neither from the root nor from any folder between the root and the doc. Extensionless module paths, `:line` and `#anchor` suffixes, globs, placeholders (`<name>`, `{x}`, `...`) and gitignored outputs pass. List the paths meant to be missing:

```typescript
check: {
	docs: {
		paths: {
			exempt: [
				{ file: "docs/integrations/other-repo.md", reason: "paths in another repository" },
				{ file: "**", path: "docs/adr", reason: "created with the first decision" },
			],
		},
	},
},
```

`buncargo predeploy` is the one-off step a host runs before each deploy (Railway's `preDeployCommand`). It applies the migrations a dev run applies (`prisma migrate deploy` in `prisma.cwd`, or `prisma db migrate --no-advance-ref` [on Prisma 8](#prisma-7-and-prisma-8), then `migrations`), then seeds only when `predeploy.seed` says so: a command runs from the root, and `true` runs the dev `seed.command` (and fails before migrating when there is none). Without `predeploy.seed` nothing is seeded, and predeploy says so. It reads the config module only, and runs everything with the deploy's own environment: no ports, containers or buncargo secrets. The environment is the first of `SECRETS_ENV` and `NODE_ENV` that is set. With neither set it is `dev` and is not seeded, and predeploy says so; `prod` and `production` are never seeded, and with `predeploy.seedIn` only the environments it lists are. It never installs dependencies first, even when `bun.lock` is newer than `node_modules`.

When Prisma reports a migration it recorded as failed (P3009, or P3018 as it fails), predeploy names it and prints the command that unblocks later deploys, which otherwise all stop at the same migration: `bunx prisma migrate resolve --rolled-back <name>` once what it applied is undone, or `--applied <name>` if it was finished by hand. A migration that fails on Prisma 8 changes nothing and blocks no later one, so there is nothing to resolve; predeploy names `prisma db sign` when the database has what the first migration creates, as one Prisma 7 made does. `predeploy.onFailure` runs when any step fails, before the deploy exits nonzero; it gets the context and `{ step, migration?, message, failedPrismaMigration? }`. A migration refused with Postgres's "remaining connection slots are reserved" is retried every 15 s, up to 20 times: on a small instance the previous deploy's pool and a sibling service's pre-deploy can hold every slot for a few minutes.

```typescript
predeploy: {
	environmentVars: ["APP_ENV"], // default: ["SECRETS_ENV", "NODE_ENV"]
	production: ["live"], // default: ["prod", "production"]
	seed: "bun run seed --allow-remote", // or true for seed.command; default: no seed
	seedIn: ["staging", "preview"], // default: every named environment outside production
	retry: { attempts: 10, delayMs: 30_000 }, // or false
	afterMigrate: async ({ production, exec }) => {
		if (!production) await exec("bun scripts/backfill.ts", { cwd: "apps/api" });
	},
	onFailure: async (ctx, failure) => {
		await ctx.exec(`bun scripts/alert.ts "${failure.step}: ${failure.message}"`);
	},
},
```

`beforeMigrate`, `afterMigrate` and `afterSeed` get `{ root, environment, production, exec }`.

## CI

```yaml
- uses: actions/checkout@v5
- uses: HansKristoffer/buncargo/actions/setup@main
- run: bunx buncargo ci --migrate --seed -- bun test
- run: bunx buncargo ci --migrate-check
```

`buncargo ci [--migrate] [--seed] [--schema=push] [--migrate-check] [--services=a,b] [--apps=a,b [--build]] [--slot] -- <command>` starts the configured services (all of them, or `--services`), applies migrations and the seed with the same config as local, runs the command with the checkout env (but no Infisical secrets: a CI job should not need Infisical access for its tests; migrations and the seed keep their scopes), and tears everything down. A PR workflow then needs no `services: postgres` block or hand-written `DATABASE_URL`, and "migrations apply" and "the seed works" are tested exactly as they run locally. Without a command it only prepares; the exit code is the command's, or the seed's when that fails. `--seed` without a `seed` block, or with a selection that leaves out a service the seed needs, exits 1 before anything starts. Its own progress, and what Prisma generate and the seed print, goes to stderr, so stdout is the command's. `seed.check` is skipped, because a CI database is never warm.

Every run is a stack of its own: `<project>-ci-<id>`, with a new id each run, and on a self-hosted GitHub Actions runner (`RUNNER_ENVIRONMENT=self-hosted`) the runner's name after it, `<project>-ci-<id>-<runner>`. It has its own ports and compose file, so two runs in one checkout never share a container or a database, and running it on a laptop never touches the checkout's dev database. On Docker each service publishes on a port Docker picks (`127.0.0.1::5432`), and the URLs, migrations, the seed and the command get the ports read back once the containers are up. Apple `container` cannot pick one, so there the run keeps the ports of its own claimed block. A port the config spells out in a raw service's `ports` stays as written. Services keep their data in memory (tmpfs) instead of volumes, so a run leaves no database behind however it ends. Bind mounts and `external` volumes stay as configured.

`--schema=push` applies the Prisma schema with `prisma db push` (Prisma 8: `prisma db update --no-advance-ref`, from the emitted contract) instead of replaying the migrations, for a test shard that needs the tables and not their history. It implies `--migrate`: the push takes the place of `migrate deploy`, and the other `migrations` entries, `prisma.generate` and the `beforeMigrations` and `afterContainersReady` hooks run as they do with `--migrate`. A failed push fails the run with exit 1. Keep `--migrate` in the job that checks the migrations apply.

`--migrate-check` runs `buncargo prisma migrate-check` (below) inside the run's own stack, after the services start and before the command: the database it checks against lives in that stack and goes with it, and the checkout's dev database is never started. It exits 2, without running the command, when the schema has changes no migration contains, and 1 when the check itself fails.

`--apps=api,web` starts those apps (and their `requiredApps`) once the services are prepared, waits until each passes its health check, then runs the command; the apps stop with the stack. With `--build`, each app's `buildCommand` runs first and the app starts with its `prodCommand` (its `devCommand` when it has none) and the production env, which is what an E2E job tests against. A build that fails, or an app that exits or misses its health check, fails the run with exit 1 before the command runs. `--build` needs `--apps`.

`--slot` takes one of the machine's check slots, as `buncargo slot` does, before the services start, and holds it until the stack is down, so agents running test suites in many worktrees wait their turn instead of each starting a database at once. Like every slot, it does nothing in CI.

The teardown runs however the run ends: the command failing, the services failing to start, or `SIGINT`/`SIGTERM`/`SIGHUP` at any point, including one that arrives while the stack is already coming down. An interrupted run exits `130`/`143`/`129`. Only a run killed outright (`SIGKILL`) leaves its stack: the sweep (the watchdog, `ls`, `doctor`) removes its containers once it has seen the run gone for 15 seconds. `ci` starts no watchdog of its own: on a machine where no other run started one, the next `ls` or `doctor` sweeps.

On Prisma 6 and 7 (for 8, see [below](#prisma-7-and-prisma-8)), `buncargo prisma migrate-check` wraps `prisma migrate diff --from-migrations prisma/migrations --to-schema prisma/schema.prisma --exit-code` against a shadow database. The shadow database (`<database>_shadow`) is created inside the configured Postgres service, so no host `psql` is needed. Prisma 6 and older get it as `--shadow-database-url` (and `--to-schema-datamodel`, their name for the flag). Prisma 7 removed that flag and reads the shadow URL from `prisma.config.ts`, so point `datasource.shadowDatabaseUrl` at `env("SHADOW_DATABASE_URL")`, which buncargo sets. `--migrations=<dir>` and `--schema=<path>` override the paths (relative to `prisma.cwd`), and arguments after `--` go to `migrate diff`. Exit code 2 means the schema has changes no migration contains.

`buncargo prisma migration new <name>` writes the migration `migrate dev --create-only` would, without a terminal: it diffs the migrations against `prisma.schema` on a database it creates in the Postgres service and drops afterwards, writes `<timestamp>_<name>/migration.sql` with a timestamp after every existing migration, and prints the folder's path, alone on stdout. When the schema has nothing new it writes nothing and exits 1; `--empty` writes an empty migration to fill in by hand. Prisma 7 reads the shadow database from `prisma.config.ts`, as for `migrate-check`.

`buncargo prisma migration check` fails (exit 1) when two migrations share a timestamp, or when a migration the base branch lacks sorts before the newest migration on it: branches that each added a migration in parallel produce both, and a database already at the base's tip applies them out of order. The base is the remote's default branch (else `origin/main`, else `main`); `--base=<ref>` names another. It reads only git and the migration folders: nothing starts.

#### Prisma 7 and Prisma 8

The `prisma` option works with both. buncargo reads the major installed for `prisma.cwd` and needs no setting for it. A Prisma 8 project whose `prisma.config.ts` reads `DATABASE_URL` and sits in `packages/prisma` needs only:

```typescript
prisma: {},
```

`cwd`, `service` and `urlEnvVar` mean the same on both. Set `prisma.migrations` when `orm.migrations.dir` is not `migrations`; only `migration check` reads it. `prisma.schema` is not read: `orm.contract` in `prisma.config.ts` names it.

| | Prisma 7 | Prisma 8 |
| --- | --- | --- |
| `dev` | `migrate deploy` | `db migrate` |
| `ci --migrate`, `predeploy` | `migrate deploy` | `db migrate --no-advance-ref` |
| `ci --schema=push` | `db push` | `db update --no-advance-ref`, which refuses to lose data |
| `migrate-check`, `ci --migrate-check` | `migrate diff` against a shadow database | Applies the migrations to an empty database, then `db verify --strict` |
| `migration new <name>` | Writes `migration.sql` from `migrate diff` | `contract emit`, then `migration plan` |
| `migration check` | Timestamps against the base branch | `migration check`, then forks against the base branch |
| Skipping applied migrations at start | Yes, without the CLI | No: `db migrate` runs each time (about 1.5 s) |
| Destructive commands that need `--yes` | `migrate reset`, `db push --force-reset`, `db push --accept-data-loss` | `db update --delete` |
| A squashed chain | Exit 4 before Prisma runs | Prisma names it; exit 4 is Prisma's own code for drift |
| `prisma.generate` | Usually `prisma generate` | Leave it out: `contract.json` and `contract.d.ts` are committed |

- **`migrate-check`** also exits 2 when the committed `contract.json` is not what the schema emits now, so a schema edited without `prisma contract emit` never passes. `--migrations`, `--schema` and arguments after `--` are refused. The database it uses is created in the Postgres service and dropped after.
- **`migration new`** starts from where the migrations on disk end, not from Prisma's default, the contract the dev database last reached: that one forks the chain when the newest migration is not applied yet. When the migrations already end at two contracts it refuses and names both. A change that could lose data is written only once you say what it means: it prints Prisma's question and the `prisma migration plan` command to answer it with. `--empty` scaffolds a `migration.ts` to write by hand and prints the command that turns it into the `ops.json` Prisma applies. When `prisma.generate` is set it runs in place of `contract emit`, for a project whose own script wraps it. No database starts.
- **`migration check`** fails when this branch and the base branch each planned a migration from the same contract. Prisma's own check passes that, and `db migrate` refuses it once both are merged.
- **Every other `prisma migration <command>`** (`plan`, `status`, `list`, …), and `migration new --name`, goes to Prisma. So do its own `--db <url>` and `--yes`; `--db=<name>` still names a database of this checkout.
- **`refs/db.json`**: `dev` lets `db migrate` record the contract it reached there, as running it yourself does, so a start may change that file; commit it with the migration. `ci`, `predeploy` and other throwaway databases leave it alone.
- **A start whose contract is ahead of the migrations fails**, where Prisma 7 started without the change. buncargo names the two ways on: `prisma migration new <name>`, or `prisma db update` to try it without a migration.
- **A database Prisma 7 made** can stop the first `db migrate` at "already exists", with nothing changed. Run `buncargo prisma db sign` once per database; it changes no table. `dev` and `predeploy` say so when they meet one.
- **While Prisma 7 still owns the migrations** beside an installed Prisma 8 (the `prisma7` command), leave `prisma` out and use `migrations: [{ name: "prisma7", command: "bunx prisma7 migrate deploy", cwd: "packages/prisma", requiredServices: ["postgres"] }]`.
- There is no `prisma migrate reset`: `buncargo dev --reset --yes` recreates the databases.

The `actions/setup` composite action installs Bun from `.bun-version` (or `bun-version`), restores a cache keyed on `bun.lock` and the Bun version, and runs `bun install --frozen-lockfile`. The cache covers the Bun store and every workspace's `node_modules` (`apps/*`, `packages/*`, `extensions/*` by default; set `node-modules` to change it), because the isolated linker puts links in each workspace and a root-only cache never skips the install.

## Integrations

Project-type knowledge lives in integrations rather than in every project's scripts: `buncargo/shopify`, `buncargo/expo`, `buncargo/supabase` and `buncargo/firebase` today. An integration is a plain object in `integrations: [...]`. It can transform the config (add apps, env, generated files), run a stack of containers another CLI manages (`stacks`), add hooks and checks, contribute commands under its own name (`buncargo shopify env`), add env to one app's process, and describe itself in `buncargo env`, the run registry and BuncargoBar. [`docs/integrations.md`](./integrations.md) covers writing one. What each built-in integration does:

### Shopify

`shopify()` adds a `shopify` app running `shopify app dev --config …`, started only once `platform`, `api` and every extension watcher are up. It adds a watcher per extension workspace (`apps/extension-*`, `extensions/*` with a `dev` script), each built once with its `build` script before the watcher starts. It adds `SHOPIFY_APP_URL` (the captured tunnel URL, through the capture's `env`), `SHOPIFY_API_KEY` (`client_id` from the toml), `SHOPIFY_APP_CONFIG` and `SHOPIFY_DEV_STORE` for every process, and an exclusive lease on the dev app, so two worktrees cannot both rewrite its URL. While another checkout holds it, `dev` starts everything else, says which checkout holds the lease, and offers to take it over (`--takeover` without a terminal). The `web_directories` line matters: when it is empty, Shopify CLI starts every `shopify.web.toml` it finds, a second API and a second Vite beside buncargo's. The generated web has the frontend's port and a `dev` command that only waits for it (`buncargo wait --app=platform --hold`), so the tunnel reaches buncargo's Vite through the CLI's proxy, and Vite's `/api` proxy (`buncargoVite({ proxy: { "/api": "api" } })`) reaches the API. Webhooks, the app proxy and customer-account extension calls all arrive through that one URL. `bunx buncargo setup` patches the toml, and checks the login, the link and version agreement between the tomls.

The `shopify` app is not essential: an extension build error or a lost session stops it, not the API and the frontend; fix it and press `r` in the TUI (where the CLI's own interface runs in its pane) or run `bunx buncargo restart shopify`. Before anything starts, a preflight renews an expired CLI session with the terminal, so a login never fails half-way through a run. `p` and `g` open the preview and GraphiQL from the TUI footer. `bunx buncargo shopify link --config=local` links a toml to a dev app without letting the CLI rewrite it: only `client_id` and `name` come from the linked app, everything else from `shopify.app.toml`, and the toml's `dev_store_url` is kept.

The app, preview and GraphiQL URLs are labelled captures and the admin and dev store links are the integration's `describe` rows, so `bunx buncargo url` lists them all and `bunx buncargo open "shopify admin"` or `open previewUrl` opens one. `bunx buncargo shopify env` prints the app toml. An app that reads `SHOPIFY_APP_URL` at startup sets `restartOn: ["captured.appUrl"]`. A generated file can carry the URL into an extension (see [captures](#captured-output-and-generated-files)). [`example/shopify-plugin`](https://github.com/HansKristoffer/buncargo/tree/main/example/shopify-plugin) is a runnable version, booted end to end in CI with a fake `shopify` binary.

`bunx buncargo setup` and `doctor` check that the Shopify CLI is installed and in the tested version range, logged in and linked, that `web_directories`, the URL settings and the API versions agree, and that the tomls agree with each other. Once the CLI is ready, buncargo touches the theme extensions' assets once, because the CLI often skips the first dev-preview push. `bunx buncargo shopify login` logs the CLI in; `describe` adds the dev store's admin link and its storefront to `buncargo url`, `buncargo env` and BuncargoBar.

### Supabase

The Supabase CLI keeps running the local stack (`bun add -d supabase`, then `supabase init`); buncargo gives each checkout its own copy. The stack runs under the checkout's project name and ports through the CLI's `SUPABASE_*` overrides, so two worktrees no longer share one database and `supabase/config.toml` is never rewritten. `supabase` (the API), `supabaseDb` and, when enabled in the toml, `supabaseStudio` and `supabaseMail` are services: requiring any of them starts the whole stack, and they get ports, URLs, named hosts and the TablePlus link like any other service. Every process gets `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_SECRET_KEY` and `SUPABASE_DB_URL`, plus prefixed browser copies of the first three. Auth's `site_url` points at the primary app (`siteUrlApp` to choose) and its redirect list gains every app's URLs.

Each start runs `supabase migration up`, so a pull with new migrations needs nothing else; `types` regenerates the TypeScript types when the migrations change. `functions: true` adds `supabase functions serve` as a worker, and `exclude` skips containers (`["studio", "imgproxy"]`; CI skips Studio and analytics by default). `buncargo exec -- supabase db diff` runs the CLI against this checkout's stack. A run's stack is held for the idle timeout after it exits, like containers; `dev --down` stops it, and `dev --reset` deletes its data. Settings the stack started with, such as the redirect list, change with the next start after `dev --down`.

The keys are derived, not asked for: the anon and service-role JWTs are signed with the toml's `auth.jwt_secret`, and the publishable and secret keys are the CLI's local constants. A start runs `supabase start` (with `-x` naming the excluded containers); `dev --down` runs `supabase stop --project-id <id>`, and `dev --reset` adds `--no-backup`. `setup` and `doctor` check that the CLI is installed and in the tested 2.x range, that `supabase/config.toml` is there and readable, and that the runtime is Docker or Podman (the Supabase CLI does not drive Apple's `container`). Studio and the mail UI are `describe` rows, so `buncargo open` reaches them.

### Firebase

`firebase()` runs the Emulator Suite (`bun add -d firebase-tools`, then `firebase init emulators`) as the `firebase` app, one suite per checkout. Emulator ports exist only in `firebase.json` (`configFile` to point at another config file), so buncargo writes a copy beside it, `firebase.buncargo.json`, with every port moved by the checkout's offset, and starts the CLI on that copy; the source config is never rewritten. For `demo-*` projects, multi-target `storage` arrays are normalized to a single `{ rules }` object so the emulators start without `.firebaserc` targets, and `isolateCredentials` (default `true` for `demo-*`) clears `GOOGLE_APPLICATION_CREDENTIALS` and isolates `CLOUDSDK_CONFIG` so local `gcloud` / ADC credentials never leak into demo emulators, and sets `METADATA_SERVER_DETECTION=none`, so Google's auth library stops looking for the GCE metadata server. That library still finds gcloud's application default credentials in `~/.config/gcloud` (it reads `$HOME`), and the Firebase CLI tries to refresh them on every start; behind the egress guard that call to `oauth2.googleapis.com` is blocked and logged once as harmless. Set `javaHeap: "auto"` (caps Firestore at `1g..2g` — a quarter of system RAM, floored — and Pub/Sub, Storage and Realtime Database at `"512m"`), an explicit heap like `"4g"`, or a per-emulator object (`{ firestore: "2g", pubsub: "512m", storage: "512m", database: "512m", default: "1g" }`) to give each emulator JVM its `-Xmx` through a `java` first on the app's `PATH` that passes it as an argument (a JVM option variable would make each JVM print `Picked up …`, which the Firebase CLI shows as `Unexpected rules runtime error`). By default that shim also passes `javaFlags: ["-XX:ActiveProcessorCount=2", "-XX:TieredStopAtLevel=1"]` (`DEFAULT_JVM_FLAGS`) to keep JVM thread pools bounded on high-core hosts and cut cold emulator startup time; pass custom flags or `javaFlags: false` to opt out. When it runs the Functions emulator it sets `FUNCTIONS_DISCOVERY_TIMEOUT=60` unless the config or shell sets it, since firebase-tools gives a functions bundle only 10 s to load before it starts the emulators without any. It starts every emulator the config declares except Hosting and App Hosting, which would serve the app buncargo already runs (`emulators: [...]` to choose). The project is `.firebaserc`'s default, else `demo-<projectPrefix>`, which can never reach a real project (`projectId` to set it). To seed the emulators automatically after they boot (and support `buncargo dev --seed`), set `seed: { afterApps: ["firebase"], command: "..." }`.

Every process gets the variables `firebase emulators:exec` sets, so the Admin SDK and Google Cloud clients find the emulators on their own: `FIRESTORE_EMULATOR_HOST`, `FIREBASE_AUTH_EMULATOR_HOST`, `FIREBASE_STORAGE_EMULATOR_HOST`, `FIREBASE_DATABASE_EMULATOR_HOST`, `PUBSUB_EMULATOR_HOST`, `FIREBASE_EMULATOR_HUB` and `GCLOUD_PROJECT`, each only for an emulator that runs. The web SDK reads nothing on its own, so it gets prefixed browser copies of the emulator hosts plus `FIREBASE_FUNCTIONS_EMULATOR_HOST` and `FIREBASE_PROJECT_ID`, to pass to `connectFirestoreEmulator` and the other `connect*Emulator` calls. For a `demo-*` project, an emulator the web SDK dials (auth, Firestore, Realtime Database, Storage, Functions) that the run does not start, such as Functions in a lite profile, gets `127.0.0.1:9` (and its prefixed copies) instead of no variable, so a client fails at once instead of falling back to the SDK's default port, which may be another checkout's emulator; `unselectedEmulators: "unset" | "unreachable"` overrides the default (`"unset"` for other projects). `webConfigEnv: "NEXT_PUBLIC_FIREBASE_CONFIG"` writes the browser SDK's `initializeApp` config for the emulated project into that variable as JSON: the `projectId`, a fake `apiKey` (the emulators never check it), `authDomain: "localhost"` and `storageBucket: "<projectId>.appspot.com"`, without which the client uploads nothing, even to the Storage emulator.

**Choose a different Firebase CLI.** The default lookup tries `workdir`, the checkout root and then `PATH`. An external config can install `firebase-tools` beside itself and use `firebase({ cliDir: configDir })`. Set `cliDir` to an absolute directory or one relative to the checkout root. Starts, version and Java checks, and emulator downloads then use only that directory's `node_modules/.bin/firebase`. A missing binary fails the check and leaves the checkout's dependencies alone. The project, rules and Functions still come from `workdir`. Set `FIREBASE_EMULATORS_PATH` separately if the two installations need different emulator downloads.

**What it runs.** `configFile` (default `firebase.json`, comments allowed) and `.firebaserc` (beside `configFile`, then in `workdir`) are read leniently, so a missing file leaves a working config and a failing check. The `firebase` app runs `firebase emulators:start --config firebase.buncargo.json --project <id> --only <emulators>` with `--import` and `--export-on-exit`, and is ready on firebase-tools' "All emulators ready" line. Its port is the Emulator UI's (the hub's when the UI is off), and every other emulator port is one of its `extraPorts`, claimed and probed with the checkout's block. The generated config writes every port out, with listen hosts defaulting to `127.0.0.1`. For `demo-*` projects a multi-target `storage` array prefers `target: "default"`, else the first entry with `rules`. The app gets a short temp dir of its own (`TMPDIR`), and a broken `JAVA_HOME` is cleared; `isolateCredentials` applies to the `firebase` app, the other apps and `exportEnv` alike. `javaHeap` loses to a `-Xmx` already in `JAVA_TOOL_OPTIONS`, `JDK_JAVA_OPTIONS` or `_JAVA_OPTIONS`, and also reaches the Pub/Sub emulator through `CLOUD_PUBSUB_EMULATOR_OPTS` when `JAVA_HOME` is set (its launcher then skips `PATH`); a JVM `OutOfMemoryError` in the output is reported with a `javaHeap` hint. `pubsubTopics` are created, idempotently, once the Pub/Sub emulator is ready and before the apps that `startAfter` `firebase` or a `seed.afterApps` seed run. `FUNCTIONS_DISCOVERY_TIMEOUT` is read by firebase-tools 13.10 and later; firebase-tools' "Cannot determine backend specification" becomes a warning that names it. Profiles that leave `firebase` out turn all of this off.

**From another machine.** The emulators and the Emulator UI listen on `127.0.0.1`, so the UI's URL stays on loopback whatever `BUNCARGO_URL_HOST` says, as does that of any app bound there (`nextApp()` is, by default). Three settings open an emulator-backed Next app from another machine, over Tailscale say, at `BUNCARGO_URL_HOST`:

1. `firebase({ reachable: true })`: every emulator, the hub, the logging socket and the UI listen on `0.0.0.0` (a host `firebase.json` sets itself is kept), the browser's variables (the `publicEnvPrefix` copies and `webConfigEnv`'s `authDomain`) name `BUNCARGO_URL_HOST`, and the server-side ones (`FIRESTORE_EMULATOR_HOST`, …) keep `127.0.0.1`. Without `BUNCARGO_URL_HOST` the browser's variables stay on `127.0.0.1` too.
2. The Next app on every interface: `nextApp({ cwd: "apps/web", port: 3000, host: "0.0.0.0" })`.
3. `withBuncargo()` in its `next.config.ts`, so `next dev` accepts `BUNCARGO_URL_HOST` in `allowedDevOrigins`.

With `reachable`, anyone who can reach the machine on those ports can read and write the emulators' data: the emulators check no credentials, and a `demo-*` project has nothing to guard it but its own rules files. Turn it on per machine or per profile (`profiles.<name>.integrations.firebase.reachable`), on a network you trust. The page is plain `http://` on that host, which is no secure context: Firebase Auth's email sign-in against the emulator and its IndexedDB persistence work without one, while code of the app's own that needs one (`crypto.randomUUID`, `crypto.subtle`, the clipboard, service workers) fails.

**Cloud Functions.** `functionsBuild` builds `functions.source` before the Functions emulator starts, and again on change while it runs; the emulator reloads the bundle itself. A failed first build stops the run with the build's last lines. Each rebuild is a step of the `firebase` app (`functions rebuild started (<file> changed)`, then `functions rebuilt in <s>` or `functions rebuild failed …: exited with <code>: <last line>`), and so is the emulator's reload of the new bundle (`functions reloaded: <count>`): they go to the run's output, `firebase.log` and `buncargo.log`, `buncargo status` shows the last one, and `buncargo wait --app=firebase --step="functions reloaded"`, run right after an edit, waits for that reload (exit 3 when the build or the reload failed). Wait for it rather than firebase-tools' own `functions loaded: <count>`: the emulator reloads on every burst of writes in `functions.source`, so a build that writes its output over a few seconds (Nx writes `package.json` before `index.js`) makes it reload the old bundle mid-build and print that after the build has ended. buncargo reports the reload printed last once a debounce and a little more than one function load (timed on the emulator's first) have passed since the build exited, when every reload that began before the exit is in. Restarting the `firebase` app does not build again: the watch has kept the bundle current. `buncargo restart firebase --wait` prints each step as it happens: the emulators starting, `functions loaded: <count>` once the Functions emulator has read the bundle, ready, and a seed rerun.

firebase-tools' watcher ignores every path with a folder starting with a dot, so in a checkout under one (`~/.t3/worktrees/<name>`, `<repo>/.claude/worktrees/<name>`) it never saw a rebuild. There buncargo starts the CLI through a link to the project directory in the suite's temp dir (`/tmp` when `TMPDIR` is itself under a hidden folder), and the emulator reloads as anywhere else. When no link helps (a `functions.source` with a dot folder inside the project), the start says so, and buncargo restarts the emulators after each watch rebuild while `persist` keeps their data; the restarted suite's first load is then the `functions reloaded` step. Without `persist` nothing reloads the rebuild on its own, so no such step comes: run `buncargo restart firebase`.

```ts
firebase({
	functionsBuild: {
		command: "pnpm exec nx build functions",
		// A rebuild that keeps the output folder never leaves the emulator without a bundle.
		watch: { paths: ["apps/functions/src", "libs"], command: "pnpm exec nx build functions --deleteOutputPath=false" },
	},
	functionsEnv: { secrets: { path: "/functions" } },
});
```

`functionsEnv` writes the functions' `.env` after that build, so a build that empties its folder never takes the `.env` with it, and after every rebuild. When the egress guard covers the `firebase` app, the functions are behind it while the emulator lists them too. firebase-tools loads them for that in a process of its own, which gets the `.env` (15.x) or nothing (13.x) of the emulator's environment, so the guard's variables never reached it. buncargo writes the proxy variables into the `.env`, and puts a `node` first on the `firebase` app's `PATH` that starts that process with all of them, `grpc_proxy` included, which a `.env` cannot hold, and with Node's `UNDICI-EHPA` warning turned off as in every guarded process (any other `node` on that `PATH` runs untouched). Both follow the proxy when it moves, and a `.env` kept with `keepOnExit` loses them when the run ends. `dev --no-watch` turns `functionsBuild.watch` off, and the functions' source folder never triggers a rebuild. `functionsBuild.watch.paths` are relative to `functionsBuild.cwd`, else the root (a task's `watch.paths` are relative to the task's `cwd`, an app's to its `cwd`), and `buncargo doctor` warns about one that names nothing. `buncargo doctor` warns when the Node the emulator runs the functions on is not the major `functions.runtime` (or the functions' `engines.node`) asks for. Set `node: "project"` at the top of the config, with that major in `.nvmrc`, and buncargo runs the CLI, its function workers, the other apps, tasks, `exec` and the seed on a matching install from nvm, fnm, Volta, mise or asdf ([the project's Node](#the-projects-node)).

The `.env` sits beside `functions.source`, with mode `0o600`: the Infisical scope's values with Firebase's reserved keys and credentials removed, with shell `process.env` overrides on top so a local override reaches the functions, and the egress guard's proxy variables last. An existing `.env` is backed up and restored when the run stops (or the written one removed). A change while a functions build runs queues exactly one more build, named after the first file that changed. Behind the egress guard, an `npm` first on the `firebase` app's `PATH` runs the CLI's `npm show firebase-functions` offline.

**One shared functions worker.** By default the Functions emulator starts one Node worker per function and never retires an idle one; each loads the whole bundle. With a large bundle that adds up: a 3.3 MB bundle that takes 8 s and 900 MB per worker, and a seed that touches 25 functions, made 21 workers and 15 GB. `inspectFunctions: true` starts the emulator with firebase-tools' `--inspect-functions`, its debug mode: one worker for every function, and a Node inspector on a port of the checkout's own block (9229 moved by the checkout's offset, or a base port you give: `inspectFunctions: 27150`), so two checkouts never share it. It applies only when the run starts the Functions emulator, so it fits a profile: `profiles: { functions: { integrations: { firebase: { emulators: [...], inspectFunctions: true } } } }`. `buncargo url`, `buncargo status`, `buncargo env` and the start banner show the inspector as `Functions inspector  127.0.0.1:<port>`, the address Chrome's `chrome://inspect` (Configure), VS Code's `attach` (`address` and `port`) and `node inspect` take. What it changes: executions run one at a time, so an HTTPS function that calls another function and waits for its answer waits forever; functions have no timeout; an unhandled error kills the shared worker, and the next call loads the bundle again; the emulator's "Beginning execution of" lines may name the wrong function; and the emulators report ready a few seconds later, because the worker loads the bundle up front. It pays for a large bundle that fans out to many functions (that seed: one worker under 1 GB, its 640 triggers done in a minute instead of minutes), or when you want a debugger. A config whose `functions` lists more than one Node.js codebase cannot use it: firebase-tools refuses one inspector port for several. `buncargo doctor` warns when a live suite of the checkout runs more than 5 such workers, with their count and memory (one `ps` read when you ask; nothing polls during `dev`).

`inspectFunctions` takes `true` or a base port in 1024..65535, at most 56535 because the checkout's offset can add up to 9000. The config is refused when it defines `apps.firebase` itself, or lists more than one Node.js codebase in `functions`. `buncargo url` lists the inspector's `host:port` but `open` never offers it. With `inspectFunctions` on, `doctor`'s worker-count warning is skipped.

The emulators' JVMs run in process groups of their own. Stopping or restarting the `firebase` app also stops those (`stopDescendants`), and every spawn, a restart's included, first clears a process of this checkout still holding one of the emulator ports, such as a JVM a killed CLI left, and a hub locator (`hub-<project>.json`) whose CLI is gone. When the CLI exits on its own while the run goes on (crashed, killed), what it left is stopped right away, and `buncargo status` says how it ended (`failed (signal SIGKILL)`, `exited (exit 0)`) rather than `stopped`.

Stopping takes seconds even right after a seed that queued hundreds of function calls: on the first SIGTERM firebase-tools exports the data, prints `Shutting down emulators.` and then waits up to a minute for the Functions emulator's queue, so buncargo sends a second SIGTERM 2 seconds after that line (`stopAgain`), which skips the wait. The export has finished by then; `stopAgainAfterMs` changes the 2 seconds, and `false` lets it wait. This holds for `stop`, `stop firebase`, `restart firebase`, Ctrl-C, the idle stop and `--takeover`.

The data survives: it is imported from `.firebase-emulator-data` on start and exported there on stop and restart, and the suite gets up to a minute to finish exporting before it is killed (`persist` to move it or turn it off, `stopGraceMs` for the time). Delete the directory to start empty. With `persist: false` the data lives only in memory, so a restart of the suite empties it: when `firebase` is in `seed.afterApps`, `buncargo dev` reruns the seed once the restarted suite is ready (`buncargo restart firebase --wait` waits for both, and `buncargo status` shows the seed). The Emulator UI is the `firebase` app's URL, so `bunx buncargo open firebase` opens it. `withBuncargo()` lets `next dev` serve the page from a tailnet address, a tunnel or a named host; see [Next.js](#nextjs).

**Checks.** `bunx buncargo doctor` and `setup` check that the CLI is installed and in the tested 13.x to 15.x range (fix hints use the repository's package manager), that `configFile` exists and configures an emulator, that the data and the generated config are gitignored, and, when a JVM emulator (`firestore`, `database`, `storage`, `pubsub`) runs, the Java version: below 11 fails, below 21 warns on firebase-tools 13.x and fails on 14 and later. The selected emulators' downloads must be in the CLI's cache (`FIREBASE_EMULATORS_PATH`, else `~/.cache/firebase/emulators`): a missing one fails when the egress guard covers the `firebase` app, where the CLI's own first download is refused, and warns otherwise. `bunx buncargo setup` fetches it with `firebase setup:emulators:<name>` through the project's package manager (`pnpm exec firebase …`, `bunx --no-install firebase …`).

### Expo

`expo()` gives every Expo app (named in its options, or each app whose `devCommand` runs `expo`) its own Metro port as `RCT_METRO_PORT`, and `EXPO_PUBLIC_BUNCARGO_WORKSPACE_ID`. It records the scheme and bundle id on the run, which `buncargo expo sim` and BuncargoBar's simulator button read without loading the config. See [Expo and the iOS simulator](#expo-and-the-ios-simulator).

## Waiting for a run (`buncargo wait`)

`buncargo wait --app=<name> [--timeout=<seconds>] [--hold] [--json]` blocks until an app of this checkout's run is healthy, then exits 0; it exits 1 when the app failed or stopped, 2 at the timeout, 5 when the checkout has no live run (with `--step` and `--warmed` too), and 130 or 143 when interrupted before the app is healthy. With `--hold` it stays alive until the app or its run stops, and a signal after the app is healthy exits 0. `--json` (for `--app`, `--warmed`, and `--step`; incompatible with `--hold`) prints one `WaitAppJson` document (`version`, `app`, `mode`, `outcome`, `exitCode`, `message`, optional `steps` and `warm`). That is what a script or Playwright needs ("wait for the stack, then test"), and what the Shopify integration's generated web runs.

`buncargo wait --app=<name> --step=<regex> [--since=<when>]` waits for a step instead: one the app's current process records (its [`milestones`](#milestones), or an integration's, such as a Firebase functions rebuild) at or after `--since` (a duration back from now like `30s`, or a timestamp; default: when the wait starts), matched against the step's text. A `--since` earlier than the change you wait for can match a step from before it (the reload after the previous edit). It prints each step it sees and exits 0 on a match, 3 when a failed step came first (a failed step never matches), 1 when the app went down and 2 at the timeout. `buncargo status` shows each app's last step, and `status --json` has them all on its row (`milestones`: `text`, `at`, `failed`).

`buncargo wait --app=<name> --warmed` waits for the app's [`warm`](#nextjs) paths instead: it returns once every path of the list has a `warmed <path> in …` step from the app's current process, so a warm-up that finished before the call counts, and a restart warms again. It prints each warm-up step it sees and exits 0 when all are warmed, 3 when a path failed to warm (a 5xx or no answer), 4 when the app has no `warm` list, 1 when the app went down and 2 at the timeout. The run records the list on the app's row (`warm` in `status --json`). The steps it reads are the row's `milestones`, which keep a process's last 20: an app whose own `milestones` record many steps can push a warm-up step out, and the wait then runs to its timeout. Unlike `--step=warmed`, which matches the first path warmed after the call, it waits for all of them.

`buncargo wait --seed [--timeout=<seconds>] [--json]` waits for the run's seed instead: `dev --detach` returns before a seed that runs after the apps (`seed.afterApps`, or `beforeApps: false`), so `dev --detach && buncargo wait --seed` returns once it is done (`dev --detach --wait-seed` does both in one command). It says how long the seed took. It reads the newest live run of the checkout and its latest seed, the run's own or a rerun after a restart, and returns at once when that seed has already ended. It exits 0 when the seed succeeded or `seed.check` found it not needed, 1 when it failed (its output: `buncargo logs seed`), 2 at the timeout (default 120 seconds, `0` waits for ever), 4 when the run runs no seed after its apps (none configured, `--no-seed`, or one that ran before the apps and had finished when `dev --detach` returned), 5 when the checkout has no run or the run ended before its seed did, and 130 or 143 when interrupted. A run records that it will seed (`seedPlanned` on its entry) before the seed starts, so a wait begun before then waits rather than reading "no seed". `--json` prints one `WaitSeedJson` document: `outcome` (`succeeded`, `not-needed`, `failed`, `timed-out`, `no-seed`, `run-ended` or `interrupted`), `exitCode`, and `seed` as `status --json` has it once it started. A restart that stops a running seed leaves the stopped seed's `running` entry until the rerun begins, so the wait goes on through it.

## Discovered workspaces

```typescript
apps: {
	...discoverApps({ globs: ["apps/extension-*", "extensions/*"], prebuild: "build" }),
}
```

`discoverApps` makes a worker for every workspace matching the globs that defines the `script` (default `dev`), named after its directory. A `server` kind takes a base `port`. When a workspace defines the `prebuild` script, it runs once, before the watcher starts. Two workspaces with the same name are an error, not a silent overwrite. `buncargo build --discovered` runs every discovered app's `build` in order, for CI and deploys.

Set `runner: "npm"`, `"pnpm"`, or `"yarn"` to use that package manager for the dev, prebuild, and build scripts; Bun remains the default. Script names are passed literally.

```ts
import { defineDevConfig, discoverApps, mergeConfigs } from "buncargo";

const shared = defineDevConfig({
  projectPrefix: "shared",
  services: {},
  env: () => ({ LOG_LEVEL: "info" }),
});
export default mergeConfigs(shared, {
  projectPrefix: "my-project",
  apps: discoverApps({ globs: ["apps/*"], runner: "pnpm", prebuild: "build" }),
  env: () => ({ LOG_LEVEL: "debug", PROJECT_FEATURE: "enabled" }),
});
```

`mergeConfigs` keeps added service, app, and env keys in its result type. Both shared env builders run, with override values winning. App and service entries are replaced by key, while hooks, options, tasks, and profiles merge by key.


## Captured output and generated files

```typescript
apps: {
	shopifyCli: {
		kind: "worker", devCommand: "shopify app dev",
		captures: {
			appUrl: { pattern: /Using URL:\s*(https:\/\/[^\s│|)]+)/, as: "publicUrl" },
			ready: { pattern: /Ready, watching for changes in your app/, as: "event" },
		},
	},
	api: { port: 3000, devCommand: "bun run dev", restartOn: ["captured.appUrl"] },
},
generatedFiles: [{
	path: "extensions/customer-account-prints/src/application-url.generated.ts",
	render: ({ captured, env }) =>
		`export const APPLICATION_URL = ${JSON.stringify(captured.appUrl ?? env.BASE_URL ?? "")}\n`,
	gitignore: true,
}],
```

`captures` read an app's stdout and stderr, with colour codes and box-drawing characters stripped and only complete lines matched. In the TUI every app runs under its own pseudo-terminal; a hyperlink is read as its target and a cursor jump as a line break, so URLs inside a full-screen app's links are captured too. A stream-mode attached app gets a pseudo-terminal of its own too, so it keeps its TTY while its output is read. A `publicUrl` capture becomes `publicUrls.<app>` and `<APP>_PUBLIC_URL`, exactly like a tunnel URL, normalized to its origin. A `value` capture becomes `captured.<name>` in hooks, `envVars`, generated files and `buncargo env --get captured.<name>`. An `event` capture only fires `onCapture`, which every kind also fires. A capture's `label` shows the value in `buncargo env`, `buncargo url` / `open`, the run registry and BuncargoBar, and its `env` sets that env var for every process, beneath the config's own `env`. So `stripe listen` needs no integration to put its webhook secret in `STRIPE_WEBHOOK_SECRET`. Mark a credential like that one `secret: true`: it stays in this run's environment, hooks and generated files, and never reaches the run registry, so BuncargoBar, a `label` and `buncargo env` in another terminal never show it. A value is reported when it appears and whenever it changes. When one changes, generated files re-render, and apps whose `restartOn` names it restart with fresh env.

#### Milestones

`milestones` name the steps of an app's start worth reporting, picked out of
its output like `captures` (complete lines, colour codes and box-drawing
stripped): each a `pattern` and the `text` to report, fixed or built from the
match, and `failed: true` for a step that went wrong (a reload that failed).
Every match of every process counts, so a step the app prints again (a
reload) is reported again. The run records them on the app's row in the run
registry, under the process that printed them, the last 20 per process, with
the steps integrations report (`step()` in `onAppReady`, such as a Firebase
functions rebuild). `buncargo status` shows the last one,
`buncargo restart <app> --wait` prints them as they come, and
`buncargo wait --app=<app> --step=<regex>` waits for one (exit 3 when a failed
one comes first).

```ts
web: {
	port: 3000,
	devCommand: "next dev",
	milestones: [{ pattern: /Compiled .* in (\S+)/, text: (m) => `compiled in ${m[1]}` }],
},
```

A URL wider than the app's terminal is wrapped by the app itself (Ink, which Shopify CLI draws with, inserts hard newlines at the pane's width), so the scanner joins a row back onto a line that ends in a URL when the row continues it: a single token of URL characters, padding and frame aside, or the first token when the URL above cannot be complete without it. A URL counts as complete when its host is `localhost`, an IP, or a dotted name with a plausible TLD that does not stop part-way through a known tunnel domain (`https://a-b.trycloudflare` does). A `publicUrl` capture only ever takes a complete URL; a URL ending the newest line that cannot be complete waits for the next row; and a later, longer match replaces one that looked complete too early.

`generatedFiles` render before servers start (render a placeholder for what is not known yet) and again when a capture, a tunnel URL or a port changes. They are written atomically, and not at all when the content is unchanged, so watchers stay quiet. `buncargo generate` renders them once without starting anything; it uses a live run's captures, or what the environment hands it in CI (`BASE_URL=https://… bunx buncargo generate`). `setup` and `doctor` warn about a `gitignore: true` file that git does not ignore.

## Exclusive leases

`exclusive: "shopify-app:<client_id>"` marks a resource only one run on the machine may use at a time: one Shopify dev app, whose URL is rewritten by whoever ran `app dev` last; one Stripe webhook forwarder; one ngrok domain. The lease is taken before the app spawns and dropped when the run exits, or crashes. With `--takeover` (or `y` at the prompt), buncargo stops the holder's app and takes the lease. Otherwise a second run names the holder (project, worktree, branch, pid), its checkout path and since when it has held the lease, and the two ways to get it: `buncargo dev --takeover`, or ending that run (`buncargo stop --all --root <checkout>`). What it does next depends on the app: an `essential: false` app, like the Shopify CLI, is skipped and the rest of the run starts, with a warning before the banner that is repeated in the TUI's Overview, where the scrollback is out of sight; an essential app refuses the run. In a terminal it asks first, and a bare Enter means "skip" or "cancel" respectively. A run left with nothing to start fails with the same explanation. A library `start()` takes the same leases and holds them until `stop()` or until its process exits; it answers a held lease the way `dev` does without a terminal, skipping an `essential: false` app with a warning and throwing for an essential one, with the holder and `buncargo stop --all --root <checkout>` in the message. `buncargo runs` and BuncargoBar list who holds what.

## Container runtime

Services run on Docker by default. On macOS 26 or later on Apple silicon they can run on [Apple `container`](https://github.com/apple/container) instead, which boots each container in its own lightweight VM with no Docker Desktop.

```ts
export default defineDevConfig({
  projectPrefix: "myapp",
  docker: { runtime: "auto" },
  services: { postgres: { port: 5432 } },
});
```

The selection is read from `--runtime`, then `BUNCARGO_CONTAINER_RUNTIME`, then `docker.runtime`, then the `"docker"` default. `"auto"` uses Apple `container` whenever it is installed on a supported Mac, and Docker otherwise. It does not switch to Docker just because Apple's system service is stopped, which it is after every reboot: the two runtimes keep their volumes in different places, so a switch would start the project on an empty database. Buncargo starts the service instead. An explicit `"apple"` likewise fails with instructions rather than switching.

Both backends use `dev.config.ts`, the generated Compose model, inspection commands and named `.localhost` URLs. Apple's CLI has no compose support, so buncargo translates the generated service model into one `container run` per service, matching on the `buncargo.*` labels both backends write.

**Requirements.** macOS 26+ on Apple silicon, with `container system start` having been run once (the first run installs a kernel and needs a terminal, so buncargo will not do it for you). After that, buncargo starts the system service itself when a run needs it, except under CI.

**Known gaps** compared with the Docker backend:

- `restart:` policies are dropped, because Apple has no equivalent. This changes nothing in practice: buncargo starts containers per `dev` run and the watchdog stops them, so no restart policy is part of the contract either backend offers.
- Compose `healthcheck:` and `depends_on:` ordering are not translated. Buncargo still runs its configured published-port probes; portless containers use process-state readiness. Use Docker when container dependencies require Compose health/completion conditions.
- Finite jobs (`kind: "job"`) require Docker. Apple selections containing a job fail before startup mutations because that backend cannot verify job exit codes.
- Any other compose key that cannot be translated is listed in a warning rather than silently ignored.
- **No DNS between containers.** Every Apple container joins one builtin `default` network (`192.168.64.0/24`), so containers can already reach each other by IP. Resolving each other by *name* needs `container system dns create`, which must run as an administrator; buncargo keeps a single deliberate `sudo` seam for the hosts daemon and does not add a second one. Note also that a container's hostname is `<project>-<service>` (for example `myapp-main-postgres`), not the compose service name. Apps on the host are unaffected: they reach services on `localhost:<port>` either way, which is how buncargo wires them already.
- Bind-mounting a host directory into an image that `chown`s it fails on virtiofs. The built-in presets all use named volumes, which are unaffected.
- Interpolation is translated for `${VAR}`, `${VAR:-default}`, `${VAR-default}`, `${VAR:?error}` and `$$`. A service using any other form (`${VAR:+x}`, a default that holds another `${...}`) fails to start on Apple, naming the value.
- New named volumes are created with a 256 GB size limit (sparse, so they take only the space used). Apple cannot grow a volume afterwards. Volumes created before this limit keep their size.
- Published ports listen on IPv4 only, so `bind` takes an IPv4 address. Clients that connect to `localhost` fall back from `::1` to `127.0.0.1` (Bun, Node and Python all do).
- A container name longer than 63 characters, the most Apple accepts, is shortened and ends in a hash of the full name.
- Memory and CPU default to Apple's 1 GiB and 4 CPUs per container. Set `mem_limit` and `cpus` on a service that needs more.

`service.postgres()` needs no special handling: Apple's named volumes are formatted filesystems, so a fresh one already contains `lost+found` and `initdb` refuses to use it as a data directory, and Postgres 18+ images expect `PGDATA` in a subdirectory too; the preset points `PGDATA` at `/var/lib/postgresql/data/pgdata` automatically in both cases. Docker on Postgres 16/17 keeps the mount root, so an existing project's data stays where it is.

## The project's Node

With `node: "project"`, buncargo runs the checkout on the Node it asks for instead of the `node` first on `PATH`. It reads `.nvmrc`, else `.node-version`: `22`, `v22`, `22.21`, `22.21.0`, `lts/*` (the newest installed even major; an even major is LTS only from the October after its release, which an install cannot tell), `lts/<codename>` (`lts/jod` is 22) and `node` (the newest installed). Ranges such as `>=22` and `system` are not read; the start says so and keeps `PATH`'s Node. buncargo looks in the version managers' own directories, without running any `node`:

| Manager | Where |
| --- | --- |
| nvm | `$NVM_DIR/versions/node`, default `~/.nvm` |
| fnm | `$FNM_DIR/node-versions`, default `$XDG_DATA_HOME/fnm` (`~/.local/share/fnm`), `~/Library/Application Support/fnm` on macOS, or `~/.fnm` |
| Volta | `$VOLTA_HOME/tools/image/node`, default `~/.volta` |
| mise | `$MISE_DATA_DIR/installs/node`, default `~/.local/share/mise` |
| asdf | `$ASDF_DATA_DIR/installs/nodejs`, default `~/.asdf` |

It picks the newest install that matches and puts its `bin` first on `PATH` for the apps, tasks, `exec`, migrations, the seed and generated files; `buncargo env` shows that `PATH` under `vars`, so `eval "$(buncargo env --export)"` puts it first in your shell too. The start says which it chose (`✓ Running on Node 22.23.5 (nvm, .nvmrc v22)`) and `doctor` lists it. With no match it warns, names the install command for the first manager it found (`nvm install 22`, `fnm install 22`, `volta install node@22`, `mise install node@22`, `asdf install nodejs latest:22`), and leaves `PATH` as it is. `buncargo check`, `predeploy`, `typecheck` and integrations' own version probes keep the shell's `PATH`. `env.buildEnvFingerprint()` leaves `PATH` out, since it names this machine's directories.

A `firebase()` app runs the Firebase CLI on that Node, and the Functions emulator runs the function workers on the CLI's own Node, so the emulator's `Your requested "node" version "22" doesn't match your global version "24"` goes away once `.nvmrc` matches `functions.runtime`. The egress guard's `NODE_USE_ENV_PROXY` check judges the chosen Node too.

## Startup speed

`buncargo dev --timing` (or `BUNCARGO_TIMING=1`) measures startup from CLI entry through successful app readiness. `--timing-json` emits one JSON record with `totalMs`, `phases`, and numeric `counters`. Reports also appear on startup failure; credentials and command contents are not included. Phase durations can overlap; "entry to first app spawn" is a cumulative milestone. `dev --detach --timing` prints the same breakdown after the outcome without changing when the command returns. The run reports it once ready, a `seed.afterApps` seed included, so when that seed is still running as the apps come up, `--timing` says so instead: add `--wait-seed` to wait for both, or read the seed's duration from `buncargo wait --seed` or `buncargo status` (the run's log has the breakdown once it is reported). `--timing-json` prints the JSON record, and with `--json` the document carries it as `startup`.

Warm startup skips container reconciliation only when every selected service is running with its matching `buncargo.service-hash`. Service fingerprints include effective environment values, user labels, and referenced volume definitions, and remain stable when an unrelated service joins or leaves the selection. External build/env-file inputs and unresolved Compose interpolation trigger reconciliation because equality cannot be proven.

App readiness retries start at 20 ms and back off to 100 ms, so an app is seen ready at most 100 ms after it answers. An explicit `waitForServer(url, { interval })` keeps a fixed cadence. Container commands and probes are asynchronous and cancellable, and app health checks run concurrently. An explicit `healthEndpoint` requires a successful HTTP status; `healthEndpoint: false` explicitly disables that check. Listener and container inventory are read concurrently through cancellable snapshots, once per startup phase. Registry updates and process birth identities are batched, and unchanged generated files are not rewritten.

## Startup order

```
validate selected apps, dependencies, attachment, and expose targets
  → activate named hosts for dev
  → start early selected containers, wait for service readiness and job completion
  → sync envFile → beforeMigrations → migrations → optional generation → container hook → seed
  → start afterPreparation containers and wait for readiness
  → beforeServers → render generated files
  → spawn wave 1, layer by startAfter layer (prebuilds first), each layer healthy before the next
  → open requested tunnels and inject public URLs
  → spawn wave 2 → wait for wave 2 health → afterServers
```

`needsPublicUrls` splits waves only with `--expose`. **`requiredApps` does not order readiness**: it only adds apps to the selection, and they start in the same wave as the app that requires them. For ordering, use `startAfter: ["api"]`, which spawns an app only once `api` is healthy (a worker: spawned and alive), in every mode, not just around `--expose` tunnels. It selects its targets too, and a cycle is a config error. `prebuild` runs a command to completion before an app's `devCommand` starts, beside the prebuilds of its wave; the app spawns only after it succeeds. Healthy existing apps are reused. Both CLI and library server startup call server hooks once; `start({ startServers: false })` performs preparation without server hooks.

| Command | Work |
| --- | --- |
| `dev` | Containers, migrations, generation, seed, apps, readiness |
| `dev --up-only` | Containers and dotenv sync; no migrations, generation, seeds, or apps. The containers live as long as the checkout |
| `dev --migrate` | Early containers, dotenv sync, bootstrap and migrations; no generation, seeds, late containers, or apps |
| `dev --seed` | Selected containers and preparation, including bootstrap and forced seed (starts and gracefully stops `seed.afterApps` prerequisites, or reuses healthy running ones) |
| `dev --down` / `--reset` | Stop; reset also removes volumes. `--down` keeps services another live run of the checkout uses; `--reset` does not |

A config with services and no apps starts every service. When nothing in the
selection is an app buncargo spawns (no apps, or only `devCommand: false` ones),
`dev` holds the containers until Ctrl-C like any run, then releases them to the
idle hold; `--detach` returns once they are ready.

Ctrl-C (or `SIGTERM`, `SIGHUP`) ends a `dev` run wherever it is: the apps stop,
its named hosts and tunnels are released, the containers wait out the idle hold,
and `dev` exits 130 (143, 129). A second Ctrl-C while apps are still stopping names
them instead of exiting: an app can take its `stopGraceMs` to save data, such
as the Firebase emulators' export, and a third Ctrl-C exits without waiting for
it, which can lose that data. Once the apps are down, a second Ctrl-C exits at
once and skips the rest of the cleanup; the next `dev` in the checkout replaces
whatever was left running.

Mutually exclusive modes cannot be combined. Configuration, selection, dependency
references and cycles are validated before startup changes host configuration or
starts resources.

### App-only selections

Use `services: {}` for a project with no containers. In a mixed config, an app
without `requiredServices` can start independently of the container-backed apps:

```ts
import { defineDevConfig, service } from "buncargo";

export default defineDevConfig({
  projectPrefix: "example",
  services: { postgres: service.postgres() },
  apps: {
    marketing: {
      port: 4321,
      cwd: "packages/marketing",
      devCommand: "bun run dev",
    },
    api: {
      port: 3000,
      cwd: "packages/api",
      devCommand: "bun run dev",
      requiredServices: ["postgres"],
    },
  },
});
```

`bunx buncargo dev --apps=marketing` allocates its app port, injects its environment
and supervises the process without resolving a container runtime, writing Compose,
or starting/stopping containers. Named hosts and tunnels remain available when
configured. Explicit diagnostic and shutdown commands can inspect configured
infrastructure.

A partial app-only start refuses a port conflict, or a block another checkout now
claims, that would relocate an unselected persisted service. Free the conflicting
port or start the full environment to reconcile its shared allocation.

### Portless workers

Use `kind: "worker"` for a long-running process without an HTTP listener:

```ts
apps: {
  jobs: {
    kind: "worker",
    cwd: "packages/jobs",
    devCommand: "bun run dev",
    requiredServices: ["postgres"],
    staticEnv: { QUEUE_NAME: "local" },
  },
},
```

Workers require a command and reject `port`, `expose`, `healthEndpoint` and Expo
configuration. They receive shared environment values and app overlays, but have
no generated `PORT`, `HOST`, allocated port or URL. Inherited or explicitly
configured environment values still apply. Computed port/URL types omit workers.

Worker readiness means spawned and still alive; it does not prove a connection to
a queue or database. An unexpected exit, including zero, fails supervision.
Deliberate stops remain clean. Library startup keeps supervising after returning
PIDs; cancellation and `env.stop()` clean up owned process groups.

The CLI reuses a live worker in the same checkout. `dev --takeover` explicitly
stops it and starts it in the current run. Direct library startup refuses a
duplicate worker. Ownership uses PID and process birth identity, so simultaneous
starts cannot create duplicate consumers and worktrees stay separate. Workers
appear in logs and the run registry; `buncargo stop jobs --run=<session>` stops an
owned worker. A reused worker must be stopped through its owning run.

### Portless containers and finite jobs

Omit `port` for an internal container: it has no host publication or generated URL.
Buncargo waits for the runtime to report it running. That establishes process
startup; use Docker Compose health conditions for stronger container dependencies.
Host endpoint options and host-derived environment mappings require a port.

Use a job for a finite container command. This example imports fixture data after
database preparation:

```ts
services: {
  postgres: service.postgres(),
  importData: service.job({
    afterPreparation: true,
    healthTimeout: 60_000,
    docker: {
      image: "postgres:16",
      environment: { PGPASSWORD: "postgres" },
      volumes: ["./scripts/import.sql:/setup/import.sql:ro"],
      command: ["psql", "-h", "postgres", "-U", "postgres", "-f", "/setup/import.sql"],
      depends_on: { postgres: { condition: "service_healthy" } },
    },
  }),
},
apps: {
  api: {
    port: 3000,
    devCommand: "bun run dev",
    requiredServices: ["importData"],
  },
},
```

`service.job()` sets `kind: "job"` and `rerun: "always"`, and its type refuses a
port, URL or health check, so a function that builds jobs needs no `as const`.
`requiredServices` selects the job; Compose dependencies select PostgreSQL too.
Compose references use `serviceName` when it differs from the config key.
A container depending on a job uses `condition: "service_completed_successfully"`.
Completion references must target jobs; `service_healthy` cannot target a job.

A preset's Compose healthcheck probes every 250 ms until the first pass, so a
container waiting on `service_healthy` starts promptly, then every 10 seconds; a
service that stops answering reads as unhealthy after three failures in a row,
about half a minute. This uses Compose's `start_interval`, which needs Docker
Engine 25 (API 1.44) and Compose 2.24. On an older engine, or one that reports an
older API as Podman 5 does, buncargo starts from a copy of the generated file that
keeps the 250 ms pace throughout. Compose 2.20.2 to 2.23 ignores the key, so
`service_healthy` can take 10 seconds; older Compose refuses the file. To choose
another pace, set `docker.healthcheck` on the preset.

A running job is not complete. Exit zero satisfies completion; nonzero exit
prevents subsequent preparation/apps from starting and reports recent job output.
Jobs cannot publish ports, expose endpoints or set restart policies. Completion
requires Docker; Apple rejects job selections before starting resources.

`rerun: "always"` is required and is the only supported policy. First startup runs
the job; later startups rerun completed or failed jobs. Configuration changes
reconcile the container, and volume resets run initialization again. An already
running matching job is awaited. The consumer must make repeated execution safe.
Late startup does not rerun jobs already completed in the early phase.

### Selection-aware preparation

Declare service prerequisites on migrations and seeders to scope their side effects:

```ts
prisma: { service: "postgres", cwd: "packages/prisma" },
hooks: {
  beforeMigrations: async (ctx) => {
    await ctx.exec(["bun", "scripts/bootstrap-roles.ts"]);
  },
},
migrations: [{
  name: "extra-schema",
  command: "bun scripts/migrate.ts",
  requiredServices: ["postgres"],
}],
seed: {
  command: "bun scripts/seed.ts",
  requiredServices: ["postgres"],
},
```

| Preparation | Selection rule |
| --- | --- |
| Automatic Prisma migration/generation | `prisma.service`, default `postgres`, must be selected |
| Migration/seed with `requiredServices` | Every listed service must be selected |
| Seed with `afterApps` | Every listed app (and any `requiredServices` if also given) must be selected; runs after those apps report ready |
| Migration/seed without prerequisites | Runs when at least one service is selected |
| Migration/seed with `requiredServices: []` | Also permitted in app-only runs |
| `beforeMigrations` | Selected Prisma database; without Prisma configuration, any selected service |
| `afterContainersReady` | Runs after migration/generation, before seeding, when services are selected |

A selection that skips the seed is fine for `dev`, but `dev --seed` asks for it:
there it fails before anything starts, naming the services or `afterApps` the seed needs
(`--seed --apps=web` when `web` does not require `postgres` or `firebase`).

When a profile's `apps` or `--apps` leaves out an app `seed.afterApps` names (a lite
profile without `admin`, with `afterApps: ["firebase", "admin"]`), `dev` and library
`start()` skip the seed and start the rest: neither `seed.check` nor `seed.command` runs,
and the run prints one line naming the missing apps (`Seed skipped: seed.afterApps waits
for app admin, which this run does not start.`) and the command that seeds: `dev --seed` with
the current `--apps` plus the missing ones, or without `--apps` and `--profile`. A forced seed in `start({ seed: "force" })`
reports `not-needed` the same way.

When `seed.afterApps` names app-hosted prerequisites (such as `afterApps: ["firebase"]`
for the Firebase Emulator Suite), buncargo spawns those apps (and their transitive
`startAfter` dependencies) first, waits for them to report ready, and then runs
`seed.check` and `seed.command`. With `beforeApps: true` (the default), all other
selected apps wait for the seed to finish before spawning; with `beforeApps: false`,
other apps start alongside the prerequisite wave while the seed still waits for
`afterApps` to become ready first, and `afterServers` / readiness wait for both.
`buncargo dev --seed` and `buncargo ci --seed` start only the `afterApps` prerequisites
(reusing already-running healthy ones without stopping them), wait for readiness, run
the forced seed, and gracefully tear down temporary apps honoring `stopGraceMs`
(so Firebase's `--export-on-exit` finishes).

With `beforeApps: false` every app can read `ready` while the seed still fills
their data, so the run records the seed on its entry in `~/.buncargo/runs.json`:
`buncargo status` prints a `seed:` line under the apps (running for how long,
or `succeeded` / `failed` and how long it took, with its command), and
`status --json` has it as each run's `seed` (`status`: `running`, `succeeded`,
`failed` or `not-needed`; `command`, `startedAt`, `durationMs` once it ended).

An app in `seed.afterApps` that keeps its data only in memory (`ephemeralData:
true`; the `firebase()` integration sets it with `persist: false`) comes back
empty from a restart. `buncargo dev` then reruns the seed, forced past
`seed.check` (which may read other services that kept their data), once the
restarted app is ready again, integration `onAppReady` steps included. Its
output goes to the `seed` pane and `seed.log` like the first run's; one seed
runs at a time, and restarts asked for while one runs rerun it once after it.
A failed rerun is reported and the run goes on. The entry's `seed` then names
the apps it followed (`rerunAfter`). Its first start never reruns it, and
neither does a library `start()`, `--no-seed`, or an app that keeps its data.

An app the seed needs (one in `seed.afterApps`, or one they start after) that
goes down while a seed runs, a restart or `buncargo stop <app>` of it, stops
that seed: `dev --detach` returns before a `seed.afterApps` seed, so a
`restart` right after it lands on the run's own seed. Buncargo stops the
seed's process group, never counts that seed as failed (whether it was the
run's own seed or a rerun) and runs it again, forced, once those apps are all
ready again; a stopped app once `restart` starts it. One that failed instead
(crashed, or its restart never came up) fails the seed, as running the seed
against it would. Until the rerun begins, `status` still shows the stopped
seed (or the last one that ended); the rerun then names the apps that stopped
it (`rerunAfter`). This holds for an app that keeps its data too, since a seed
stopped halfway has to run again either way, and for a library `start()`.
A restart before the run's own seed begins needs no rerun: that seed runs
once the app is ready.

`beforeMigrations` runs after early container readiness and job completion, before
automatic Prisma migrations and ordered custom migrations. Hooks, generation
checks and seed checks receive expanded `selectedApps` and `selectedServices`.
`ctx.exec` uses the migration environment and carries cancellation; pass
`ctx.signal` to custom I/O. Bootstrap or migration failure prevents later work.
Bootstrap/migration success is not cached by configuration hash.

Set `afterPreparation: true` on a service that needs migrations or seed data before
starting. It starts after generation, `afterContainersReady` and seed, and must be
ready before apps start. Early services cannot depend on late ones, and migration,
seed or Prisma prerequisites cannot require late services. Independent containers
within a phase and apps within a wave run concurrently. `requiredApps` expands
selection only; it does not create per-app or host-to-container readiness barriers.

Containers-only mode skips all preparation hooks, migrations, generation and seed.
`dev --migrate` runs bootstrap and migrations through the same lifecycle path.
Direct `buncargo prisma <args>` is a Prisma passthrough with the database environment;
it does not run development bootstrap hooks or the complete preparation/seed lifecycle.
It starts only the database, claims it while Prisma runs (so `ls`, `stop` and the sweep
see it) and releases it into the usual idle hold when Prisma exits. Its stdout is Prisma's
alone, so `buncargo prisma migrate diff --script > migration.sql` writes only SQL; its own
lines go to stderr. `unsetEnv` does not apply to the Prisma CLI, which reads those variables
to guard destructive actions in an agent's shell. Without a terminal, `migrate reset`,
`db push --force-reset`, `db push --accept-data-loss` and Prisma 8's `db update --delete`
refuse unless `--yes` is passed
(CI and `--db=scratch_<name>` are exempt).
Every name in `prisma.urlEnvVar` is set to the checkout's database URL. Before Prisma
starts, any other inherited variable holding a Postgres URL on another host or port is
named, with its host and port but never its credentials: a `prisma.config.ts` that reads it
sends Prisma there. While one is set, a destructive command refuses, `--yes` or not; unset
the variable or add it to `prisma.urlEnvVar`.
`--db=<database>` runs Prisma against another database of the same Postgres (one
`buncargo sql --create-scratch` made), pointing every variable that names the checkout's
database at it, as `exec --db` does.
On Prisma 7, before `migrate deploy`, `migrate dev` and `migrate status`, buncargo compares the database's
`_prisma_migrations` with the migration folders. When the database applied migrations the
checkout no longer has (a squashed or rewritten chain), it names them and exits 4 without
running Prisma: only recreating the database, `buncargo dev --reset --yes`, gets past it, and
that drops the data.
Startup failure and cancellation retain shared-container ownership rules instead
of tearing down other runs' resources.

## Output: the TUI and stream mode

A run shows its apps' output one of two ways, never both: two writers on one
screen is what garbles a full-screen app like Shopify CLI or Expo.

| Mode | When | What you see |
| --- | --- | --- |
| TUI | a terminal (the default) | A sidebar with the **Overview** and every app; the main pane shows all apps' lines interleaved, or the selected app's own terminal |
| Stream | otherwise (CI, agents, piped output, `--no-tui`) | Prefixed lines (`➜ api …`). Apps get pipes, so full-screen tools print plain lines on their own |

In the TUI every app runs under its own pseudo-terminal sized to the pane, with
an xterm.js screen and 3,000 lines of scrollback (full rotated logs stay on disk for `l`), so a full-screen app renders
natively and the others are one keypress away. The Overview gets the lines a
full-screen app scrolls past and its status events (ready, stopped, captured
URLs), not its live footer.

| Key | Action |
| --- | --- |
| `↑` `↓` / `k` `j` | Select the Overview, an app, or a reactive task |
| `0`–`9` | Jump directly to the Overview (`0`) or pane `1`–`9` |
| `Enter` | Interact: keys go to the selected app (Shopify's `p`/`q`, Expo's menu) |
| `Esc` (or `Ctrl-]`) | Leave interact mode. An app therefore never receives a bare Esc; arrow keys and Alt combinations still reach it |
| `Esc` | Clear active search, close info overlay, or return to the Overview |
| `/` | Live search in Overview (filters + highlights) or the selected app pane (`n` / `N` cycle matches) |
| `e` | Overview: errors and warnings only (keeping multi-line error blocks and stack frames whole) |
| `w` | Overview: toggle soft line wrapping |
| `o` / `y` | Open or copy the app's URL (the Overview offers a picker). With no browser on the machine buncargo runs on (a remote server), `o` copies the URL instead |
| `r` | Restart the selected app (or run the selected reactive task on demand). On an app the run left out (`off`), start it |
| `s` | Stop or start the selected app without ending the run (starts an `off` app, or cancels a running reactive task) |
| `c` | Clear the current pane |
| `l` | Open the app's log in `$PAGER` (the Overview opens a chronologically merged log); `q` or `Ctrl-C` closes it and the run keeps going |
| `b` / `[` | Collapse or expand the sidebar |
| `i` / `?` | Toggle the environment info and keybinding overlay (services, ports, URLs, links, profile) |
| Mouse wheel, `PgUp` `PgDn`, `Ctrl-U` `Ctrl-D` | Scroll the Overview or the selected app's scrollback |
| `End` / `Home`, `G` / `g` | Back to the live output / the oldest line kept (declared app actions like Shopify's `g` take priority) |
| Click in the sidebar | Select the Overview, an app, or a task (sidebar scrolls automatically in short terminals) |
| Drag in the pane | Select text; releasing copies it to the clipboard |
| `t` | Connected to an already running instance: stop its apps and run them in this terminal |
| `q` | Quit the run (or disconnect when attached to an existing instance, leaving it running) |

When `buncargo dev` runs in a terminal (without `--no-tui` or `--takeover`) and one live buncargo instance of the same checkout (another terminal or `dev --detach`) runs every selected app itself, `dev` opens the TUI connected to that instance instead of prompting. Its logs stream live from `.buncargo/logs/` and app statuses follow `runs.json`; `r` asks the instance to restart an app and `s` stops that app's process (an app the instance only reused is left alone). A box at the bottom of the sidebar shows the connection, with `[t] Restart here` (click it or press `t`) to stop those apps and run them in this terminal. Once the instance ends, the box says so and `t` starts them here. `q` or `Ctrl-C` disconnects and leaves the instance running. `dev` keeps the takeover prompt when something outside buncargo holds a port, when the apps are split across runs, with `--no-tui`, or when a seed or `--with-links` still has to run. A seed after the apps (`seed.afterApps`) is the connected instance's when it runs those apps itself and ran that seed, is running it or is about to, so it does not keep the prompt; one that instance never ran or that failed does.

Drag in the main pane to select text: it is highlighted, and releasing the
button copies it to the clipboard (`pbcopy`, `wl-copy` or `xclip`; over SSH or
without one, OSC 52 through the terminal). The selection stays inside the
pane, so no sidebar text comes along, and a line cut off with `…` copies in
full when the selection reaches the pane's edge. A line an app wrapped to fit
the pane (Shopify CLI does) copies as one line, so a long URL comes out whole.
This is the TUI's own
selection, because the terminal cannot select while the TUI reports the mouse;
Option-drag (iTerm, Terminal) or Shift-drag (most others) still selects
natively.

The selected app's URL in the header is a terminal hyperlink (OSC 8): in a
terminal that supports them, clicking it opens it in the browser of the machine
the terminal runs on, which is the one to use when buncargo runs on a remote
server.

Keys an app declares in `actions` show in the footer once their capture has a
value. Anything else that prints during the run (hooks, warnings) lands in the
Overview as a `buncargo` line. The terminal is restored on every exit path,
including a crash.

`o`, `buncargo open <app>` and BuncargoBar's Open use one rule, recorded per app
in the run registry as `openUrl`: a public tunnel URL when the app is exposed,
else the named `https://` host while the hosts daemon serves it, else loopback.

Both modes write each app's output, plain, to `.buncargo/logs/<run>/<app>.log`
(the last ten runs, and any older run still going; 5 MB per file), and a seed that runs beside the apps
(`seed.beforeApps: false`) to `seed.log`. `buncargo logs [app] [-f] [--since=5m]
[--errors] [--run=<sessionId>]` reads the live run that runs `app`, else the last run with a log
for it; without an app, the last run. `--run` picks a run by the session id `buncargo runs` prints,
and `-f` ends once that run has ended. `--errors` keeps the lines that read as errors: a level
the logger wrote (`INFO:`, `[WARN]`, `level=info`) wins over words like "failed", and a structured
block an error line opens (`[ERROR] job.completed {` … `}`) is kept whole.

### Non-essential apps

`essential: false` keeps the run going when that app exits. It shows as stopped
(or failed) with its exit code, its pane keeps its last output, and `r` in the
TUI or `buncargo restart <app>` starts it again without re-running anything
else. It never holds startup up: it is health-checked on the side, and one that
never answers is stopped and shown as failed. In stream mode the run prints the
app's last error lines and the restart command.

### Starting an app the run left out

`--apps` and profiles (a `default` one included) start only some apps. The TUI
lists the rest under them as `off`, and `r` on one starts it in the running
run, with its `requiredApps` the run has not started; `buncargo restart <app>`
does the same from another terminal. It joins the run as an `essential: false`
app, since the run went on without it: its exit never ends the run, and `r`
starts it again. Its `startAfter` apps come up first. A service it needs that
the run did not start is started and migrated before it. A lease another run
holds refuses it, without a prompt over the TUI (`--takeover` on the run still
takes it over), and so does a `preflight` step of its own that needs a terminal, such as
an expired Shopify CLI session. An app already answering on its port outside the
run (another run of the checkout, a terminal) is never started twice: asking for
it is refused, a required app answering there is used where it runs, and a port
held by something else refuses the start. `status` lists only apps no live run
of the checkout runs. Asking again while it starts answers that it is starting.
Asked while the run is still starting (its seed after the apps, a later wave),
`r` and `buncargo restart` wait for that and start the app then; `restart`
says it waited. `buncargo stop <app>` stops it again, and it
stops with the run. Integrations that tailor the environment to a profile's apps (the
`firebase()` emulator variables) keep the profile's view, so start such an app
with the profile or `--apps` instead.

Once its own apps are up, the run says which apps it left out (each with the
services it lacks) in the Overview, in stream mode and in its log. `buncargo
status` lists them under the run's apps as `off`, with the command that starts
each, and `status --json` has them in each run's `startable`: the `apps` it
would start, the `missingServices` that come up first, and the `command`
(`buncargo restart <app>`).

```ts
profiles: { default: { apps: ["web"] } }, // `mobile` is off until `r` starts it
```

### When an app does not come up

In `buncargo dev`, an app that does not become ready, crashes while it starts,
or cannot be started again by a restart is stopped and shown as failed, and the
other apps keep running; `buncargo restart <app>` tries it again, and once it is
up its exit ends the run like any app's. The run still fails when nothing else
is left, or when another app `startAfter`s the failed one.
`options.onAppFailure: "stop-run"` ends the run instead, which is what `ci` and a
library `start()` always do.

A worker, or an app with `healthEndpoint: false`, has started once it is spawned
and the rest of its wave is up, so its crash after that ends the run. Give it a
`readyWhen` line, and a crash before that line counts as crashing while it starts.

### Watching files

`watch: { paths: ["src"], ignore: ["dist/**"] }` restarts the app with a fresh
process when a file under `paths` (relative to the app's `cwd`, else the root) changes: the
supervisor sends SIGTERM, waits for the exit and spawns it again. Use it instead
of `bun --watch`, which on macOS keeps about 3,000 file descriptors per reload
until the machine's file table fills. `node_modules`, `.git` and `.buncargo`
are always ignored; changes within `debounceMs` (50) restart once. Watching
starts once the run is up. `dev --no-watch` turns it off for one run.

Each `watch.paths` is relative to its owner's directory, which differs by
owner: an app's `cwd`; a task's `cwd`, else its app's `cwd`, else the root;
`firebase({ functionsBuild })`'s `cwd`, else the root. A task with
`cwd: "apps/backend"` watches `paths: ["pages-tanstack"]`, not
`"apps/backend/pages-tanstack"`, which would resolve to
`apps/backend/apps/backend/pages-tanstack`. A path that names nothing is only
warned about once as the watcher starts, and its changes are never seen, so
`buncargo doctor` and every start's checks warn about it, naming the resolved
path and the directory it was resolved from.

A restarted app, by `watch`, `restartOn` or by hand, has to become ready again
within its `healthTimeout`, like it did at start. If it does not, `buncargo dev`
stops it and shows it failed, while `ci`, a library `start()` and
`options.onAppFailure: "stop-run"` end the run. Raise `healthTimeout` for an app
whose restart takes longer.

### Ready by output

`readyWhen: /Logs for your project/` makes an app ready when its output
matches, instead of when its `healthEndpoint` answers: for Expo, or a worker
that is only useful once it prints "connected". Each process is matched on its
own, so a restart waits for the line again, and `healthTimeout` bounds the wait.

An app that starts listening on a different port than its own while that port
is held by something else (Astro and Vite without `strictPort` move to the next
port) fails within a second or two, naming both ports and the holder, instead
of waiting out its health timeout.

### Preflight

`preflight: [{ name, apps?, run({ root, env, interactive }) }]` runs before the
TUI takes the screen, with the real terminal, so a step can prompt or open a
browser. `apps` limits a step to runs that select one of them, and must name
configured apps. A step that
throws stops the start with its message. Integrations contribute steps too:
`shopify()` renews an expired Shopify CLI session here instead of failing
inside the run.

Preflight runs before the containers start. Housekeeping that needs the
database, such as unlocking jobs a killed worker left locked, belongs in
`hooks.afterContainersReady`: it runs on every start, once the services are
healthy and migrations have run, before any app starts.

### Attached apps (stream mode)

Without the TUI, one app may set `interactive: true` (`--attach=<app>`
overrides it) and keep the real terminal; the others are prefixed lines with
stdin ignored. When the attached app exits, the run ends. Args after `--` are
appended only to the attached command. The TUI ignores `interactive`: every app
has a terminal of its own.

When `dev` itself has no terminal (an agent's shell, `--detach`), the
interactive app gets a pseudo-terminal of its own instead, so Expo starts its
dev server rather than refusing, and its output is logged like any app's.
`buncargo send <app> <keys>` types into it (`buncargo send expoApp r` reloads
it; `--enter` presses Enter after the text). `send` reaches every app in the
TUI the same way. It waits for the run to answer: exit `0` typed,
`2` no run started that app, `3` the app cannot take keys (no terminal of its
own, or not running; it says which), `1` when the run does not answer within
five seconds.

## Expo and the iOS simulator

Expo Go and a development build are shells: the JavaScript comes from whichever Metro a deep link names. So two worktrees of an Expo app are two Metro ports plus two simulator devices, one per checkout, each opened on its own port. One device cannot hold two installs of the same bundle ID, but two devices can run side by side.

```bash
bunx buncargo dev --apps=expoApp   # Expo attached, Metro on this worktree's port
bunx buncargo expo sim             # in another terminal, or the phone button in BuncargoBar
```

`buncargo expo sim` reads the run registry, so it needs no config and no Docker. It

1. finds or creates this checkout's device, named `<projectPrefix>/<worktree> · iPhone 16 Pro`, by cloning the simulator you last used in Simulator.app (or the app's `simulator` in `expo({ apps })`), so the development build installed there comes along;
2. boots it and brings Simulator.app to the front;
3. waits for Metro to listen on the app's port;
4. opens the development build when it is installed on that device, else Expo Go, on `127.0.0.1:<port>`.

If neither is installed on the device it says so: press `shift+i` in the Expo terminal and pick the device, or run `npx expo run:ios --device "<name>"` once. Expo CLI's plain `i` opens on the first booted device, which with two worktrees up is not always yours.

```typescript
import { expo } from "buncargo/expo";

integrations: [
	expo({
		// Default: every app whose devCommand runs `expo`.
		apps: {
			expoApp: {
				scheme: "myapp",            // default: `scheme` in app.json, else exp+<slug>
				simulator: "iPhone 17 Pro", // default: the device Simulator.app last showed
			},
		},
	}),
],
```

Without `integrations: [expo()]` an app is not treated as Expo, even when its `devCommand` runs `expo`.

The deep-link scheme and `ios.bundleIdentifier` are read from `app.json` when the run is published. A project configured only through `app.config.ts` sets the app's `scheme` in `expo({ apps })`. Named HTTPS hosts are not trusted inside the simulator, so point `EXPO_PUBLIC_*` URLs at the LAN IP or `loopbackUrls`.

## Ports and isolation

Non-worktree projects now get a stable nonzero offset from `projectPrefix`. Worktrees add the worktree name when `options.worktreeIsolation` is true (default).

Set `options.portMode: "slab"` (or `BUNCARGO_PORT_MODE=slab`) on multi-repo or high-worktree machines to pack every service, secondary port, app, and app `extraPorts` (including Firebase emulators) into a compact contiguous slab starting at port `10000` (stride `32`, or a multiple of `32` for larger stacks), fitting ~711 non-overlapping checkouts below Linux's ephemeral port floor (`32768`) without cross-repo sparse base-port collisions. An explicit `BUNCARGO_PORT_OFFSET` always shifts base ports directly.

```
BUNCARGO_PORT_OFFSET set?
  yes → use it, skip probing (provenance: env)
  no  → this checkout's (or environment's) claim in ~/.buncargo/offsets.json?
          yes → its offset, applied to the config's current ports, if they
                are free or ours and no other checkout claims the block
                (provenance: claim)
          no / not usable → hash projectPrefix [+ worktree] [+ suffix]
                          skip blocks another checkout or environment claims
                          (its offset, or any one of its ports)
                          probe every service and app port
                          on a foreign owner, or a port that will not bind,
                          shift the whole block by 100, up to the highest
                          offset that keeps every port below 32768 (never
                          below 9000), then from 100 until every block was tried
                          every block taken? reclaim the least recently used
                          block of checkouts with no run and no containers, and
                          try again (dev and start(); a read answers
                          provenance: unallocated instead)
          claim the offset and its ports in ~/.buncargo/offsets.json
```

Offsets are claimed machine-wide, by checkout, in `~/.buncargo/offsets.json`,
together with the ports of the block, so two projects whose ports differ never
end up sharing one through different offsets. A checkout keeps its offset
whether or not it is running, and the claim goes when its directory does. Without claims, two worktrees whose names hash to the
same offset only collided while both ran, so which got which ports depended on
which started first. `buncargo ports` lists the claims, and it and `doctor` report
two claims whose blocks overlap, naming both checkouts and the ports they share.

A claiming run that finds `offsets.json` unreadable, or written by a newer buncargo,
stops with an error naming the file and leaves it as it is: rewriting it would drop
every other checkout's claim. Update buncargo, or move the file aside to let every
checkout be assigned its ports again.

A suffixed environment (`withSuffix()`, `buncargo ci`, an E2E stack) claims its
own offset next to its checkout's dev claim, and gives it back when it is stopped.
In CI the dev claim goes the same way: `dev --down` or `stop()` frees the block, so
runners whose directories persist between jobs do not hold blocks they no longer use.
A developer's dev checkout keeps its claim while it is stopped.

A claim also records the checkout's Compose project name, and `dev`, `ci` and
`start()` refuse to run under a name another existing checkout uses: the two
would share containers and volumes. Self-hosted CI runners on one machine check their repository
out into directories with the same name. `buncargo ci` adds the runner's name to its
own project, so for `dev` and `start()` give each runner its own prefix:

```ts
const runner = process.env.RUNNER_NAME?.toLowerCase().replace(/[^a-z0-9]+/g, "-");

export default defineDevConfig({
	projectPrefix: runner ? `myapp-${runner}` : "myapp",
	// ...
});
```

A `dev.config.ts` below the top of a Git worktree (in a subdirectory, not at the
repository root) does not get the worktree's name in its project name, so every
worktree shares the main clone's. Derive its prefix from the worktree:
`getWorktreeProjectSuffix(<repository root>)` returns the worktree's name, or
`null` in the main clone. `example/playground/dev.config.ts` does this.

When every block is claimed, `dev` and `start()` reclaim the block of the
checkout started least recently that has no run and no containers (running or
in the idle hold) and was not started in the last hour, say whose, and
allocate again. That checkout keeps its containers, volumes and project name,
and gets a new block on its next start. When nothing can
be reclaimed, the error lists every checkout in the way with its state and when
it last started, and the commands that free one. A checkout that has never run
reads as `unallocated` in that state (`status`, `env`, `ports`): its ports are
another checkout's until `dev` or `ports pin` gives it a block, and `exec`
refuses to run on them.

`buncargo ports release --idle=7d` (a bare number is days; `12h` and `30m`
work too) frees the blocks of every checkout not started for longer than that,
with no run and no containers, the way a full range does. It lists them and
asks first, like `--root`, and touches no container or volume; each checkout
keeps its project name. A deleted checkout's claim is left to the sweep, which
uses it to find that checkout's volumes.

A claim otherwise stays until its checkout runs again or is deleted, so a checkout that
last ran an older config keeps that config's project name, and the refusal
names it. When it no longer uses that name, release its claims:
`buncargo ports release --root <path>`. It lists the claims and asks first
(`--yes` from a script or agent), refuses while that checkout is running or its
containers are still up (`buncargo stop --all --root <path>`), and touches no
container or volume. A claim a run used after the listing is kept, and the
command then exits `3`. The checkout claims again on its next run. Whoever runs
under the released name next uses the volumes left under it.

`buncargo ports pin <offset>` moves a checkout to a block and keeps it there:
it checks every port of the block (binding it, so hidden holders count) and
the claims, then writes the claim. Like `dev`, it refuses while another
checkout claims its Compose project name. Its containers move on the
next start, since their ports are part of what decides reuse. The claim is the
only record of a checkout's block; there is no file in the checkout to edit.
When a run cannot use its claimed block (an offset someone else claims, a port
taken), it says why before moving.

Every container the daemon runs counts, not only the checkouts in this user's
`~/.buncargo`: a CI runner's user and a developer's sharing one Docker each keep
their own claims, so a port another user's stack publishes moves the block too.
A checkout's own containers (its Compose project, on the runtime it uses) never move it.

A port nothing visible holds but that cannot be bound (a root process `lsof` hides from this user, often a macOS service such as Screen Sharing on `:5900`) counts as foreign; `doctor` reports it as held by an unidentified process.

Offsets use a step of 100 so `5432` becomes `5532` / `5632` instead of overlapping nearby defaults. A checkout's first offset is hashed into 100 to 9000; when that block is taken, the search goes as high as the config's highest port allows while staying below 32768, where Linux starts handing ports to outgoing connections.

`worktreeIsolation: false` shares the compose project name **and** the offset across worktrees.

`checkoutProjectNames()` returns the Compose project names a checkout's stacks run under, for tools that find or clean up its containers and volumes without loading the config. `ci` is the one stack older `buncargo ci` runs shared; each run now has its own (see [CI](#ci)):

```ts
import { checkoutProjectNames } from "buncargo/api";

checkoutProjectNames({ projectPrefix: "gey", root: "/code/t3code-fc4fa622" });
// { dev: "gey-t3code-fc4fa622", ci: "gey-t3code-fc4fa622-ci" }

// A deleted worktree: name it, since its `.git` file is gone.
checkoutProjectNames({ projectPrefix: "gey", root: "/code/renamed", worktree: "feature" });
// { dev: "gey-renamed-feature", ci: "gey-renamed-ci-feature" }
```

`root` defaults to the monorepo root above the working directory, and `worktree` to the name in the root's `.git` file (`null` is the main checkout). Pass the config's `worktreeIsolation` when it is `false`.

Ports still exist: processes listen on the allocated numbers, Docker publishes them, and tools like TablePlus keep using `localhost:<port>`. Named hosts are an overlay so humans and `*_URL` env vars stop typing those ports.

## Named local URLs

Opt-in HTTPS names on loopback. Buncargo still allocates ports and starts processes; a shared daemon on `:443` gives those ports hostnames.

| Checkout | App `web` | App `api` | Service `mailpit` |
| --- | --- | --- | --- |
| Main | `https://web.myapp.localhost` | `https://api.myapp.localhost` | `https://mailpit.myapp.localhost` |
| Worktree `fix-ui` | `https://fix-ui.web.myapp.localhost` | `https://fix-ui.api.myapp.localhost` | `https://fix-ui.mailpit.myapp.localhost` |

`options.primaryApp: "web"` collapses that app to `https://myapp.localhost` (or `https://fix-ui.myapp.localhost` in a worktree). The worktree label is the **directory name**, not the git branch.

Enable with `options.hosts: true` (or `{ tld?, services? }`). Postgres, Redis, and other TCP services stay as connection strings on `localhost:<port>`. Default named HTTP services are Mailpit and Typesense. A service gets a name only when it serves pages: an HTTP preset (Mailpit, Typesense, MinIO), a custom container with `exposeProtocol: "http"` (even when `urlTemplate` is set), or any service with `browsable: true` (set `browsable: false` to opt out). Listing a non-browsable or portless service in `options.hosts.services` emits a warning at startup and in `buncargo doctor`.

For a flow that needs HTTPS callbacks, enable `options.hosts` and set `profiles.login.requireLocalHttps: true`. Run `buncargo dev --profile=login`. This profile uses the local proxy even on a Tailscale machine, ignores remote URL and local IP overrides for computed addresses, and fails before app startup if the CA is missing or untrusted, any planned route fails, or hosts are disabled (`--no-hosts`, `BUNCARGO_HOSTS=0`, CI). Library `start()` and one-shot preparation cannot activate the daemon and reject this profile. Choose loopback bindings separately for the apps and services you run. A config factory receives the requested `profile` alongside `root` and `configDir`, before default selection. Use this to choose settings such as Firebase reachability.

With hosts enabled, `url`, `open`, `env`, `exec` and `getEnvVar` read live named routes even if the caller switched between loopback and Tailscale. On Linux, `buncargo doctor --profile=login` and loopback `hosts status` also check existing Chromium NSS databases with `certutil`. The system CA and the browser's trust store can differ. If warned, import only the local public CA in your browser and restart it.

The first `buncargo dev` in a repo with `hosts` on prompts for one-time machine setup (trust a local CA, bind `:443`). Enter accepts, `s` skips once, `n` persists a decline, which `doctor --fix` leaves alone and `buncargo hosts install` undoes. `buncargo hosts install` is the non-interactive path, and trusts the CA again even when its files are already there. Setup is per machine: later repos and worktrees reuse it.

Both steps need your password: the CA goes into the system trust store, and only root may bind `:443` or write the launchd/systemd unit. Setup is all-or-nothing. If the service fails to load, buncargo puts back the service that was there before (or removes the one it added) rather than leave a half-installed machine that skips setup on the next run. Setup is skipped without a TTY, since the password prompt would hang.

Certificates cover wildcards as well as the exact hostnames: a project serving `api.myapp.localhost` also gets `*.api.myapp.localhost` and `*.myapp.localhost`, so the *next* worktree of that project needs no new certificate. That matters because minting one makes the daemon rebind, which drops every proxied websocket on the machine, including HMR sockets belonging to projects that had nothing to do with the new worktree. The names each checkout wants are remembered in `~/.buncargo/cert-names.json` so a project stopping does not drop its coverage; an entry is retired once its checkout is gone from disk.

A run asks the daemon to reload before it checks that its hostnames are served, rather than waiting for its next poll, and the daemon hands over between listeners without closing the port, so starting a run in a fresh worktree does not race it.

`buncargo hosts install` records what it installed in `~/.buncargo/hosts-service.json`: the buncargo version, and the protocol its daemon speaks. One daemon serves every project on the machine, whichever buncargo each one pins. A project needs a daemon of at least its own protocol, and a newer one serves it too, so projects on different releases share it without asking to reinstall. `buncargo hosts install` never replaces a newer daemon with an older one; `--force` does. The daemon also runs whichever Bun started the install, so a Bun that moved or was removed leaves the service pointing at a path that no longer exists. When the daemon is too old or broken, `buncargo dev` prompts to update it (Enter updates, `s` skips this run) rather than waiting for you to notice; without a TTY it warns and continues on `localhost:port`. `buncargo hosts status` and `buncargo doctor` report the same thing, and `buncargo hosts install` or `doctor --fix` repairs it outright.

The daemon logs to `/var/log/buncargo-hosts.log` (on Linux, also `journalctl -u buncargo-hosts.service`). A failure that persists is logged at most once a minute, with a count of what was suppressed, so a stale daemon retrying a certificate it cannot serve cannot fill the disk.

`buncargo hosts daemon` runs that same proxy in the foreground instead of under launchd/systemd, which is how you watch its output while debugging. It re-reads `~/.buncargo/routes.json` every second, so apps starting and stopping need no restart, and it exits on its own once no routes have been registered for a while. `--service` keeps it alive through idle periods, as the installed service does; the installed unit runs its own copy of the daemon rather than this command. It binds `:443` and `:80`, which needs root, so run it under `sudo` with the service stopped.

Failure degrades to `http://localhost:<port>` and never blocks the dev run. `buncargo env`, `status`, `open` and `getEnvVar` report a named URL only while a run of the checkout serves it, and `http://localhost:<port>` otherwise, so a `vite.config.ts` gets the URL the run is actually on. Named hosts stay off on Windows, in CI (`CI=1` / `CI=true`, `GITHUB_ACTIONS`, `GITLAB_CI`, `CIRCLECI`, `JENKINS_URL`), when `BUNCARGO_HOSTS=0`, or with `--no-hosts`.

Set `BUNCARGO_HOSTS=0` in cloud workspace secrets/environment to skip automatic local HTTPS setup, including the mkcert prompt. Local URLs use `http://localhost:<port>`; Remote sharing still works.

### Named URLs over Tailscale

On a remote dev machine, `*.localhost` names are no use: they resolve to whoever is looking. Set `BUNCARGO_HOSTS=tailscale` on that machine and, in a config with `hosts` on, each app gets a real HTTPS URL on the machine's Tailscale name, reachable from every device on the tailnet:

| Checkout | App `web` (port 5199) | App `api` (port 3010) |
| --- | --- | --- |
| Main | `https://worker.tailnet.ts.net:25199` | `https://worker.tailnet.ts.net:23010` |
| Worktree at offset 100 | `https://worker.tailnet.ts.net:25299` | `https://worker.tailnet.ts.net:23110` |

Each app is served on its own port plus 20000 (wrapping bijectively into `1024..21023` when `port > 45535` so high port offsets never overflow `65535`), through [Tailscale Serve](https://tailscale.com/kb/1312/serve) with the certificate Tailscale issues for the machine: no CA to install, no root. The HTTPS port is claimed with the checkout's port block, so two worktrees never get the same one. `<APP>_URL`, `urls.<app>`, the banner, `open` and the menu bar use the HTTPS URL; `loopbackUrls`, `<APP>_LOOPBACK_URL` and `<app>Local` stay as they are, and services are not served.

It needs Tailscale up and logged in, HTTPS Certificates and MagicDNS turned on for the tailnet (admin console, DNS), and on Linux permission for your user to change Serve: `sudo tailscale set --operator=$USER`, once. An app is only given its HTTPS URL once Tailscale answers on it; anything missing degrades to a warning and the plain URL, and never stops the run. `buncargo doctor` checks each requirement.

Buncargo records every Serve entry it adds in `~/.buncargo/tailscale-serve.json` and removes them when the run ends; the watchdog, `ls`, `doctor` and `buncargo hosts prune` remove those of a run that ended without cleaning up. It never touches a Serve entry it did not add. `buncargo hosts status` lists them.

### Loopback URLs

Some clients cannot follow a named HTTPS URL: Playwright does not trust the local CA, the Stripe CLI fails the HTTP→HTTPS redirect, and GUI database clients want a plain connection string. Enabling `hosts` rewrites `urls.<name>` in place, so those consumers get `loopbackUrls` instead: the same set of services and apps, addressed as `http://localhost:<port>`, or at the address an app listens on when it sets `host` (`http://127.0.0.1:<port>` for `host: "127.0.0.1"`), since `localhost` can resolve to `::1` first.

It is available everywhere the URLs are: `env.loopbackUrls`, the `env()` and `envVars()` context, `HookContext`, the `<NAME>_LOOPBACK_URL` env var, and `buncargo env --get loopbackUrls.api` for shell scripts. There is no `<app>Local` member. That key is the LAN IP, a different address for a different purpose (mobile devices on the network).

```typescript
// playwright.config.ts
const env = JSON.parse(execSync("bunx buncargo env").toString());
export default defineConfig({ use: { baseURL: env.loopbackUrls.web } });
```

## Remote services

Copy a connection token from BuncargoBar's key menu, or run `bunx buncargo connect token` on your computer. Store it in your cloud environment's secrets, then run `bunx buncargo dev` normally:

```sh
BUNCARGO_CONNECT_TOKENS='bc_share_<token-one>,bc_share_<token-two>'
BUNCARGO_CONNECT_NAME='Cursor cloud'
```

Every selected app and service with a host port is shared automatically. Workers, jobs, portless and stopped targets are skipped. There is no sharing flag or `expose` filter, and the separate `dev --expose` Cloudflare quick tunnel is independent of sharing. Without recipient tokens, development stays local. The CLI downloads a pinned, verified frpc (v0.71.0) on Linux and macOS, x64 and arm64; no administrator access or interactive sign-in is needed. Outbound TCP 443 and 7000 must be reachable.

`BUNCARGO_CONNECT_NAME` groups runs in the menu; it grants no access. Runs keep their project, branch, worktree and identity. Several tokens share the same publication with several computers; tokens are trimmed, comma-separated, deduplicated and limited to 16. A token authorizes publication to a receiver; the receiver's own owner credential stays on its computer. Every `dev` supplies its own recipients, even when several worktrees share one coordinator.

Browser apps and APIs open `https://<random-target>.connect.hanskristoffer.dk/` directly. Tokens authorize directory discovery and private TCP connections, not browser access: these URLs are public, guarded only by the app's own authentication, and removing a discovery grant cannot make a URL someone already knows private while other recipients keep using the app.

TCP services (Postgres, Redis, …) have no public port. Connect, Copy and TablePlus start a private frpc visitor bound to `127.0.0.1` and hand over the port that actually bound, with the dev credentials; Disconnect closes this computer's visitor. Each recipient has its own database proxy and secret. Revoking a recipient closes its publisher gate and active streams within the 45-second lease; it does not stop the remote app or other recipients' connections. Rows reuse the same components as local runs and show name, project, branch and worktree.

```sh
bunx buncargo connect status --json
bunx buncargo connect tcp <target-id> --json
bunx buncargo connect disconnect <target-id>
bunx buncargo connect revoke <publication-id>
bunx buncargo connect token --rotate
```

Rotating stops new publications with the old token; revoke existing grants separately. When the relay no longer knows this computer (its directory was reset), `connect status` says so, and `connect token --rotate` registers it again with a new token to hand out. The private receiver credential and sharing state live under `~/.buncargo`; never bake them into a sandbox image.

Use same-origin frontend API paths through your dev server's proxy: a browser cannot reach a sandbox's `localhost` URL embedded in JavaScript. `buncargoVite()` keeps HMR origin-relative, and frp picks a target by its public hostname and sends `localhost` upstream as the Host, so no wildcard `allowedHosts` is needed. HTTP, SSE and WebSockets stream through frp; buncargo does not rewrite application authentication or frontend bundles. HTTP publications use lossless frp compression to the relay, and the relay negotiates gzip or zstd for JavaScript, CSS, HTML and JSON (source maps included): only the bytes in transit change, never source text, line numbers or breakpoints. SSE is never compressed, already encoded responses pass through, private TCP stays uncompressed, and nothing is minified, bundled or cached.

Sharing errors never stop local development; `connect status` reports registration, directory, relay or target failures. A directory outage expires gates and visitors, and a retry does not replay interrupted database operations. Internet distance, relay load and app compilation still affect speed.

**Cookies ignore ports:** apps sharing the machine hostname must namespace their development cookies. Buncargo supplies `BUNCARGO_WORKSPACE_ID` and, for Expo apps, `EXPO_PUBLIC_BUNCARGO_WORKSPACE_ID`. Use the cookie helper in your auth configuration; install Buncargo as a runtime dependency in apps that import it. The backend helper preserves production and E2E cookie names, while the client helper uses Expo's `__DEV__` flag. Missing workspace IDs retain the original names. This prevents accidental session collisions between trusted dev apps, not cross-app security isolation.

Backend:

```ts
import { devCookiePrefix } from "buncargo/runtime";

const advanced = {
	cookiePrefix: devCookiePrefix("platform"),
};
```

Expo:

```ts
import { devCookiePrefix } from "buncargo/client";

const workspaceId = process.env.EXPO_PUBLIC_BUNCARGO_WORKSPACE_ID;
const options = {
	cookiePrefix: devCookiePrefix("platform", workspaceId),
};
```

Expo requires the literal public environment-variable read in application code: Metro does not inline those reads inside dependencies. Other browser clients pass their development flag explicitly as the third argument; the client helper otherwise leaves the prefix unchanged when `__DEV__` is unavailable. The client entry has no Node or Bun imports.

## Run registry and the menu bar app

Every `buncargo dev` publishes itself to `~/.buncargo/runs.json`: project,
worktree, branch, pid, and each app and service with its URL, public tunnel and
state. It is written when the run starts, patched as servers become ready, and
marked `released` when the run ends; the entry stays until its containers are
gone (see [Watchdog](#watchdog)). Readers filter dead owners without rewriting files; writers prune obsolete entries. Each new invocation has a session identity, so different app subsets in one checkout remain visible.

```bash
bunx buncargo runs          # grouped by project, main checkout first
bunx buncargo runs --json   # the same data, for scripts and agents
```

Unlike `ls`, this needs no container runtime, so it answers instantly and works
with Docker stopped.

### Stopping one thing

```bash
bunx buncargo stop api        # SIGTERM that dev server's process group
bunx buncargo stop postgres   # docker/container stop for that service
bunx buncargo stop --all      # checkout sessions and their idle containers; retains containers another live session needs
bunx buncargo stop            # the same as --all
bunx buncargo stop api --run=<session-id>  # select an exact run
```

Stopping one app does not end the run: a signalled exit is not a failure to the
child supervisor, so the other apps and the containers keep going. Two targets
are refused without `--force` (and prompt when there is a terminal): the
attached app, because closing it tears the run down by design, and an app this
run reused from another terminal, because that process is not ours. An app that
has not spawned yet is refused even with `--force`, and one that failed without
a process counts as stopped: whatever holds its port is left alone. A process
whose identity cannot be read (`ps` failed or timed out) is refused too, rather
than reported stopped while it may still run. Exit codes are `0` stopped (or
nothing running for this checkout), `1` it could not be stopped (a teardown
failed, the runtime did not answer, a port could not be freed) or a usage error
such as an unknown flag, `2` no such app or service, `3` refused: left running
on purpose. A run that ends on its
own just as `stop` reaches it counts as stopped, and its idle containers are
taken down. Stopping a run also removes its checkout's service routes from the
named hosts. A stopped Docker daemon or Apple system
service has nothing to stop, but one that refuses this user or does not answer
may still run the containers, so `stop` and `dev --down` exit `1` rather than
reporting nothing to stop.

`buncargo start [<app>...] | --profile=<name>` adds apps or a compatible
profile to the checkout's active `buncargo dev` run — lazily starting
any missing services and migrations they require, without restarting running
apps or spawning a second supervisor — or boots a fresh detached run when none
is active. Pass `--wait` to wait until every started app is ready, `--warmed`
to also wait until configured `warm` routes compile (`< 500`), `--timeout=<seconds>`
(`0` waits forever), and `--json` for `StartJson`. If a requested `--profile`
differs in runtime config (`env`, `secrets`, `links`, `egressGuard`,
`integrations`, `tasks`) from the active run, `start` and `dev --detach` exit 2
(`PROFILE_CONFLICT`) instead of creating a split-brain second supervisor.
Functions count as equal only when both profiles use the same one, so share an
integration or `env` function between profiles that should be compatible.

`buncargo restart <app>` asks the `buncargo dev` run that started the app to
replace it, and returns once that run answers, so
`buncargo restart api && buncargo wait --app=api` waits for the new process.
An app the run left out (not in its `--apps` or profile) is started in it
instead ([Starting an app the run left out](#starting-an-app-the-run-left-out));
with more than one run of the checkout, `--run=<session>` says which.
A run still starting (its seed, a later wave) takes the request and acts on it
once that is done; the command keeps waiting for as long as the run lives and
says it waited. `--wait` returns once the replaced (or started) process is
ready, or failed, instead of when it began; add `--warmed` to also wait until
every path in the app's `warm` list has compiled; `--timeout=<seconds>` bounds the
whole wait from the request on, a queued one included (default 120, `0` waits
for ever), as it does for `buncargo wait`. A request the command stops waiting
for stays the run's: a queued app still starts once the startup is done. A
reactive task has no readiness, so `--wait` returns once it is triggered.
Restarting an `ephemeralData` app in `seed.afterApps` reruns the seed (see
[`seed.afterApps`](#selection-aware-preparation)), and so does restarting an
app the seed needs while a seed runs, which stops it, the run's own seed right
after `dev --detach` included: the run goes on. `restart` names the seed
command, and `--wait` waits for that seed too.
On the way, `--wait` prints each step as it sees it, timed from the request:
the new process and its pid, each step its output showed (the app's
[`milestones`](#milestones); `firebase()` reports the emulators starting and
`functions loaded: <count>`), and the seed rerun starting. The verdicts that
follow carry their times too (`firebase is ready (+48.2s).`). It reads them
from the run registry as soon as the run writes it;
a milestone keeps the time the run saw its line. Restarting `firebase` does
not rerun `functionsBuild`: that runs once as the run starts, and the watch
keeps the bundle current while the run lives, so what a restart waits for is
the emulators booting, the Functions emulator loading the bundle and the seed.
`--json` prints one `RestartJson` document instead of lines: `exitCode` (the
first failure's, in the order asked), and per app asked its `outcome` (`restarted`,
`started`, `failed`, `not-found` or `refused`), `message`, `hints`, for
`started` the `apps` it starts, `queued: true` when it waited for the run's
startup, `reseed` (the seed command) when the seed reruns, and with `--wait`
a `wait` object: `app` (`ready`, `failed`, `stopped`, `run-ended` or
`timed-out`), when the seed reruns `seed` (`succeeded`, `failed`,
`run-ended` or `timed-out`), when `--warmed` was passed `warmed` (`warmed`,
`failed`, `no-warm`, `down`, `run-ended` or `timed-out`), and `steps`, what it saw in order: each a `step`
(`spawned`, `milestone`, `ready`, `seed-started`, `seed-ended` or `warmed`), its `text`
and `elapsedMs` from the request, and `failed: true` on a milestone that went wrong. With `--json` the step lines go to stderr as
they happen, so stdout stays the one document.
Exit codes are `0` the app's process was replaced or the left-out app's start
began (with `--wait`: it is ready, and a seed rerun after it succeeded), `1`
the replacement failed (the error says why), the run did not answer in time or
ended before its startup finished, or several runs could start the app, `2` no
run of the checkout started the app or has it in its config, and `3` refused,
with nothing restarted: a script's `start()` takes no restart requests
(restart the app from that script instead), the app runs in another terminal
and was reused, or a left-out app cannot start: another run holds its lease or
serves it, its port is taken, a service it needs did not come up, or its
preflight failed or needs a terminal. With
`--wait` only: `4` the app failed or stopped instead of becoming ready, or the
run ended first, `5` it (or its seed rerun) was not done within `--timeout`,
and `6` it is ready but the seed rerun after it failed.

An app gets its `stopGraceMs` (5 seconds unless set) to exit after SIGTERM
before it is killed. Stopping a whole run waits 10 seconds plus the longest
grace among its apps, because the run stops its apps itself. When a run
stops or restarts an app, it then waits up to 2 seconds more for its port and
`extraPorts` to be free (`buncargo stop <app>` too, from the ports `runs.json`
records, and it warns when one is still held), so a `dev` or respawn straight
after does not find them held by a process that is still exiting. An app with
`stopAgain` gets SIGTERM again once it prints its shutdown line, which cuts a
long clean shutdown short (the Firebase emulators' wait for queued function
calls); `stopGraceMs` stays the limit. When a `stopDescendants` app's process
exits without anyone stopping it, the run stops what it left (the rest of its
group and a process of this checkout on its ports), and `buncargo status`
shows how it ended: `failed (exit 1)` or `failed (signal SIGKILL)` for a
crash or a kill, `exited (exit 0)` or `exited (signal SIGTERM)` for a clean exit
or a stop signal no one in the run sent, rather than `stopped` (`exit` on its row
in `status --json`). A start that finds an app's
port held by a process outside the checkout reads the port again for up to a
second before refusing it, so a holder that has exited by then does not stop
the start.

Every stop and removal buncargo makes (`stop`, `dev --down`, `--all`, the
watchdog, the menu bar's buttons) is recorded with the command, its pid, what
ran it and why. `buncargo status` lists this checkout's latest ones, and
`doctor` the last three.

A running `dev` (and a library `start()`) watches its own service containers.
When one stops, is removed, keeps restarting, is paused or fails its healthcheck, the run prints
`postgres stopped (exit 0)` with whoever stopped it, writes it to the run's
`buncargo.log`, and `status` shows the run as degraded. It does not restart the
service: the cause is unknown when it fires, and a restart would hide it.

Services are stopped, never killed, so a `restart:` policy cannot undo it.
Nothing in buncargo brings a stopped container back, so it stays down until the
next `dev`; once the run itself ends, the watchdog removes it. Stopping a whole
run removes its containers. `stop --all` also removes the containers a finished
run of this checkout left waiting out its idle hold (after Ctrl-C, say) and
forgets that run; no confirmation, since nothing of it is still running.

### BuncargoBar

A macOS menu bar app over the same registry, for when the run you want is in a
terminal window you closed three worktrees ago.

Projects are headers and each checkout is a row, `Main` or the worktree name
with its branch beneath, so several worktrees of one project stack up under it.
Only running checkouts appear. **Open** launches the primary app and the phone
button opens an Expo app in that checkout's simulator; the chevron opens a panel
with every app and service, each with open, copy, a TablePlus button for
databases, a simulator button for Expo apps, and a stop button. **Stop run**
stops everything.

It is a reader: it never signals a process, talks to Docker or drives `simctl`.
Every action on a run uses the CLI that started it (`stop … --force`,
`expo sim`, `run <task>`), so a worktree on a different buncargo version acts
with its own build; shared targets go through the locally installed CLI
(`connect … --json`). See
[`menubar/README.md`](https://github.com/HansKristoffer/buncargo/blob/main/menubar/README.md).

```bash
bunx buncargo bar install
```

`buncargo dev` offers it once, the first time it runs on a Mac without it:
Enter installs, `s` skips this run, `n` never asks again. The offer is silent on
Linux and Windows, in CI, without a TTY, under `BUNCARGO_BAR=0`, and whenever
the named-hosts setup already asked something this run, so there is at most one setup question per
run.

## Dotenv sync

buncargo injects the right environment into processes it spawns, but `bun test`, an ad-hoc `bun run` and Playwright read `.env` off disk. Because the port offset is a hash of the project name and shifts again per worktree, a hand-written `localhost:5432` is stale by construction.

```typescript
options: {
  envFile: true,                              // .env
  // envFile: ".env.local"
  // envFile: { path: ".env", createFrom: ".env.example" }
  // Multi-app monorepo / rootless repo:
  // envFile: [
  //   { path: "core/.env", createFrom: "core/.env.example" },
  //   { path: "emails/.env", createFrom: "emails/.env.example" },
  // ],
}
```

It runs once containers are ready and before migrations, since Prisma reads `.env` itself. The rules are deliberately conservative, so the file stays the repo's contract rather than buncargo's dump:

- Only keys **already in the file** are touched; an absent key is never added, and a missing file is only created when you set `createFrom`.
- A value is only replaced when it is empty, a bare port number, or already on `localhost` / `127.0.0.1`. A deliberate override (a cloned remote database, a shared staging service) survives untouched.
- Comments, ordering, quoting, `export` prefixes and spacing are preserved byte for byte.
- Values come from the **loopback** URLs, never the named `https://` hosts.
- Keys buncargo cannot derive (a second connection string for the same database, a URL with a path suffix) come from `values`, which is handed the ports and the loopback URLs and nothing else:

```typescript
envFile: {
  path: ".env",
  createFrom: ".env.example",
  values: (ports, loopbackUrls) => ({
    DATABASE_URL_PGBOUNCER: loopbackUrls.postgres,
    API_URL: `${loopbackUrls.api}/api`,
  }),
}
```
- The write lands through a temp file and a rename, so a test runner loading `.env` concurrently never sees it truncated.

A server that exits zero after detaching its listener is adopted by pid and process identity. Buncargo warns with the app, port and command, and stops the detached server with the run. Its framework may write logs to its own files after detaching.

The `dev` banner lists the selected apps (including reused apps) and their required services. `url` and `env` continue to list the full configuration.

## Checkout files

Secrets that live in gitignored dotenvs (`.env.local`, `apps/expo-app/.env`) are missing from every
new worktree and every fresh clone. List them in `checkoutFiles` and buncargo puts them there:

```ts
options: {
  envFiles: [".env.local"],                          // what buncargo reads
  checkoutFiles: [
    { path: ".env.local", template: ".env.example" }, // template when nobody has it yet
    "apps/expo-app/.env",                            // a file buncargo itself does not read
    { path: ".env.machine", machine: true },         // never leaves this machine
  ],
},
```

Buncargo keeps one copy of each per machine, the file store (`~/.buncargo/files/`), and before
any command reads `envFiles` it brings the checkout's copy up to date:

- A checkout without the file gets the store's copy. When the store has none either, buncargo
  copies `template` for you to fill in. It is stored once you have filled it in; until then, a
  copy that arrives in the store replaces it.
- A checkout that has a file the store lacks puts it in the store, so other checkouts get it.
  Existing setups need no migration.
- When the store's copy changes, every checkout whose copy is untouched gets the new one, with
  one line naming the file.
- A copy you changed is never overwritten. `buncargo dev` reports it; `buncargo files save`
  shares your change with the other checkouts, and `buncargo files pull --force` takes the
  store's copy instead (yours is kept in `.buncargo/files-backup/`).
- When you changed a dotenv and the store changed too (`conflict`), start with
  `buncargo files merge <path>`: it keeps both sides' changes, key by key, and saves the result to
  the store; `files save` and `files pull --force` keep one side instead. For a file that is not
  dotenv, buncargo suggests only those two. A key changed on both sides is
  named (never its value) for you to choose: it asks in a terminal, or takes
  `--checkout=KEY,...` (keep yours) and `--store=KEY,...` (take the store's). Comments, order and
  quoting stay as in your copy.

Files must be gitignored, under 1 MiB and inside the checkout; buncargo refuses symlinks and
tracked files, and `buncargo setup` adds a missing ignore rule. Nothing prints values: `files diff`
lists the keys that differ. In CI, files are only copied when a store exists.

`buncargo files status [--json]` shows each file's state (`in-sync`, `store-newer`, `local-edits`,
`conflict`, `missing`). `pull` exits 1 when a file is left different from the store. To set up
another machine, `buncargo files export` writes the store as a bundle to stdout (without
`machine` files unless `--include-machine`) and `buncargo files import [file]` reads one from a
file or stdin, then pulls:

```bash
bunx buncargo files export | ssh box 'cd app && bunx buncargo files import'
```

## Environment variables

### Dotenv input

Use `options.envFiles` to load root-relative dotenv defaults for dev, Prisma, exec
and programmatic environments:

```ts
options: {
  envFiles: [".env.defaults", { path: ".env.local", optional: true }],
},
env: (_ports, urls, ctx) => ({
  JOBS_DATABASE_URL: urls.postgres,
  TOKEN: ctx.env?.TOKEN,
}),
```

Paths resolve from the discovered repository root, even when invoked in a nested
workspace. String entries are required files. `optional: true` permits a missing
file but does not hide read/permission errors. Later files override earlier ones.
Dotenv quoting and multiline values are supported; shell expressions and
`${OTHER_VARIABLE}` references are not expanded.

Environment precedence, lowest to highest:

1. Explicit dotenv files, in order.
2. This checkout's `buncargo env set` overrides.
3. The inherited process environment, for the keys 1 and 2 declare.
4. Generated local values and service static values, then shared `config.env`.
5. App static values, generated server `PORT`/`HOST`, then app `envVars`.
6. `buncargo env set` overrides again, unless the shell set that variable.
7. Explicit programmatic exec `options.env`, if supplied.

`buncargo env set KEY=VALUE` keeps an override in `.buncargo/env.json`, for a
value a shared file gets wrong in one checkout. It applies to every run, `exec`,
task and `env --export` of the checkout, wins over buncargo's own values and an
app's `envVars`, and is shown by `status`. One that hides an Infisical secret
says so when the secret is loaded. `buncargo env unset KEY` drops it.

`dev`, `status` and `doctor` warn about a loopback URL (`http://localhost:8079`)
in a dotenv checkout file or the injected environment whose port is not one of
this checkout's and has nothing listening, and name the port it probably
meant. `buncargo files save` warns when a saved file shares such a URL.

A stale dotenv `DATABASE_URL` cannot override the allocated local URL. Deliberate
configuration and app overrides remain authoritative. Use the shared callback for
project-specific aliases and `ctx.env` for resolved inputs.

The computed environment (`buncargo env`, `env --export`, `buildEnvVars()`, the
build fingerprint) carries only the keys the files and overrides declare. The
rest of the shell, such as an exported token or `PWD`, is not printed; `ctx.env`
in a callback still sees all of it, and child processes still inherit it.

Inputs load **after config evaluation**. Top-level config imports cannot depend on
files declared by that config. Each environment holds an input snapshot; create or
load a new environment to reread the files. Loading does not mutate `process.env`,
leak inputs between projects or rewrite credentials. `options.envFile` is the
independent, opt-in [output synchronization](#dotenv-sync) setting. Without
`envFiles`, child processes still inherit their parent environment.

Use `loopbackUrls` for host-side scripts, LAN/device URLs for device access, and
`ctx.publicUrls` for explicitly enabled tunnels. Docker containers use Compose
service DNS names and container ports to communicate. Host gateway names such as
`host.docker.internal` are not guaranteed across runtimes. Keep internal database
credentials out of browser and Expo public environment mappings.

### Injected

| Variable | Where | Meaning |
| --- | --- | --- |
| `COMPOSE_PROJECT_NAME` | Compose / shared env | Isolated project name |
| `NODE_ENV` | Shared env | `development` unless production build |
| `<NAME>_PORT` | Shared env | Assigned port for each port-bearing service/app. `<NAME>` is the key upper-cased with `-` as `_`: `my-db` is `MY_DB_PORT` |
| `<NAME>_URL` | Shared env | Local URL. Named HTTPS when hosts are active (`https://api.myapp.localhost`, or `https://<machine>.ts.net:<port>` with `BUNCARGO_HOSTS=tailscale`) |
| `<NAME>_LOOPBACK_URL` | Shared env | `http://localhost:<port>` (an app with `host`: that address), never rewritten by named hosts |
| `<NAME>_PUBLIC_URL` | Shared env | Tunnel URL while a tunnel is active |
| `NODE_EXTRA_CA_CERTS` | Shared env | Path to the mkcert CA when named hosts are active |
| `__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS` | Shared env | `.localhost` (or `.<tld>`), or the Tailscale name, so Vite accepts the named Host |
| `DATABASE_URL` | Shared env | From `service.postgres()` |
| `REDIS_URL` | Shared env | From `service.redis()` |
| `CLICKHOUSE_URL` | Shared env | From `service.clickhouse()` |
| `CLICKHOUSE_NATIVE_PORT` | Shared env | ClickHouse `secondaryPort` |
| `PORT` | Server app process | That server app's assigned port; not generated for workers |
| `HOST` | Server app process | The app's `host`, else `0.0.0.0`; not generated for workers |
| `ASTRO_DEV_BACKGROUND` / `ASTRO_PREVIEW_BACKGROUND` | Per-app process | Default `1` keeps Astro in the foreground under buncargo supervision; override in `staticEnv` or `envVars` |
| `BUNCARGO_APP_NAME` | Per-app process | The app's key in `apps`, so a framework plugin knows which app it is |
| `BUNCARGO_APP_HOSTNAME` | Per-app process | That app's named host (only when loopback named hosts are active) |

Service `env` maps (`url` / `port` / `secondaryPort`) add more shared names. App `staticEnv` and `envVars` are injected only into that app.

### Infisical secrets

An app whose own secret loader shells out to the Infisical CLI at startup runs that CLI once per app, and concurrent Infisical CLI processes hang. Declare the scope instead, and buncargo fetches it once per distinct scope, serialized machine-wide so parallel worktrees queue rather than race. Startup prefetches the selected app scopes and applicable seed/migration scopes before containers, so HTTP fetches overlap preparation. `--up-only` skips this work. The `secrets` timing phase reports time consumers wait, summed across consumers; it can overlap migration, seed and readiness phases. Failed fetches are reported once per scope by consumers. The CLI session token is shared across scopes on the same site for the life of the process; organization exchanges remain scoped. Failed token reads are evicted so a later call after login retries. It hands the values to the child processes, where the app's own loader finds them already in `process.env`.

```ts
defineDevConfig({
  secrets: { projectId: "e5e73966-…", organizationId: "org_…", environment: "dev" },
  apps: {
    api: {
      port: 3000,
      devCommand: "bun run api",
      secrets: [
        { path: "/backend", required: ["STRIPE_KEY"] },
        { environment: "prod", path: "/functions", only: ["UNLEASH_URL", "UNLEASH_TOKEN"] },
      ],
    },
    web: { port: 5173, devCommand: "bun run web", secrets: { projectId: "0be0db90-…" } },
  },
  migrations: [{ name: "search", command: "bun scripts/reindex.ts", secrets: { path: "/search" } }],
});
```

It fetches the way `hanzio/secrets` does, with the same defaults. The CLI is asked only for its session token for `siteUrl`. When `organizationId` names another organization, that token is exchanged for one scoped to it, so projects in different organizations run side by side without `infisical switch`, and the CLI's own session is never switched. Without `organizationId`, a login that spans several organizations needs none: when the session's own organization is refused the project (HTTP 403), buncargo lists the login's organizations (`GET /api/v1/organization`), tries the project in each of the others, and remembers the one that answers for the project's other scopes in that process. An organization that will not take the session (MFA, SSO or a policy) is skipped rather than ending the search. When none can read it, the error keeps Infisical's own refusal, adds the organizations it tried, and names the fix: access to the project's environment and path, or the `infisical login` for an organization that would not take the session. The secrets themselves come over HTTP. With `INFISICAL_CLIENT_ID`/`INFISICAL_CLIENT_SECRET` (CI), or without them a machine identity in `~/.infisical/universal-auth.json` for the same `siteUrl` (agentgate keeps one there on every machine; `INFISICAL_UNIVERSAL_AUTH_FILE` overrides the path), a universal-auth identity is used instead of the CLI for apps as well as commands. Every consumer of the same scope shares the cached fetch, so machine-auth app startup receives injection too.

**Layered scopes & `.infisical.json`.** `secrets` on the config, an app, a migration, `seed`, `exec`, or a profile accepts either a single scope object or an ordered array of scope objects (`SecretsScopeInput`). When `projectId` is omitted, buncargo reads `workspaceId` from `<root>/.infisical.json` if present. Each layer inherits connection defaults (`projectId`, `organizationId`, `environment`, `siteUrl`, `path`) from the config-level `secrets` (or the base layer) without leaking `only`/`exclude`/`required` filters across layers; when a profile supplies multiple layered scopes, apps declaring their own `path` preserve the profile's extra overlay scopes. Layers are fetched in parallel, share the same `folderKey` cache when they read the same folder with different filters, and merge strictly in declared order (later layers override earlier ones). `required` keys are aggregated across all layers. `only` and `exclude` accept both exact key names and `*` / `?` glob patterns (e.g. `exclude: ["FB_PRIVATE_KEY_*"]`).

**Where secrets go.** Apps get their own scope(s). Migrations, the seed, `buncargo exec`, `buncargo prisma`, tasks and hooks' `ctx.exec` get theirs too: `migrations[].secrets`, `seed.secrets`, `exec --app=<name>` (that app's scope), otherwise the config-level `secrets`. A profile's `secrets` overrides the config-level defaults (for example switching `environment` from `"local"` to `"dev"`, or setting `secrets: false` for an offline profile) before app scopes inherit from it. `secrets: false` turns them off for one app or command, including startup prefetch. Set config-level `secrets: false` to disable all buncargo secret requests for that environment, even when apps, seeders or migrations declare explicit scopes. This is useful when a reusable config is overridden for offline CI. `mergeConfigs(base, { secrets: false })` preserves the opt-out; an explicit scope override can re-enable it. The opt-out controls buncargo fetching; applications still validate their own configuration and must receive synthetic test inputs. Precedence, lowest first: the secrets, then the developer's own exported environment, then the computed env. So `export OPENAI_API_KEY=sk-local` still wins in that shell. Apps without a `secrets` block are untouched by the app injection.

**An expired session stops the run.** Without an Infisical CLI session for a `siteUrl` (none, an expired one, or a CLI that starts its interactive login), `buncargo dev`, `run`, `exec` and library `start()` fail fast with `INFISICAL_AUTH_EXPIRED` before anything starts, within a few seconds, and name the fix: `infisical login --domain=<siteUrl>` or configuring a Machine Identity. buncargo's own call to the CLI never logs in: its stdin is closed, `BROWSER=false` blocks browser launches, a login prompt ends it at once, and it gets 2 seconds. `dev` checks the selected apps' scopes and the config-level one (`--up-only` skips it), `run` and `exec` the scope of the command, `start()` the scopes of what it starts. A machine identity needs no session and skips the check. This fail-fast behaviour applies in headless/non-TTY shells and CI too (stopping expired sessions from letting apps spawn hanging browser logins); only a shell that exports `INFISICAL_TOKEN` or `INFISICAL_UNIVERSAL_AUTH_ACCESS_TOKEN` for the apps' own loaders keeps warning. The check is the session token the fetches use anyway, so it adds no CLI process. When the CLI times out or fails and `siteUrl` does not answer either, buncargo is offline or Infisical is down, not logged out: the run warns that Infisical is unreachable and goes on, and each app's own loader fetches its own. A 403 is no login problem either: after trying the login's other organizations, the warning names the project and the organizations, and the fix is the project's access (or `secrets.organizationId` when the site cannot list them).

**Other fetch failures.** A signed-in fetch that fails (a missing project or environment, no access, the network) warns once per scope and continues with environment/computed values. Apps can fall back to their own loader; `secrets.required` prevents startup when declared required keys are still absent. Commands retain responsibility for validating their inputs. Machine HTTP failures never switch to CLI authentication.

**What each scope injects.** `dev` and `start()` print one line per scope naming the keys it injects, never a value, so a key someone adds to the shared Infisical environment shows on the next start instead of silently reaching every checkout. `only: ["DATABASE_URL", …]` injects just those keys, and `exclude: ["RESEND_API_KEY"]` drops some; both are scope fields, inherited from the config-level `secrets` like the others, and apply to every command that reads the scope. When the shell's `SECRETS_ENV` picks a non-`dev` environment (a `SECRETS_ENV=prod` left over from a deploy), that line is a warning: set `secrets.environment` in dev.config.ts, or unset it.

**Required keys.** `secrets.required` names keys an app cannot start without. A run with any of them missing (from Infisical, the environment and the computed env alike) stops before anything spawns, naming each app's missing keys.

**Commands.** `buncargo secrets ls [--app=api] [--env=prod] [--profile=dev]` lists key names, never values, each with the source of the value the app gets: Infisical, env override, computed (buncargo's own env, which wins) or missing. When an app uses layered scopes, every layer is listed in order and keys reflect the merged result. It exits 1 when a required key is missing by the same rule `dev` refuses to start on, so an exported empty value counts as missing. `buncargo secrets check [--json] [--profile=dev]` reads every scope the config uses (the config-level one and each app's, under the chosen profile) and prints one line per scope with its key count, never a key or value. Its exit code means one thing each: 0 every scope is readable (or the config uses none), 2 there is no usable session (run the printed `infisical login --domain=…`), 3 a scope cannot be read: unreachable, refused (403) or missing (the line says why), 1 the command itself could not run. `--json` prints `{ ok, exitCode, logins, scopes: [{ projectId, environment, path, siteUrl, organizationId?, usedBy, ok, keys?, error?, fix? }] }`. There is no command that prints a secret value. `buncargo setup` and `buncargo doctor` check that every scope is readable and print the fix (`infisical login --domain=…`, MFA).

Apart from a missing session, a failed fetch warns once and continues; an app's own loader then does what it does today. Values are never logged, never written to a state file, and never included in an error: neither the CLI's output nor a response body is echoed. An empty value is never injected, since a blank variable would read as "already set".

Defaults: `siteUrl` is `https://eu.infisical.com` (like hanzio; it was `app.infisical.com` before the next major), `environment` is `SECRETS_ENV` or `dev`, `path` is `/`.

### Egress guard

`egressGuard` runs a loopback proxy for the run and points the guarded apps at it (`HTTP_PROXY`, `HTTPS_PROXY`, `grpc_proxy`, `NO_PROXY`, `NODE_USE_ENV_PROXY=1`), so dev credentials cannot reach an outside API by accident. Guarded processes also get `npm_config_update_notifier=false` and `NO_UPDATE_NOTIFIER=1`, so `pnpm exec`, `npm run` and CLIs that bundle `update-notifier` (the Firebase CLI) skip the update check the guard would only block. With `NODE_USE_ENV_PROXY`, Node prints `EnvHttpProxyAgent is experimental` (`UNDICI-EHPA`) in every process, each Turbopack worker included, so a guarded process also gets `--disable-warning=UNDICI-EHPA` appended to its `NODE_OPTIONS`, after whatever the config, an env override or the shell set there, and never twice (a restart, a nested run or `exec` inside a guarded app finds it there). Only when the run knows the process's Node takes the flag (20.11+, 21.3+), since a Node that does not refuses to start: `node: "project"`'s chosen install, else the `node` on the run's `PATH`, asked once with `node --version` as the proxy starts, when that is Node itself: a version manager's shim (mise, asdf, Volta, a wrapper script) picks its Node by directory, so its answer is not trusted, and its processes keep the warning. An app whose own `PATH` finds another `node` gets no flag. The process a guarded `firebase()` app's Functions emulator lists the functions in gets none of the app's environment, so the `node` that starts it adds the flag there too. A shell that exports its own `NODE_OPTIONS` in every non-interactive shell (`BASH_ENV`) replaces it. A guarded `firebase()` app runs the Firebase CLI's check for the newest `firebase-functions` (`npm show firebase-functions`, on every load of the functions) offline; every other npm call still reaches the guard. Loopback, `*.localhost` and private addresses always pass, and the guarded processes reach this machine's own names directly through `NO_PROXY`: its LAN address, a hosts `tld`, its Tailscale names and `BUNCARGO_URL_HOST`. Anything else needs a rule: `"block"` mode answers it with a 403 and logs it under `egress`, `"warn"` logs it and lets it through. A call known to be harmless when blocked (Google's auth library probing the cloud metadata server at `metadata.google.internal` or `169.254.169.254`, the Firebase CLI's message of the day, Next.js's check for a newer version at `registry.npmjs.org` on every `next dev` start) is logged once per run, naming what it is, instead of suggesting an `allow` entry. The `registry.npmjs.org` line also says that a package download (`npx`) needs that host in `allow`, since it goes there too. So is Google's auth library refreshing gcloud's application default credentials at `oauth2.googleapis.com`: the Firebase CLI tries it on every start, a `demo-*` project included, whenever `~/.config/gcloud/application_default_credentials.json` exists (the library reads it from `$HOME`, whatever `CLOUDSDK_CONFIG` says, so `isolateCredentials` does not hide it); its line says that an app calling Google APIs needs the host in `allow`. Every other block is logged the first time at once; repeats of the same host and port in the next 10 seconds are counted and logged as one line (`Blocked outbound CONNECT to api.transifex.com:443 again (×9 within 10s; add "api.transifex.com" to egressGuard.allow to permit)`), so a new block stands out. A host that keeps being called gets one such line per 10 seconds, and one called again after a quiet 10 seconds is logged at once again.

Hooks read the run's proxy as `ctx.egressProxyUrl`, and `ctx.egressEnv(app)` returns the variables that point `app` at it (`undefined` when the guard does not cover it), for a file a tool reads instead of its environment. `firebase()` writes them into the Cloud Functions' `.env` this way.

```ts
defineDevConfig({
  egressGuard: {
    allow: ["api.anthropic.com", "*.unleash-hosted.com"],
    // Hosts known only once secrets load: the host of each key's URL.
    allowHostsOf: ["UNLEASH_SERVER_API_URL"],
    apps: ["admin"],
  },
});
```

`allow` is fixed when the config loads. `allowHostsOf` names env or secret keys whose values are URLs, for a host that only exists as a secret. It is read from each guarded app's own final environment as the app starts (its Infisical secrets, its `envVars` and `staticEnv`, and the shell's exported values), and the hostname of each URL is added to the run's allowlist on any port: `https://unleash.example.com/api` lets `unleash.example.com` through and nothing else. Hosts are added for the run, so every guarded process of the run can reach a host one of them resolved. A key that is unset, or holds no URL, lets nothing through for that process; only a key no guarded process of the run (app or task) resolved is a problem, and the run says so once in the `egress` log as its apps are up, naming the processes that lack it. A process that comes later (a task, an app started late) and leaves such a key unresolved is said at once. A profile's `egressGuard` object replaces `allow`, `allowHostsOf`, `mode` and `apps` field by field.

Tasks get the guard too. `egressGuard: true` on a task runs it behind the config's guard without borrowing an app's env; a task that borrows a guarded app's env (`app: "admin"`) is guarded unless it sets `egressGuard: false`. A reactive task in a `dev` run uses the run's proxy, and `buncargo run <task>` starts one of its own for the task's lifetime, with the same `allow`, `allowHostsOf` (read from the task's env) and `mode`. `egressGuard: true` needs a top-level `egressGuard`; a profile that turns the guard off leaves the task unguarded too.

```ts
defineDevConfig({
  egressGuard: { allowHostsOf: ["UNLEASH_SERVER_API_URL"] },
  tasks: {
    parity: { command: "bun scripts/parity.ts", egressGuard: true },
  },
});
```

**What the guard does not see.** The guard works through the proxy variables: a client that honors `HTTP(S)_PROXY`, `grpc_proxy`, or Node's global agents and `fetch` under `NODE_USE_ENV_PROXY` goes through it. A client that opens its own connections goes around it: one that builds its own undici `Pool` or `Agent`, as `@elastic/transport` (the Elasticsearch and Elastic Cloud client) does, or its own Node `http.Agent` without proxy support. A preload that sets undici's global dispatcher would not cover a client that builds its own pool either. Such a client reaches whatever its credentials point at, production included, so keep those credentials out of guarded runs: drop them from the Infisical scopes with `exclude` (`exclude: ["ELASTIC_*"]`). The run warns once in the `egress` log when a guarded process's env holds a well-known key of such a client (`ELASTIC_CLOUD_ID`, `ELASTICSEARCH_CLOUD_ID`). Enforcement at the network level (a network namespace, a firewall rule per process) is not built in: it needs root, or unprivileged user namespaces that Ubuntu 24.04's AppArmor restricts, and macOS has no unprivileged equivalent.

### Vite plugin

`buncargoVite()` configures the Vite dev server from the variables above, which removes the three things a Vite app in a buncargo repo otherwise hand-writes:

```ts
// apps/web/vite.config.ts
import { buncargoVite } from "buncargo/vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [buncargoVite(), react()],
});
```

It sets `server.port` from `PORT`, binds `server.host` to `127.0.0.1` (Vite's default `localhost` resolves to `[::1]` on many systems, so anything dialing IPv4 gets a refused connection), and passes the named-hosts suffix through to `server.allowedHosts`. The frp proxy rewrites the upstream Host to localhost, so remote URLs need no extra allowed-hosts entry. HMR stays origin-relative and follows the HTTPS URL that loaded the page.

The port is also set with `server.strictPort`: a Vite that drifts to the next free port is one nothing is routed to. `FRONTEND_PORT` wins over `PORT` when set, which is what Shopify CLI hands its frontend web, so the same `vite.config.ts` works under buncargo and directly under `shopify app dev`.

Vite is not a dependency of buncargo: the plugin's return type is declared structurally, so importing it costs nothing in a repo without Vite. It listens on `127.0.0.1`, or on `0.0.0.0` when other machines open the app: `BUNCARGO_URL_HOST` is set, or the machine is on a Tailscale network (unless `BUNCARGO_TAILNET_DIRECTORY=0`). Override the app or the bind address when you need to: `buncargoVite({ app: "web", host: "0.0.0.0" })`.

**Proxying `/api` to another app.** `buncargoVite({ proxy: { "/api": "api" } })` adds a `server.proxy` entry targeting the `api` app's loopback URL (`API_LOOPBACK_URL`, else `API_PORT`), with WebSockets on and the incoming Host kept (`changeOrigin: false`), so the API sees the public hostname behind a tunnel. Write this rather than a hand-rolled proxy to `API_URL`: with named hosts on, that URL is `https://api.<project>.localhost`, and a proxy that keeps the Host sends the request back through the hosts daemon to the Vite it came from, which answers `508 Loop Detected`. A tunnel-first project that does not want named URLs at all can set `options.hosts: false`.

### Next.js

`withBuncargo()` wraps a Next config so `next dev` accepts the origins a buncargo run serves the app from:

```ts
// apps/web/next.config.ts
import { withBuncargo } from "buncargo/next";

export default withBuncargo({ reactStrictMode: true });
```

Next answers a 403 to requests for its scripts and its HMR socket from any host outside `allowedDevOrigins`, and by default allows only `localhost` and its subdomains. Without the wrapper, a page opened by the machine's Tailscale address (as BuncargoBar does on a tailnet), through `BUNCARGO_URL_HOST`, on a hosts `tld` other than `localhost`, or through a `--expose` tunnel loads its HTML and nothing else. The wrapper adds those hosts to `allowedDevOrigins`, and the tunnels' hosts to `experimental.serverActions.allowedOrigins`. Origins the config lists itself are kept. A config function (`withBuncargo(async (phase) => ({ … }))`) works too, and only `next dev` sees the change, so a `next build` run inside a buncargo environment stays clean.

`nextApp()` is the app's half, for `dev.config.ts`:

```ts
import { nextApp } from "buncargo/next";

apps: {
  web: nextApp({ cwd: "apps/web", port: 3000 }),
  admin: nextApp({ cwd: "apps/admin", port: 4000, next: "pnpm exec next", args: ["--turbopack"], secrets: { path: "/admin" } }),
  api: nextApp({ cwd: "apps/api", port: 1000, wrap: (dev) => `${dev} | pnpm exec pino-pretty` }),
},
```

It runs `./node_modules/.bin/next dev --port=$PORT --hostname=$HOST` when executable in `cwd` (falling back to `next` on `PATH`), avoiding an idle `pnpm exec` wrapper per worktree: `next dev` reads `PORT` but no `HOST`, so without the flag it listens on every interface whatever `host` says. It sets `NEXT_TELEMETRY_DISABLED=1`, caps Turbopack workers (`TURBO_TASKS_AVAILABLE_PARALLELISM` and `TOKIO_WORKER_THREADS`) to `concurrency` (load-aware default scaling up to 16 on idle high-core hosts and backing off under load; pass `false` to leave uncapped), sets `NODE_COMPILE_CACHE` to `compileCache` (default `~/.buncargo/cache/node-compile`; pass `false` to disable), loads buncargo's dependency-free Next dev adapter via `NEXT_ADAPTER_PATH` (`adapter: false` disables it — auto-enables `turbopackRustReactCompiler` on Next 16.3+ when `reactCompiler: true`, modularizes installed `@fortawesome/*-svg-icons` imports and re-exports, and transpiles `react-day-picker` with `date-fns`), and preloads buncargo's cross-worktree Tailwind v3 / PostCSS cache (`~/.buncargo/cache/tailwind`, `tailwindCache: false` disables it) unless the app's env or the shell already sets them or `BUNCARGO_NEXT_STOCK=1` is set. While running, `nextApp()` also seeds `.next/dev/cache/turbopack` from clean ancestor snapshots under `~/.buncargo/cache/next/` (`turbopackCache: false` disables it), guards clean tracked `next-env.d.ts` files against Next 16's generated dev type imports (`preserveNextEnv: false` disables it), and precompiles learned route templates via Next 16's local `/_next/mcp` `compile_route` endpoint after warming (`routeHints: false` disables it). (`next dev` also asks `registry.npmjs.org` for its latest version, for the dev overlay's staleness note; no variable turns that off, so behind the guard it is blocked once or twice per start, and logged once as harmless.) It sets `host: "127.0.0.1"`, which the named hosts and Tailscale Serve still reach, and `readyWhen: /Ready in/`, because Next compiles a route on its first request and a health request would be slow. `next` overrides how to run Next from the app's `cwd`, `args` are more `next dev` arguments (Turbopack is the caller's choice: `--turbopack` on a Next that does not default to it), `wrap` gets the built command and returns the one to run (to pipe its logs through a formatter, say), and every other option is the app's own, winning over these.

`warm` (an option every app with a port takes, see the app table) is where `nextApp()` pays off most: Next compiles the app shell and each page on its first request, which for a large app takes 10 to 20 seconds, often inside an agent's first browser step. `nextApp({ cwd: "apps/admin", port: 4000, warm: ["/login", "/dashboard"] })` requests those paths once the app is ready, in the background, so they are compiled before anyone opens one. Readiness and `dev --detach` do not wait for it; `buncargo wait --app=admin --warmed` does, returning once every path is warmed, also when that was before the call. An HTML request compiles a server route (App or Pages Router) and the shell; a client-side route (TanStack Router, React Router inside a catch-all page) has chunks only a browser loads, so list the page that serves them, and warming the route's own chunks needs a browser.

When startup runs a seed alongside apps (`seed.afterApps` or `seed.beforeApps: false`), initial warm-up defaults to `warmTiming: "after-seed"` so cold page compiles do not compete with the seeder for the same dev server; pass `warmTiming: "immediate"` or per-route `{ path: "/login", timing: "immediate" }` entries in `warm` to warm as soon as the app is ready, or `warmSlot: true` to gate warming across worktrees in the separate `~/.buncargo/warm-slots/` pool (`BUNCARGO_WARM_SLOTS`) so warm-ups never block `tsc`/`bun test` check slots. Restarts always warm immediately.

To open the app from another machine at `BUNCARGO_URL_HOST`, give it `host: "0.0.0.0"` and keep `withBuncargo()` in its config; an app on the Firebase emulators also needs `firebase({ reachable: true })` (see [Next.js and Firebase](#firebase)).

Next is not a dependency of buncargo, and the wrapper imports nothing from it.

### Read by buncargo

| Variable | Meaning |
| --- | --- |
| `BUNCARGO_CLI_NAME` | Wrapper command name printed in user-facing hints (e.g. `kanpla-buncargo`); defaults to `buncargo` |
| `BUNCARGO_PORT_OFFSET` | Hard port offset; skips probing |
| `BUNCARGO_PORT_MODE` | `offset` \| `slab`; overrides `options.portMode` |
| `BUNCARGO_URL_HOST` | Host in app URLs (`<APP>_URL`, the banner, `url`, `open`, `status`), for a machine people reach from another one, such as `worker.<tailnet>.ts.net`. An app bound to `127.0.0.1` (`nextApp()`'s default, the Firebase Emulator UI without `reachable`) keeps its loopback URL, the only one it answers on, and `url` warns that only this machine reaches it. Service URLs, health checks and `<APP>_LOOPBACK_URL` stay on `localhost`. Vite apps then accept that host, and the Vite plugin listens on `0.0.0.0`. A browser gives a plain `http://` page on that host no secure context (no `crypto.randomUUID`, clipboard or service workers), so `url` warns, and `url <app> --local` prints the loopback URL for a browser on this machine |
| `BUNCARGO_TAILNET_DIRECTORY` | `0`: do not list this machine's runs to BuncargoBar on the other machines of its tailnet (see [watchdog](#watchdog)), and keep its Vite apps on `127.0.0.1` |
| `BUNCARGO_LOCAL_IP` | Address for the `<app>Local` URLs and the banner's network line instead of the first network interface's. An app bound to `127.0.0.1` gets its loopback URL there instead |
| `BUNCARGO_PRUNE_DELETED_CHECKOUTS` | `1`: the sweep also removes the volumes of a checkout whose directory is gone (see [watchdog](#watchdog)) |
| `BUNCARGO_SYSTEMD_SCOPE` | `0`: on Linux, start the watchdog, `dev --detach` runs and the sharing coordinator in the caller's cgroup instead of a systemd user scope of their own |
| `BUNCARGO_CONTAINER_RUNTIME` | `docker` \| `apple` \| `auto`; overrides `docker.runtime` |
| `BUNCARGO_CONTAINER_BINARY` | Absolute path to the selected runtime's binary; skips the PATH lookup. `docker.binary` wins over it |
| `BUNCARGO_EXPOSE_TUNNEL_STAGGER_MS` | Delay between starting tunnels (default `900`) |
| `BUNCARGO_QUICK_TUNNEL_MAX_ATTEMPTS` | Tunnel retries (default `5`) |
| `BUNCARGO_QUICK_TUNNEL_RETRY_BASE_MS` | Backoff base (default `2000`) |
| `BUNCARGO_QUICK_TUNNEL_TIMEOUT_MS` | Wait for a `*.trycloudflare.com` URL (default `30000`; `0` disables) |
| `BUNCARGO_CLOUDFLARED_PATH` | Absolute `cloudflared` binary; skips download |
| `BUNCARGO_HOSTS` | `0` forces `http://localhost:port` even when `options.hosts` is on; `tailscale` serves each app's named URL through Tailscale Serve instead of the loopback daemon ([Named URLs over Tailscale](#named-urls-over-tailscale)) |
| `BUNCARGO_MKCERT_PATH` | Absolute `mkcert` binary; skips PATH lookup and download |
| `BUNCARGO_MKCERT_VERSION` | GitHub release tag for the bundled `mkcert` download (default `v1.4.4`). Another tag installs only when its GitHub release publishes the asset's sha256; otherwise point `BUNCARGO_MKCERT_PATH` at an mkcert you installed |
| `BUNCARGO_SYNC_HOSTS` | `0` skips writing the `# buncargo-start` / `# buncargo-end` block in `/etc/hosts` |
| `BUNCARGO_INFISICAL_PATH` | Absolute `infisical` binary; skips the PATH lookup |
| `SECRETS_ENV` | Infisical environment slug when an app's `secrets` scope does not name one (default `dev`) |
| `BUNCARGO_TYPECHECK_CONCURRENCY` | Max overlapping workspace typecheck processes (positive integer) |
| `BUNCARGO_CHECK_SLOTS` | Typechecks, `slot` and `exec --slot` commands that may run at once across every checkout of this user on the machine (default `3`, `0` turns the cap off) |
| `BUNCARGO_WARM_SLOTS` | App route warm-ups (`warmSlot: true`) that may run at once across checkouts in `~/.buncargo/warm-slots/`, separate from `check-slots` (defaults to `BUNCARGO_CHECK_SLOTS`, `0` turns the cap off) |
| `BUNCARGO_LINK_<PROJECT_PREFIX>` | Pins `lookupRunningApp` / `lookupRunningService` for `<projectPrefix>` (uppercased, non-alphanumeric as `_`, e.g. `BUNCARGO_LINK_ACME_BACKEND`) to a sibling checkout by branch name, worktree name, `projectName`, or path |
| `BUNCARGO_SKIP_INSTALL` | `1` starts on the checkout's existing `node_modules` when its lockfile changed since the last install, instead of the frozen-lockfile install the CLI runs first; it warns that dependencies may be stale and stops when `node_modules` is missing |
| `BUNCARGO_TIMING` | `1` prints a per-phase breakdown of `dev` startup (same as `--timing`) |
| `CLOUDFLARED_VERSION` | GitHub release tag for the bundled download (default `2026.3.0`). Another tag installs only when its GitHub release publishes the asset's sha256 |
| `CI` | Skips Docker auto-start; also disables named hosts. Detected from `CI=1` / `CI=true`, `GITHUB_ACTIONS`, `GITLAB_CI`, `CIRCLECI`, `JENKINS_URL` |

Every variable above is read on each call, so a flag exported mid-session applies to the next command without a restart.

## Configuration reference

The configuration reference covers the main public options; `src/types/index.ts` is the complete type contract.

### `DevConfig`

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `projectPrefix` | `string` | required | Compose/project prefix. Must start with a letter and be lowercase/`0-9`/`-`. Example: `"gey"` |
| `services` | `Record<string, ServiceConfig>` | required | Container services; `{}` permits app-only configurations. |
| `apps` | `Record<string, AppConfig>` | `undefined` | Servers and portless workers to orchestrate |
| `links` | `Record<string, LinkConfig>` | `undefined` | Cross-repo links to other buncargo projects' live runs (`project`, `path?`, `required?`, `apps?`, `services?`, `onChange?`, `profile?`). Exposed on `ctx.links` and `env.links`. See [cross-repo linking](#cross-repo-linking) |
| `exportEnv` | `string[]` | `[]` | Non-secret shared env var names published to linked checkouts via `runs.json` (`ctx.links.<name>.env`); `firebase()` adds its emulator variables automatically |
| `egressGuard` | `boolean \| { enabled?, allow?, allowHostsOf?, mode?, apps? }` | `undefined` (off) | Built-in local deny-by-default HTTP/CONNECT egress proxy (`HTTP_PROXY`/`HTTPS_PROXY`/`grpc_proxy`/`NO_PROXY`/`NODE_USE_ENV_PROXY=1`); loopback and RFC1918 addresses bypass automatically, `allow` accepts exact hosts or `*.domain` patterns, `allowHostsOf` lets through the hosts of URL-valued env or secret keys, `mode` is `"block"` (default) or `"warn"`, and `apps` scopes injection to selected apps. See [egress guard](#egress-guard) |
| `env` | `(ports, urls, ctx) => Record<string, string \| number>` | `undefined` | Shared overlay merged onto computed ports/urls for every process |
| `hooks` | `DevHooks` | `undefined` | Lifecycle hooks |
| `migrations` | `MigrationConfig[]` | `[]` | Selected custom migrations, in order after automatic Prisma migrations for the selected database |
| `seed` | `SeedConfig` | `undefined` | After migrations and before servers, or after `seed.afterApps` |
| `prisma` | `PrismaConfig` | `undefined` | Enables `dev.prisma` and `buncargo prisma` |
| `options` | `DevOptions` | `undefined` | Isolation, watchdog, helper app names |
| `docker` | `DockerComposeGenerationOptions` | `undefined` | Generated compose path, volumes, Docker auto-start |
| `secrets` | `SecretsScopeInput \| false` | `undefined` | Defaults (or layered scopes) for every app's `secrets`; `false` disables all fetching |
| `setupChecks` | `{ name, check: ({ root }) => boolean \| Promise<boolean>, fix? }[]` | `[]` | Preconditions `dev` verifies first. See [checks](#checks-tasks-and-profiles) |
| `preflight` | `{ name, apps?, run(ctx) }[]` | `[]` | Steps `dev` runs with the terminal before starting. See [preflight](#preflight) |
| `tasks` | `Record<string, { command, description?, app?, secrets?, egressGuard?, cwd?, requiredServices?, onAppReady?, watch? }>` | `{}` | One-shot scripts for `buncargo run <name>`, and reactive codegen tasks (`onAppReady`, `watch`) that run during `dev`. `secrets: false` skips Infisical for local-only tasks; `egressGuard: true` runs one behind the config's egress guard |
| `profiles` | `Record<string, { apps?, env?, secrets?, links?, egressGuard?, tasks?, integrations?, description? }>` | `{}` | Named profiles (`dev --profile`, `env --profile`, `links --profile`, `secrets --profile`, `run --profile`); `default` applies when no `--profile` is passed, and a named one replaces it. See [profiles](#checks-tasks-and-profiles) |
| `integrations` | `BuncargoIntegration[]` | `[]` | `shopify()`, `expo()`, …; applied in order before validation |
| `generatedFiles` | `{ path, render(ctx), gitignore? }[]` | `[]` | Files rendered from ports, URLs and captures. See [captures](#captured-output-and-generated-files) |
| `typecheck` | `{ include?, exclude?, concurrency?, groups?, scripts? }` | `undefined` | Directories `buncargo typecheck` checks beyond discovery, workspaces it leaves out, and named groups. See [typecheck](#cli-reference) |
| `check` | `{ gates?, testCommand?, testExclude?, testAlso?, testDeferred?, docs?, format? }` | `undefined` | Gates and tests for `buncargo check`. See [check](#buncargo-check-and-buncargo-predeploy) |
| `predeploy` | `{ environmentVars?, production?, seedIn?, seed?, retry?, beforeMigrate?, afterMigrate?, afterSeed?, onFailure? }` | `undefined` | Settings and hooks for `buncargo predeploy`. See [predeploy](#buncargo-check-and-buncargo-predeploy) |
| `unsetEnv` | `string[]` | `[]` | Variables removed from every process buncargo starts (apps, tasks, `exec`, migrations, the seed), e.g. those tools use to detect an agent's shell; a tool run through `exec` loses its own agent detection. The Prisma CLI `buncargo prisma` runs keeps them. buncargo's own environment is unchanged |
| `node` | `"project"` | `undefined` | Run the apps, tasks, `exec`, migrations and the seed on the Node the checkout asks for in `.nvmrc` / `.node-version`, from nvm, fnm, Volta, mise or asdf. See [the project's Node](#the-projects-node) |

Use the top-level `env` overlay for shared values (rewritten `WEB_URL`, `VITE_*`), and `apps.<name>.envVars` for app-only values.

### `ServiceConfig`

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `kind` | `"service" \| "job"` | `"service"` | Long-running container or finite command |
| `rerun` | `"always"` | required for jobs | Explicitly allow execution on subsequent starts |
| `afterPreparation` | `boolean` | `false` | Start after migrations, generation, hooks and seed |
| `port` | `number` | omitted | Base host port; omit for an internal container or job |
| `expose` | `boolean` | `false` | Eligible for `--expose` |
| `exposeProtocol` | `"http" \| "tcp"` | preset default (`"tcp"` for custom) | Protocol for `--expose` and named hosts; setting `"http"` marks a custom service browsable even with `urlTemplate` |
| `browsable` | `boolean` | inferred | Override whether this service can receive a named `.localhost` host |
| `secondaryPort` | `number` | `undefined` | Extra host port (ClickHouse native). Exposed as `ports.<name>Secondary` |
| `bind` | `string` | `"127.0.0.1"` | Address its ports are published on. `"0.0.0.0"` lets other machines reach it, such as a database you open from another computer. A raw `docker.ports` list is published as written |
| `healthCheck` | `"pg_isready" \| "redis-cli" \| "http" \| "tcp" \| (port) => Promise<boolean> \| false` | preset default | `tcp` is a real TCP connect from the host and emits no container healthcheck. `false` disables |
| `healthTimeout` | `number` | `30000` | Per-service health poll timeout (ms) |
| `urlTemplate` | `(ctx: UrlBuilderContext) => string` | the preset's URL, else `http://localhost:<port>` | Connection URL builder |
| `serviceName` | `string` | the config key | Compose service name |
| `database` | `string` | preset default | Database the Postgres or ClickHouse preset creates and its URL names. Presets only |
| `user` | `string` | `postgres` / `default` | The preset's user. Presets only |
| `password` | `string` | `postgres` / `clickhouse` | The preset's password. Presets only |
| `urlParams` | `Record<string, string>` | `undefined` | Extra query parameters appended to the preset's connection URL (e.g. `service.postgres({ urlParams: { sslmode: "disable" } })`) |
| `env` | `Record<string, "url" \| "port" \| "secondaryPort">` | preset aliases | Shared env outputs |
| `staticEnv` | `Record<string, string>` | `{}` | Constant shared env (API keys, `SMTP_HOST`) |
| `buckets` | `readonly (string \| { name, policy? })[]` | `undefined` | For `service.minio()`: buckets created idempotently over MinIO's S3 API once ready, with optional anonymous policy (`"none"`, `"download"`, `"upload"`, `"public"`) |
| `docker` | preset helper or raw Compose service | the preset its key names, for a key `postgres`/`redis`/`clickhouse`/`mailpit`/`typesense`/`minio` | Image, ports, healthcheck, volumes. A raw definition is taken as written, under any key |
| `external` | `{ stack, preset? }` | `undefined` | Provided by an integration's stack (the Supabase CLI) instead of the Compose file: allocated a port, URL and env, never written to Compose. `preset` says what it is (TablePlus link), without the preset's default env. Selecting one of a stack's services selects them all |

`UrlBuilderContext`: `{ port, secondaryPort?, host, localIp }`. See [portless containers and finite jobs](#portless-containers-and-finite-jobs) for completion and rerun behavior.

A service's preset is what it is. `db: service.postgres()` and a bare `postgres: { port: 5432 }` are the same service: the preset's image, probe, `DATABASE_URL` and `postgresql://` URL. `service.postgres({ fast: true })` adds `postgres -c fsync=off -c synchronous_commit=off -c full_page_writes=off` (unless `docker.command` is set) for faster local migrations and seeding on disposable dev databases. A raw `docker` definition is a custom container whatever its key, with an `http://` URL unless it sets `urlTemplate`; to change a preset's image or Compose fields, pass them to the helper: `service.postgres({ docker: { image: "postgis/postgis:16" } })`.

Validation rejects a key no section takes, so a misspelt `healthEndpont` fails instead of being ignored, and names the replacement for a renamed one.

### `AppConfig`

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `kind` | `"server" \| "worker"` | `"server"` | HTTP server or process without an endpoint |
| `port` | `number` | required for servers | Base host port; prohibited for workers |
| `devCommand` | `string \| false` | required | Start command. `false` reserves/tunnels the port without starting a process |
| `prodCommand` | `string` | `devCommand` | Production start command |
| `buildCommand` | `string` | `undefined` | Production build command |
| `cwd` | `string` | repo root | Working directory relative to root |
| `host` | `string` | `"0.0.0.0"` | Address the server listens on, passed as `HOST`: `"127.0.0.1"` keeps it off the network. buncargo dials it there too: `<NAME>_LOOPBACK_URL`, its localhost `<NAME>_URL`, health checks, port reuse and `--expose` tunnels. An app on `127.0.0.1` gets loopback URLs everywhere, `<NAME>_URL`, `<NAME>LOCAL_URL`, the banner, `url`, `open` and `status` included, whatever `BUNCARGO_URL_HOST` or `BUNCARGO_LOCAL_IP` say, and the banner prints no network address for it. A server that reads no `HOST` takes it from its command (`next dev --hostname=$HOST`). `"127.0.0.1"`, `"0.0.0.0"` or `"::"`, the binds named URLs and Tailscale Serve still reach; not for workers |
| `healthEndpoint` | `string \| false` | `"/"` | HTTP path to wait on. `false` skips the wait |
| `healthTimeout` | `number` | `60000` (`120000` in CI) | App readiness timeout (ms) |
| `readyWhen` | `RegExp` | `undefined` | Ready once the app's output matches, instead of its `healthEndpoint`. See [ready by output](#ready-by-output) |
| `watch` | `{ paths, ignore?, debounceMs? }` | `undefined` | Restart with a fresh process when these paths change. See [watching files](#watching-files) |
| `entryPath` | `string` | `undefined` | Path people start at, e.g. `/app/`. Added to what `open`, `url`, the banner and BuncargoBar show; URL env vars stay origins |
| `requiredServices` | `string[]` | `[]` | Service keys that must be up |
| `requiredApps` | `string[]` | `[]` | Apps that must also start (transitive). Selection only: they are not ready first |
| `startAfter` | `string[]` | `[]` | Spawn once these apps are healthy; also selects them |
| `prebuild` | `string` | `undefined` | Command run to completion before `devCommand` |
| `captures` | `Record<string, { pattern, as, label?, env?, secret? }>` | `{}` | Values picked from output: `publicUrl`, `value` or `event`, optionally shown under `label` and set as `env`. `secret` keeps one out of the run registry |
| `milestones` | `{ pattern, text, failed? }[]` | `[]` | Steps picked from output, recorded in the run registry, shown by `status`, printed by `restart --wait` and waited for by `wait --step`. See [milestones](#milestones) |
| `warm` | `(string \| { path: string; timing?: "immediate" \| "after-seed" })[]` | `[]` | Paths (`/login`, or `{ path: "/login", timing: "immediate" }`) requested over loopback, one after another and in the background, each time the app is ready (its first start and every restart), so a dev server that compiles a page on its first request has compiled it before anyone opens it. Each answer is a step on its row (`warmed /login in 11.2s`; a 5xx or no answer is a failed step, never the app's failure), and `wait --app=<app> --warmed` returns once every path has one. Never delays readiness or `dev --detach`. Not for a `worker` or `devCommand: false` |
| `warmTiming` | `"immediate" \| "after-seed"` | `"after-seed"` when a startup seed overlaps apps, else `"immediate"` | When initial `warm` requests run relative to startup seeding (individual `warm` entries may override via `{ path, timing }`). Restarts always warm immediately. Servers only |
| `warmSlot` | `boolean` | `false` | Acquire a machine-wide warm slot (`~/.buncargo/warm-slots/`, `BUNCARGO_WARM_SLOTS`) while warming this app's paths across concurrent worktrees without blocking check slots. Servers only |
| `restartOn` | `string[]` | `[]` | `captured.<name>`, `publicUrls.<app>`, or `links.<alias>` changes that restart this app |
| `exclusive` | `string` | `undefined` | Machine-wide lease key; see [leases](#exclusive-leases) |
| `expose` | `boolean` | `false` | Eligible for `--expose` |
| `staticEnv` | `Record<string, string \| number>` | `{}` | Constant env for this app only |
| `envVars` | `(ports, urls, ctx) => Record<string, string \| number>` | `undefined` | Computed env for this app only |
| `secrets` | `SecretsScopeInput \| false` | `undefined` | Fetch this app's Infisical scope(s) once and inject them in order. See [Infisical secrets](#infisical-secrets) |
| `interactive` | `boolean` | `false` | Own the TTY in stream mode. Only one app may set this; the TUI ignores it |
| `essential` | `boolean` | `true` | `false`: the run keeps going when this app exits; `r` / `buncargo restart` starts it again |
| `stopGraceMs` | `number` | `5000` | Time between SIGTERM and SIGKILL on stop, restart, takeover and `buncargo stop`. Raise it for a process that saves data as it exits |
| `stopDescendants` | `boolean` | `false` | Also stop what the app started in process groups of its own when it stops or restarts: a CLI that runs its servers detached, whose servers otherwise outlive it on their ports (the Firebase emulators' JVMs; `firebase()` sets it). Leave it off for a tool whose daemon should outlive the app (Nx, Gradle). A process that exits on its own has what it left stopped at once |
| `stopAgain` | `{ pattern: RegExp; afterMs?: number }` | `undefined` | Once the app prints a line matching `pattern`, send its process group SIGTERM again `afterMs` (default 2000) later if it still runs: for a CLI that skips a long clean shutdown on a second signal (`firebase()` sets it to `/emulators: Shutting down emulators\./`). Holds whoever sent the first signal, since the run reads the app's output; a pattern the app prints only while stopping. `stopGraceMs` stays the limit |
| `ephemeralData` | `boolean` | `false` | The app keeps its data only in memory (an emulator without persistence), so a restart empties it. In `seed.afterApps`, `buncargo dev` reruns the seed once a restart of it is ready |
| `extraPorts` | `number[]` | `[]` | Base ports the app also listens on. Moved by the checkout's offset and claimed and checked with its block; no env vars or URLs. Servers only |
| `actions` | `{ key, label, open }[]` | `[]` | Keys that open a captured URL from the TUI footer. Unique, and not `o e r l q j k` |
| `needsPublicUrls` | `boolean` | `false` | Start after tunnels so env sees `*_PUBLIC_URL`. Ignored without `--expose` |
| `overlay` | `AppOverlayConfig \| readonly AppOverlayConfig[]` | `undefined` | Dev-only HTML route script overlay served through `hostsd` (`.localhost`). Each `{ paths, script }` serves `script` (absolute or root-relative) same-origin at `/__buncargo/overlay.js` (and `/__buncargo/overlay-1.js`, … for arrays) with `Cache-Control: no-store` and injects `<script src="…" defer></script>` before `</body>` on matching `GET` `text/html` routes. Non-matching paths, non-HTML responses, WebSocket upgrades and raw loopback URLs stay untouched. Servers only |

Use `kind: "worker"` for a long-running process without a listener. Workers require a command and reject port, HTTP-health, exposure and Expo options.

`envVars` context: `{ projectName, localIp, portOffset, publicUrls, loopbackUrls, env }`; `env` is the resolved input snapshot.

### `DevOptions`

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `worktreeIsolation` | `boolean` | `true` | Unique ports and compose project per worktree |
| `portMode` | `"offset" \| "slab"` | `"offset"` | Port layout strategy: `"offset"` adds a checkout offset to base ports; `"slab"` packs ports contiguously into 32-port slabs from `10000..32751` (overridable via `BUNCARGO_PORT_MODE`) |
| `autoShutdown` | `number \| false` | `180000` | How long containers are held after the run exits, in **ms**. `false` keeps them as long as the checkout exists (same as `--keep-containers`) |
| `envFiles` | `(string \| { path, optional? })[]` | `[]` | Root dotenv input defaults; later files win, generated local values stay authoritative |
| `envFile` | `boolean \| string \| EnvFileOptions \| (string \| EnvFileOptions)[]` | `false` | Sync one or more dotenv files (`path`, `createFrom?`, `values?`) to the allocated ports/URLs. `true` means `.env` |
| `checkoutFiles` | `(string \| { path, template?, machine? })[]` | `[]` | Gitignored files every checkout gets from this machine's file store. See [checkout files](#checkout-files) |
| `verbose` | `boolean` | `true` | Default verbosity |
| `onAppFailure` | `"keep-others" \| "stop-run"` | `"keep-others"` | What `buncargo dev` does when an app does not become ready. See [when an app does not come up](#when-an-app-does-not-come-up) |
| `primaryApp` | `string` | inferred | The app this project is "about": the menu bar's Open button, the TUI's `o`, and the bare named hostname. Inferred from the dependency graph when unset (but the bare hostname is only ever given to a configured one) |
| `hosts` | `boolean \| HostsOptions` | `undefined` (off) | Named `.localhost` HTTPS URLs. `true` uses TLD `localhost` and names Mailpit/Typesense. `{ tld, services }` for a custom TLD or extra HTTP service UIs |

### `DockerComposeGenerationOptions`

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `generatedFile` | `string` | `.buncargo/docker-compose.generated.yml` | Path relative to root |
| `writeStrategy` | `"always" \| "if-missing"` | `"always"` | Atomic write when content changes; `if-missing` rejects an existing file that differs from the model |
| `volumes` | `Record<string, DockerComposeVolumeRaw>` | `{}` | Extra top-level named volumes |
| `autoStart` | `boolean` | `true` (skipped in CI) | Try to start Docker if the daemon is down |
| `runtime` | `"docker" \| "apple" \| "auto"` | `"docker"` | Which container runtime runs the services (see [Container runtime](#container-runtime)) |
| `binary` | `string` | PATH lookup | Absolute path to the selected runtime's binary (`docker` or `container`) |
| `startCommand` | `string` | `undefined` | Shell command that starts a Docker daemon buncargo cannot start itself (the plain Linux engine in a VM without a service manager); run when auto-start applies, then waited for |

Generated compose includes `name: ${COMPOSE_PROJECT_NAME}` and labels `buncargo.project`, `buncargo.root`, `buncargo.worktree`, `buncargo.service`.

On Prisma 7 the automatic migration step checks migration folders containing `migration.sql` against `_prisma_migrations` using Bun SQL and the local Postgres service. If every migration is successfully applied, it prints `Migrations up to date (N)` and skips the CLI. This is only a startup shortcut: missing tables/directories, failed or rolled-back rows, connection errors, other service presets, and overridden database URLs all run `migrate deploy` as usual. The migrations timing phase includes the check. For a custom directory, set e.g. `prisma.migrations: "schema/migrations"`.

### `PrismaConfig`

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `cwd` | `string` | `packages/prisma` | Schema directory |
| `migrations` | `string` | `prisma/migrations`; Prisma 8: `migrations` | Migration directory relative to `prisma.cwd`; also the default for `migrate-check` |
| `schema` | `string` | `prisma/schema.prisma` | Schema file or folder relative to `prisma.cwd`, for `migrate-check` and `migration new`; not read on Prisma 8 |
| `service` | `string` | `postgres` | Service key for `DATABASE_URL` |
| `urlEnvVar` | `string \| string[]` | `DATABASE_URL` | Env var name. A list sets each name to the database URL (`["DATABASE_URL", "DATABASE_URL_DIRECT"]`); buncargo reads the URL from the first |
| `generate` | `string` | skipped | Command after migrations (e.g. `bunx prisma generate --schema ./schema --sql`). [Prisma 8](#prisma-7-and-prisma-8) needs none |
| `generateCheck` | `"schema-hash" \| (ctx) => boolean \| Promise<boolean>` | always generate | `"schema-hash"` generates only when the `.prisma` files under `prisma.cwd` changed since buncargo last generated. A function returns `true` when generation is needed, and must verify all inputs and outputs itself |

### `MigrationConfig`

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `requiredServices` | `readonly string[]` | any selected service | All listed services must be selected; `[]` permits app-only preparation |
| `name` | `string` | required | Display name |
| `command` | `string` | required | Shell command |
| `cwd` | `string` | repo root | Working directory (absolute, or relative to repo root); still receives the active checkout's full environment |
| `secrets` | `SecretsScopeInput \| false` | config-level `secrets` | Infisical scope(s) for this command |
| `check` | `(ctx: HookContext) => boolean \| Promise<boolean>` | always run | Return `true` when the migration needs to run, `false` to skip it (mirroring `seed.check`) |

Set `seed.beforeApps: false` to overlap the seed and app startup. `afterServers`, the ready message, and library `start()` completion all wait for the seed as well as app health. A seed failure fails the run and stops its apps; concurrent seed output uses the `seed` app-style prefix. When `seed.afterApps` is set, the seed waits until those prerequisite apps report ready before running `seed.check` and `seed.command`; with `beforeApps: true` (default) remaining apps wait for the seed, while `beforeApps: false` starts them alongside the prerequisite wave and waits for both before readiness. When any selected service has `afterPreparation`, buncargo keeps container-phase seed and apps serial and explains why. `--seed` and other one-shot modes retain their existing order. Startup phase durations can overlap in this mode.

### `SeedConfig`

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `requiredServices` | `readonly string[]` | any selected service (optional when `afterApps` is set) | All listed services must be selected; `[]` permits app-only preparation |
| `afterApps` | `readonly string[]` | `undefined` | Apps that must report ready before `seed.check` and `seed.command` run (for example `["firebase"]`). A selection that leaves one out skips the seed with a log line; `dev --seed` refuses it. A restart of one with `ephemeralData` reruns the seed; one of any of them while the seed runs stops it and runs it again once they are ready |
| `command` | `string` | required | Seeder command (`buncargo dev --seed` uses this) |
| `cwd` | `string` | repo root | Working directory (absolute, or relative to repo root); still receives the active checkout's full environment |
| `check` | `(ctx) => Promise<boolean>` | always run | Return `true` to seed. `checkTable(table)` is `true` for an empty or missing table (or database) and defaults its service to `prisma.service ?? "postgres"`. It asks for up to about 30 seconds; a Postgres that still gives no answer (unreachable, refused login) fails the seed with the reason instead of seeding over data it could not see. `dev --seed` seeds without checking. A service whose URL is not Postgres always seeds |
| `forceExit` | `boolean` | `true` for `bun ./file.ts` commands | Exit the seed process after the module finishes, even if sockets/pools are still open |
| `secrets` | `SecretsScopeInput \| false` | config-level `secrets` | Infisical scope(s) for the seeder |
| `beforeApps` | `boolean` | `true` | `false` runs the seed alongside apps (or alongside non-prerequisite apps when `afterApps` is set); readiness waits for both |

### External configs

A repository without a committed `dev.config.ts` can still run buncargo with zero files created inside the checkout. Config discovery checks, in order:

1. Explicit `--config <path>` (before or after the command) or `BUNCARGO_CONFIG=<path>` (fails clearly if the file is missing).
2. In-repo `dev.config.ts` / `dev.config.js` (always wins over `~/.buncargo/configs/`).
3. User-level config under `~/.buncargo/configs/` matched by the active checkout's Git remote (case-insensitive normalized): `github.com/<owner>/<repo>/dev.config.ts`, `github.com/<owner>/<repo>.ts`, `<owner>/<repo>/dev.config.ts`, or `<owner>/<repo>.ts` (and `.js` equivalents).

When loaded from outside the active checkout, `root` resolves from the active checkout (not the config file's directory), and per-checkout state (compose file, logs, restart requests, `last-command`, and `buncargo/firebase`'s generated `firebase.buncargo.json` and relative `persist` path) lives under `~/.buncargo/external/<checkout-hash>/` instead of `<root>/.buncargo/` (and is pruned by `buncargo gc` once the checkout is deleted). Both `defineDevConfig((ctx) => ({ ... }))` and default-exporting `(ctx) => defineDevConfig({ ... })` receive `{ root, configDir }` alongside the plain object form.

### `DevHooks` and `HookContext`

| Hook | When |
| --- | --- |
| `beforeMigrations` | After selected database readiness, before automatic Prisma and custom migrations |
| `afterContainersReady` | After early containers, dotenv sync, migrations, and generation; before seeding |
| `beforeServers` | Before app processes start |
| `afterServers` | After health waits succeed |
| `afterServersStop` | After supervised servers stop or `stop()` tears down apps (ephemeral file cleanup such as `firebase({ functionsEnv })`) |
| `beforeStop` | Before `stop()` |
| `onCapture` | An app printed a value one of its `captures` matched: `(event, ctx)` |

`HookContext`: `{ projectName, ports, urls, loopbackUrls, publicUrls, captured, exec, root, isCI, portOffset, portMode, env, extraPorts, localIp, signal, selectedApps, selectedServices, egressProxyUrl, egressEnv(app) }`; `env` (non-secret computed shared env) and `extraPorts` (allocated per-app extra ports) are evaluated lazily on access, `egressProxyUrl` is set while the run's egress proxy is up, and `egressEnv(app)` gives the proxy variables `app` gets, or `undefined` when the guard does not cover it. Migration and seed entries accept `requiredServices` to scope preparation; all listed services must be selected.

`exec(cmd, { app?, cwd?, verbose?, env?, throwOnError?, signal?, timeoutMs?, killGraceMs? })` accepts a shell command string or an argv array and returns `{ exitCode, stdout, stderr }`. See [checkout execution](#execute-with-the-checkout-environment).

### `StartOptions` / `StopOptions`

`start({ verbose, wait, startServers, productionBuild, seed, schema, claim, onlyApps, onlyServices, autoStartDocker, replaceStaleStacks, watchdog, signal, prepare, onPhase })` resolves to the apps' process IDs by app name (`DevServerPids<TApps>`), or `null` when it spawned none.

`seed` is `"auto"` (default: when `seed.check` says so, beside the apps with `seed.beforeApps: false`), `"force"` (before the apps, whatever `seed.check` says) or `"skip"`. `schema: "push"` runs `prisma db push` in place of `prisma migrate deploy` (Prisma 8: `db update` in place of `db migrate`), for a throwaway database; the other `migrations` and the hooks run as usual. `claim: { idleTimeoutMs }` is the hold the run claims its containers with, as `claimRun()` sets it.

`replaceStaleStacks` is `dev --replace-stale`: before the ports are allocated, it removes the containers and networks of stacks this checkout left under a project name it no longer uses and that hold this run's ports. That happens after `projectPrefix` changes: the old stack keeps running under the old name. Its volumes are kept. A stack with containers of another checkout, or one a live run still uses, is never touched. A checkout with two configs of different `projectPrefix` would see each other's stacks as stale; give each its own directory.

`onlyServices` starts those services (plus Compose dependencies) and no apps; it is what `buncargo run` and `buncargo ci` use.

`productionBuild` runs each app's `buildCommand` and `prodCommand` and gives the containers, migrations, seed and apps `NODE_ENV=production`. It defaults to `true` in CI when `start()` runs the servers and `false` otherwise, so `start({ startServers: false })` prepares for the development processes `startServers()` and `exec()` run. `buncargo dev` is always development.

`stop({ verbose, removeVolumes, force, signal })` stops this environment's apps, then its services. While another live run of the project in this checkout uses those services, they stay up for it and `stop()` only releases this environment's claim; `force: true` tears them down anyway.

`withServices(names, options, command)` starts those services for a command and releases them however it ends: the run is claimed before the first container, with `options.claim`'s hold, and `command` gets `{ seed }` (a forced seed's outcome). `options` takes `signal`, `verbose`, `wait`, `watchdog`, `onPhase`, `prepare` (`"containers"`, the default, or `"all"` for migrations and the seed), `seed`, `schema`, `claim` and `after` (`"release"`, or `{ stop: { removeVolumes } }` to tear the services down instead). `buncargo run`, `sql`, `prisma` and `ci` start their services this way.

```ts
await env.withServices(["postgres"], { claim: { idleTimeoutMs: 60_000 } }, async () => {
  await env.exec("bun test", { throwOnError: true });
});
```

### `CliOptions` (programmatic `runCli`)

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `args` | `string[]` | `process.argv.slice(2)` | CLI flags |
| `watchdog` | `boolean` | `true` | Start the watchdog that removes this run's containers once it is gone. The run claims its containers either way; `false` only skips starting the process. Tests set `false`. The idle hold comes from `options.autoShutdown`, `--keep-containers`, or `--watchdog-timeout`. |

## Health checks

| Type | Behavior |
| --- | --- |
| `pg_isready` | Postgres readiness |
| `redis-cli` | Redis `PING` |
| `http` | HTTP GET |
| `tcp` | Real TCP connect to the published port |
| function | Custom `(port) => Promise<boolean>` |
| `false` | Skip |

Raise `healthTimeout` on the service if a cold start can exceed 30s (ClickHouse often does).

Server app readiness uses `healthEndpoint` (HTTP). Set `healthEndpoint: false` for Metro/Expo. Workers are ready when spawned and alive; portless containers use runtime process state, and finite jobs require successful completion.

HTTP app health checks probe `http://localhost:<port>`, including when the app has a named HTTPS URL. This keeps readiness and reused-process detection independent of local certificate trust.

## Public tunnels

Mark targets with `expose: true`, then `bunx buncargo dev --expose` or `--expose=api,web`.
A tunnel lives as long as the run: `--migrate`, `--seed` and `--up-only` ignore
`--expose` (and `--takeover`) with a warning, since their tunnels would close as they exit.

`expose` only governs these public tunnels: remote sharing includes every selected app and service with a host port.

Tunnels open **after** wave-1 apps are healthy and **before** `needsPublicUrls` apps spawn, so Expo can read `EXPO_PACKAGER_PROXY_URL` at start. Public URLs are normalized (trailing slash stripped). Without `--expose` there is no second wave at all.

Reuse: if an exposed app is already healthy because another live run in this checkout serves it on the same port, the public URL that run publishes for it is inherited.

`--expose` still wins: `publicUrls` / `*_PUBLIC_URL` are the only public addresses. Named hosts are loopback-only.

Programmatic: `openPublicTunnels({ names?, waitForHealthy? })` then `buildAppEnvVars(name)`.

## Watchdog

Every run that owns containers claims them in `~/.buncargo/runs.json` before it starts them, and one watchdog per machine (`dist/core/watchdog-runner.js`, log in `~/.buncargo/watchdog.log`) sweeps every buncargo container against that registry every 30s. Runs started from a script with `dev.start()` get it too; pass `start({ watchdog: false })` to skip starting the process. A script's containers stay up after it exits (`options.autoShutdown` and the three-minute default belong to `buncargo dev`) unless it asks for a hold with `claimRun({ idleTimeoutMs })` before `start()`, or it reused the containers a `dev` run left in its idle hold, whose hold then still applies. The watchdog also stops [detached runs](#cli-reference) that sat idle for 2 hours or whose checkout was deleted. `buncargo ls` and `doctor` run the same sweep inline, so a killed watchdog is never the last line of defence. The sweep only removes a stack your own buncargo state names: a run in your `~/.buncargo/runs.json` or a port claim in your `~/.buncargo/offsets.json` for its project and checkout. Such a stack is removed when:

- **its checkout is gone**: the worktree was deleted and no live run holds the stack. A checkout this user cannot read (another user's home) is not gone
- **it is stopped and nobody owns it**: a daemon restart or `buncargo stop <service>` left it exited and the run has ended
- **its run exited cleanly** (Ctrl-C leaves a `released` marker) and the idle hold has passed: 3 minutes by default, so a quick restart reuses the containers rather than recreating them
- **its run crashed** (the PID is gone without releasing) and ~15s have passed since a sweep first noticed
- **a script reused it from a held run**: a `dev.start()` that asked for no hold reused containers a `dev` run had left in its idle hold. They come down that hold after the script ends, as they would have after the `dev` run
- **it outlived `runs.json` and sat idle**: a running stack known by its port claim with no `runs.json` entry whose checkout has had no claim use, buncargo command or proxied request for 2 hours (`DETACHED_IDLE_LIMIT_MS`); volumes are kept intact

Any other stack is left alone, however it looks: on a machine where several users share one Docker daemon, another user's stacks are listed too, and from your account their checkouts look unowned or deleted. `buncargo ls` and `doctor` mark each as not yours, with the command that removes it by hand (`docker compose -p <project> down`, or `container delete --force <ids>` for Apple container) if it really is orphaned, for example after `~/.buncargo` was wiped. Volumes stay either way. `dev --down --all` follows the same rule: it removes your stacks and lists the others with those commands.

The sweep acts only on evidence. Each project is swept under its lifecycle lock, rechecking claims just before teardown. An unreadable `runs.json` stops cleanup, a container runtime that does not answer is not evidence its containers are gone, and a process whose identity cannot be read counts as alive (signalling one needs a strict identity match).

Each `watchdog.log` line starts with the watchdog's buncargo version and pid (`[watchdog 13.0.0 pid 4242]`), and each removal names the run it was decided against: `Removed shop's containers (/work/shop, docker): owner gone for 16s; its run: session …, pid 4242, worktree feature, branch feature/login`. `ls`, `doctor` and `prune` report their removals the same way.

Every removal is recorded in `~/.buncargo/events.json` (the last 500, with the detached runs the watchdog stopped): stacks the sweep, `stop`, `dev --down` or `stop()` removed, and volumes `prune`, `gc` or the sweep's `BUNCARGO_PRUNE_DELETED_CHECKOUTS` settling removed. Each record says when, which project and checkout, why, the run it was decided against, and the command, pid, user and buncargo version that did it. When a run fails without its containers (`ci`'s command or seed, an app of a `dev` run exiting with an error, a library `startServers()` or `waitForServers()`), it prints who removed them since it claimed them, or, when nothing here recorded it, the time window and where to look: other users' `~/.buncargo/watchdog.log` and `docker events`. A library caller can ask the same with `explainMissingContainers()`.

A running stack with a live owner is never touched. `--keep-containers`, `options.autoShutdown: false` and the one-shot modes (`--up-only`, `--migrate`, `--seed`) set no idle hold, so their containers live as long as the checkout, even if the run crashed. `--watchdog-timeout=N` sets the hold in minutes. The watchdog exits when no container and no live run is left to watch, and any later `dev` starts it again. A run of a newer buncargo replaces a watchdog started by an older one, so one worktree on an old version does not sweep the others with old rules; an older buncargo leaves a newer watchdog alone.

On a machine on a [Tailscale](https://tailscale.com) network, the watchdog also lists the live runs at `http://<tailscale-ip>:48480/v1/runs`, on the Tailscale address only, so BuncargoBar on your other machines shows them. A run with no containers, `buncargo dev` or a `start()` that spawns apps, starts the watchdog too once its apps are up, so it is listed as well (`start({ watchdog: false })` skips it). Who can read it is up to your tailnet's access rules; the list includes connection strings with the dev database passwords. `BUNCARGO_TAILNET_DIRECTORY=0` turns it off, and keeps Vite apps on `127.0.0.1`.

A finished run keeps its registry entry until its containers are gone. That entry says they may still be reused, and for how long. `buncargo runs` and the menu bar filter it out; the sweep and `stop` see it, and `stop --all` removes its containers now. `dev --down`, `stop --all` and `stop()` remove the entry straight away, since they have just removed the containers.

**Volumes are never removed automatically.** A container costs nothing to recreate; a volume is the database. `buncargo prune` lists the volumes of checkouts whose directory was deleted, when no container, no run and no other checkout uses their project, and removes them only after you confirm. That includes the volumes of a deleted checkout's E2E and other suffixed stacks. A volume nothing on record ties to a deleted checkout stays, and so does an idle checkout's database. Before removing, it checks each volume again, so one a run or checkout took up since the listing is kept. `bunx buncargo doctor` says how many there are. A project's `ci` stacks and deleted worktrees are `buncargo prune --project`'s (below):

```bash
bunx buncargo prune --dry-run                  # List what would go
bunx buncargo prune --older-than=7d --dry-run  # Only checkouts deleted a week ago or longer
bunx buncargo prune                            # Review, then confirm
bunx buncargo prune --yes                      # For scripts that have already decided
bunx buncargo gc --dry-run                     # Preview orphaned stacks, deleted-checkout volumes, temp folders and stale claims
bunx buncargo gc --yes                         # Stop orphaned stacks, prune deleted-checkout volumes and drop stale claims (for cron)
bunx buncargo gc --idle=1h --json              # Custom idle threshold for unowned stacks, machine-readable JSON output
```

`--older-than` (on `prune`) counts from when buncargo first found the checkout gone (`m`, `h` or `d`). `buncargo gc` combines stopping orphaned stacks (deleted checkouts, expired holds, or unowned stacks idle past `--idle`, default `2h`), removing deleted checkouts' unused volumes (requiring confirmation or `--yes`), dropping stale port claims in `offsets.json` whose checkouts no longer exist and have no remaining runs, containers or volumes, and removing temp folders an integration keeps outside the checkout (the Firebase suite's `bcfb-<hash>` under the system temp dir, with its sockets, shims and `project` link) once every checkout that used one is deleted, no live run is rooted there and none of its sockets or pid files is in use. Those are disposable like containers, so they go without confirmation; `--dry-run` lists them, links inside are removed rather than followed, and only folders holding the owner marker (`.buncargo-owner.json`) a suite writes when it starts are known, found one level inside `tmpdir()`, `/tmp` and `/private/tmp` (ones older releases made stay) (`--json` prints `GcJson`, with `tempDirs`).

Volumes carry no buncargo labels on purpose: Compose compares a volume against the file and offers to *recreate* it when they differ, which hangs a non-interactive run and destroys the data. So prune cannot tell which checkout a volume came from, and says so rather than guessing. Volumes it cannot attribute to a project are counted and left alone.

A machine where worktrees come and go all day, such as a server agents work on, can opt in with `BUNCARGO_PRUNE_DELETED_CHECKOUTS=1`: the sweep then also removes the volumes of a checkout whose directory was deleted, once a pass at least 10 minutes after the first still finds it gone. It works for checkouts whose containers are already gone, and leaves the volumes whenever another checkout or a run still uses the same project name. A deleted checkout's E2E and other suffixed stacks go with it. A checkout your user cannot read never counts as deleted.

The watchdog also reports the volumes `buncargo prune --dry-run` would propose, in `~/.buncargo/watchdog.log`. It checks at most once an hour and writes only when that set changes, and it never removes anything. Only the runtimes that answered that pass are judged, each against its own containers.

The watchdog exits when nothing is left to watch, and the next `buncargo dev` starts one from its own checkout. A machine that wants a standing watchdog on a pinned release, rather than one that follows whichever worktree last ran, can run it as a systemd user service. Use `on-failure`, not `always`: the watchdog exits with status 0 when idle, and `always` would restart it every 30 seconds to find nothing to do.

```bash
mkdir -p ~/.buncargo-watchdog && cd ~/.buncargo-watchdog && bun add buncargo@<version>
```

```ini
# ~/.config/systemd/user/buncargo-watchdog.service
[Unit]
Description=buncargo watchdog (pinned release)

[Service]
ExecStart=%h/.bun/bin/bun %h/.buncargo-watchdog/node_modules/buncargo/dist/core/watchdog-runner.js
Restart=on-failure
RestartSec=30

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload && systemctl --user enable --now buncargo-watchdog
```

systemd's user manager reads `~/.config/environment.d/*.conf`, so the `BUNCARGO_*` settings there reach the service. A newer buncargo started from a worktree still replaces this watchdog, as it replaces any older one.

`buncargo prune --project` is the same, for one project: run it in any checkout, and it removes only that project's leftovers, by name. That is every checkout's `ci` stack, and every stack of a worktree whose directory was deleted (until `git worktree prune` forgets it). It takes their stopped containers, volumes and networks:

```bash
bunx buncargo prune --project --dry-run   # List this project's leftovers
bunx buncargo prune --project             # Review, then confirm
```

Each existing checkout's dev stack is kept, and so is any stack with a running container or a live run, and any stack with a container that buncargo did not start from one of this project's checkouts (its `buncargo.root` label). Nothing is forced, so Docker refuses whatever is in use, and if Git, Docker or the run registry cannot be read, nothing is removed. Docker only: Apple `container` records no Compose project on its volumes.

Closing the terminal sends `SIGHUP`; cleanup is awaited and idempotent.

## Troubleshooting

| Error | Cause | Fix |
| --- | --- | --- |
| `Docker is not running` | Daemon down and auto-start failed/disabled | Start OrbStack/Docker/Colima, or drop `--no-docker-autostart`. On Linux: `sudo systemctl start docker` |
| `Docker is running, but this user cannot open its socket` | User not in the `docker` group, or a process started before it was added | `sudo usermod -aG docker $USER`, then log in again or restart the service you run buncargo from |
| `port 5173 held by container gey-other-platform-1 (project gey-other)` | Foreign compose project owns the port | Stop the other env (`buncargo ls` / `dev --down --all`) or let allocation shift |
| `port … held by container shop-main-redis-1 (project shop-main), a stale stack of this checkout` | This checkout's stack from before its `projectPrefix` changed still runs under the old name | Run the `docker compose -p <old> down` the message names, or `dev --replace-stale`. Both keep the old stack's volumes |
| `port … held by process …` | Another process owns the port | Stop that process; own-repo orphans are killed automatically |
| `port … is held by an unidentified process` | A process this user cannot list (often a macOS service) holds it, checked again just before it is reported | Run `dev` again: allocation moves to a free block |
| `… listens on :8022, not its assigned :8021` | The app moved to the next port because its own was taken | Run `dev` again; set `strictPort` (Vite, Astro's `vite.server`) so it fails instead of moving |
| `--reset removes …'s volumes … Refusing without a terminal` | `--reset` / `--down --all` from a script or agent | Pass `--yes` if that is really meant |
| `prisma migrate reset drops the database … Refusing without a terminal` | `buncargo prisma migrate reset`, `db push --force-reset`/`--accept-data-loss` or Prisma 8's `db update --delete` from a script or agent | Pass `--yes` if that is really meant |
| `… Refusing while DATABASE_URL_DIRECT points at another server` | A destructive Prisma command while an inherited variable holds a Postgres URL on another host or port | Unset the variable, or add it to `prisma.urlEnvVar` |
| `… applied N migrations this checkout no longer has` (exit 4) | The database ran migrations a squash or rewrite removed from the chain | `buncargo dev --reset --yes` recreates the database and drops its data; ask first |
| `Dependencies are installed (no node_modules)` | Fresh worktree | Run the checkout's install command (`bun install`, `pnpm install`, …), or `buncargo setup --yes` |
| `This project's buncargo (package.json) is not installed` | `bunx buncargo` found a different buncargo than the project lists, the project's is not installed, and the checkout has no lockfile to install it from | Run the install command it names (`bun install`, `pnpm install`, …) |
| `<pm> install --frozen-lockfile failed in <dir>` | The checkout installed itself and its lockfile does not match `package.json`, a registry refused a package, or a postinstall script failed. `node_modules` may now be partly unlinked | Fix what the install printed, then run the checkout's install command until it succeeds |
| `` `<pm> install --frozen-lockfile` would fail: ${NAME} in <dir>/.npmrc is not set `` | The lockfile changed and the install needs a registry token that is not exported | Export the variable and run the command again, or start on the current `node_modules` with `BUNCARGO_SKIP_INSTALL=1` |
| `Worker "…" is already running` | Library startup encountered an owned worker | Reuse it through the CLI or use `dev --takeover` |
| `Apple container cannot verify finite job exit codes yet` | A job was selected with Apple | Use `--runtime=docker` |
| `already listening on port … but failed health check` | Port busy, `healthEndpoint` failed, and the server runs in another terminal of this checkout or is not from this checkout | `dev --takeover` replaces another run's server; otherwise free the port. A leftover no run owns and a `--detach` run's server are replaced without asking |
| `options.primaryApp "…" must match a configured app key` | Typo or removed app | Point it at a real `apps.<name>` |
| `Only one app may set interactive: true` | Two TTY owners | Keep one `interactive` or use `--attach` |
| `Watchdog did not start` | Missing `dist/core/watchdog-runner.js` | `bun run build` / reinstall the package |
| Disk full of old worktree volumes | Deleted checkouts, and `ci` runs from before their data moved to tmpfs, leave their databases behind | `buncargo prune --project --dry-run` for this project, `buncargo prune --dry-run` for every project; then without `--dry-run` |
| `.env.local has local edits and the file store changed too` | This checkout and another both changed a checkout file | `buncargo files merge .env.local` keeps both sides' keys (dotenv only); `files save` keeps yours, `files pull --force` takes the store's |
| `… would run under Compose project …, which … already uses` | Another checkout with the same project name exists: CI runners in same-named directories, or a config below a worktree's top level | Give one of them its own `projectPrefix` (see [Ports and isolation](#ports-and-isolation)) and start it once, or delete the checkout no longer used. If the other checkout's claim is from a config it no longer runs, `buncargo ports release --root <path>` (the error names the path) |
| `Could not allocate a free port block` | Every block is claimed by checkouts that are running or hold containers, or held by other processes | The error lists each holder. Stop one you no longer need (`buncargo stop --all --root <path>`) and `buncargo ports release --root <path>`, release idle claims (`buncargo ports release --idle=7d`), or `buncargo ports pin <offset>` with the offset it suggests |
| Named URL does not resolve / TLS warning | Daemon down or CA not trusted | `buncargo hosts status`, then `buncargo hosts install` or `doctor --fix` |
| `Docker Desktop is running (pid …) but its daemon is not answering` | Docker Desktop hung; quitting it can leave `com.docker.backend` alive | `buncargo doctor --fix`: once Docker Desktop has run past a cold start without answering, it asks (in a terminal) and force-restarts it, which stops every container on the machine and keeps volumes |
| A port `held by process … in …/.Trash/…` | A dev server of a deleted checkout | `buncargo doctor --fix` stops it |
| `postgres stopped (exit 0)` during a run | A service container went down under the run | The line says which buncargo command stopped it, if one did. Restart the run |
| `search keeps restarting (exit 1)` during a run, or `Service search keeps crashing while starting up` | The container exits and its restart policy brings it back, again and again | Read the container output the message shows (`docker logs <container>`), fix the service's config, then restart the run |
| `Could not stop …'s containers. Docker did not answer` | The daemon refused this user or did not answer, so the containers may still run | Check `docker version`; once it answers, stop again |
| `Tailscale URLs unavailable` with `BUNCARGO_HOSTS=tailscale` | Tailscale down or logged out, HTTPS Certificates off, or no permission to change Serve | `buncargo doctor` names which, and the fix |
| `Named-hosts service points at … which no longer exists` | The install ran from a `node_modules` that was since removed | `buncargo hosts install` to re-point it at the current CLI |
| `Named-hosts service is installed but did not answer on :443` | Daemon started and crashed | `tail /var/log/buncargo-hosts.log`, then `buncargo hosts install` |
| `… is still owned by root` | A `sudo` run wrote a file under `~/.buncargo` and could not hand it back | `sudo chown -R "$USER" ~/.buncargo` |
| `Named hosts need one-time setup` with no prompt | No TTY, so the password prompt was skipped | Run `buncargo hosts install` from a terminal |
| Safari cannot open `.localhost` | `/etc/hosts` missing the names | `buncargo hosts sync` (or leave auto-sync on; `BUNCARGO_SYNC_HOSTS=0` opts out) |
| `508 Loop Detected` | Vite (or similar) proxies `/api` without rewriting Host | Add `changeOrigin: true` to the dev-server proxy config |
| `ERR_CONTENT_DECODING_FAILED` on a named URL | Stale hostsd decoded gzip but kept `Content-Encoding` | `buncargo hosts install` to replace the daemon bundle |
| `Portless is serving :443` (or Caddy / nginx / Docker) | Another proxy owns HTTPS | Stop that process, or set `hosts: false` / `--no-hosts` |
| `ERR_SSL_PROTOCOL_ERROR` in the browser, `hosts status` healthy | Another server shares `:443` on `[::1]`, which browsers try first for `.localhost` | `buncargo hosts status` names it; stop it (`lsof -nP -iTCP:443`) or set `hosts: false` |

`doctor` also reports the machine's open-file table (`unlimited` where the kernel sets no limit) and, once it is half full, the processes holding the most descriptors: near the limit every tool fails with ENFILE, usually because of a process in another checkout.

`bunx buncargo doctor` checks the container runtime, named port owners, overlapping port claims, orphaned labeled containers, the volumes `buncargo prune` would reclaim, the tunnel registry, and the named-hosts daemon and service install. If the runtime this project selected is down, doctor starts it the same way `dev` would (Docker Desktop, OrbStack, Colima, or `container system start`) and only reports it when that fails or when running in CI. A config with no services (none of its own and none from an integration's stack) never needs the runtime, so `doctor`, `setup` and `status` leave it out. A port this checkout's live run serves is named as that run's app (`held by admin of the active run`); a process of this checkout that no live run started is a warning, and the next `dev` stops it. `doctor --fix` restarts a dead daemon, re-trusts the CA, reinstalls a stale service, remints an expired cert, drops stale routes, and resyncs `/etc/hosts`. The fixes that need a password are skipped without a TTY.

`doctor --profile=<name>` checks the environment that profile starts: its apps, its integrations with the profile's overrides (a `functions` profile that adds the Functions emulator, and with it the Node check), and its secrets scopes. An unknown profile exits 1 and names the profiles there are. Without `--profile`, doctor checks the default environment and also runs the integration checks of every profile that overrides `integrations`, showing each one whose outcome differs from the default's with the profile in its name (`Cloud Functions run on the Node they ask for (profile functions)`). A failure there is a warning, not an issue, since the default `dev` does not start that profile; `--profile` checks it in full and exits 1 on its issues. Infisical failures that share a cause print it once, followed by the scopes it refused.

## Programmatic API

A config imports `buncargo`; code that drives an environment imports `buncargo/api`.

`buncargo/api` also exports a type for each document the CLI prints with `--json`, so a script can type what it parses: `DetachedResultJson` (`dev --detach --json`), `RunsJson`, `StatusJson` (and `StartableAppJson`), `RestartJson`, `EnvJson`, `SecretsCheckJson` (`secrets check --json`), `FilesStatusJson` and `CheckPlanJson` (`check --list --json`).

```typescript
import { loadDevEnv } from "buncargo/api";
import type devConfig from "./dev.config";

const env = await loadDevEnv<typeof devConfig>();
console.log(env.ports.postgres, env.portOffset, env.portOffsetProvenance);
await env.start({ onlyApps: ["api"], autoStartDocker: false });
const webEnv = env.buildAppEnvVars("web");
await env.stop();
```

`start()` prepares the selected services and spawns, supervises and health-checks the selected apps, but it is not `buncargo dev`, and leaves out what the CLI adds around a run. It takes the same [`exclusive` leases](#exclusive-leases) as `dev`, but cannot ask or take one over: a lease another run holds leaves an `essential: false` app out, with a warning, and makes `start()` throw for an essential one. It does not activate named hosts, so `env.urls` stay `http://localhost:<port>`. It runs neither the fast `setupChecks` nor integration `preflight` steps such as the Shopify login, and it does not share apps and services with [remote recipients](#remote-services) (`BUNCARGO_CONNECT_TOKENS`). It records its apps and services in the run registry as `dev` does, so `buncargo ls`, `stop` and BuncargoBar show and stop them, and the entry goes when `stop()` stops the apps or the process exits; `restart`, `send` and `logs` reach only a `buncargo dev` run, because nothing in a script answers them and it writes no per-run logs, and only `dev` starts an app it left out. An app that never becomes ready fails the whole `start()` rather than being parked, and tunnels open only when you call `openPublicTunnels()`. Use `buncargo dev`, or `runCli` from a script, when you need any of these.

`env.buildEnvFingerprint("web")` is a digest of `buildAppEnvVars("web")` that is the same in every checkout and on every machine: it leaves out ports, IP addresses, the project name, the workspace id and the checkout root. Key a build cache on it to share one build between worktrees or CI runners. It is only correct when the build bakes in none of those values, so leave a URL with a port out of the build's env first.

`loadDevEnv()` imports the config at runtime, so pass your config type (`loadDevEnv<typeof devConfig>()`) to keep the `defineDevConfig` inference: `ports`, `urls`, `getEnvVar`, and `buildAppEnvVars` stay keyed to your actual services and apps. Without it you get the widened `AnyDevEnvironment` shape, where those keys are plain strings.

Repeated `loadDevEnv({ cwd })` calls keep the same environment object by default. For separate runs in one process, use `fresh: true`: the config module stays cached while ports, URLs, captures, owned processes, and the session ID belong to the new environment. Keep the returned reference for each project. `reload: true` re-imports the config entry, while its imported dependencies remain cached. Sessions share this checkout's service stack and allocation; use `withSuffix()` when you need isolated container stacks.

One environment rejects overlapping `start()`/`startServers()` calls and starts attempted during teardown; independent sessions may start concurrently. Calling `stop()` during startup cancels that startup and waits for its child cleanup before teardown. Stop requests run in order, so a later `stop({ removeVolumes: true })` retains its stronger teardown. Await `stop()` before reusing the environment.

```ts
import { loadDevEnv } from "buncargo/api";
import type config from "./dev.config";

const web = await loadDevEnv<typeof config>({ cwd: process.cwd(), fresh: true });
const api = await loadDevEnv<typeof config>({ cwd: process.cwd(), fresh: true });
const lifetime = new AbortController();
try {
  await Promise.all([
    web.start({ onlyApps: ["web"], productionBuild: false, signal: lifetime.signal }),
    api.start({ onlyApps: ["api"], productionBuild: false, signal: lifetime.signal }),
  ]);
} finally {
  lifetime.abort();
  // Each stop() waits for its session's apps to exit. Services another live
  // session still uses stay up for it, so the last stop() takes them down.
  await Promise.all([web.stop(), api.stop()]);
}
```

`stop()` stops the session's apps and waits for them. `releaseRun()` instead releases the run's claim to the idle hold, keeping the checkout's containers warm for the next run, and stops no app process.

The example is in `example/library-sessions`: run `bun example/library-sessions/run.ts` from this repository.

`createDevEnvironment(config)` constructs the same environment directly and infers from the supplied config. Construction reads the checkout's claimed port block, or computes a cold preview without runtime probes. Startup finalizes allocation and updates the ports/URLs objects in place; re-read them after startup instead of holding copied preview values.

Use `env.exec(["bun", "scripts/maintenance.ts"], { app: "api" })` to run a command without starting the lifecycle.

### Engine checks

`buncargo/engine-checks` exports three async helpers for architecture tests wired through `check.gates` (typically inside a `bun test` file). They cover the import-graph and TypeScript AST rules Biome cannot express, and require the optional peer dependency `typescript` (`^5.7.0 || ^6.0.0`, classic compiler API; TypeScript 7 is rejected with an actionable error). `typescript` is loaded lazily from the target repository root, and importing `buncargo` never loads `buncargo/engine-checks` or `typescript`.

```typescript
import {
	inspectImportGraph,
	scanEngineSources,
	verifyEngineFixtures,
} from "buncargo/engine-checks";

const graph = await inspectImportGraph({
	root: "packages/my-engine",
	entry: "src/contracts/index.ts",
});
// graph => { files, external, outside }

const mismatches = await verifyEngineFixtures(
	process.cwd(),
	"scripts/engine-fixtures",
	{
		brandOwners: { SafeHtml: ["scripts/engine-fixtures/owner.ts"] },
	},
);

const violations = await scanEngineSources(process.cwd(), {
	paths: ["packages/my-engine/src"],
	castAllowlist: [
		{ file: "packages/my-engine/src/bridge.ts", function: "assemble", reason: "correlated map lookup" },
	],
	brandOwners: {
		SafeHtml: ["packages/my-engine/src/output.ts"],
		Id: ["packages/my-engine/src/ids.ts"],
	},
});
```

- `inspectImportGraph({ root, entry, tsconfig? })`: walks every import reachable from `entry` (static imports, `import type`, re-exports, and dynamic `import()`) using classic TypeScript module resolution (`ts.preProcessFile` and `ts.resolveModuleName`) and returns sorted `{ files, external, outside }`. Files outside `root` (and outside `node_modules`) are recorded in `outside` without being entered.
- `scanEngineSources(root, config)`: scans TypeScript source files under `paths` for four rules (filterable via `rules`):
  - `no-unlisted-cast`: flags `as` assertions (excluding `as const`) and angle-bracket casts outside `castAllowlist` (matching repo-relative `file` and optional enclosing `function` name).
  - `no-default-switch`: flags `default:` clauses over closed unions with uncovered members in `noDefaultSwitchPaths` (defaults to `paths`); exhaustive `default:` branches (where every union member has a `case`) and open types such as `string` pass.
  - `capability-owner`: discovers types and interfaces annotated with `/** @capabilityOwner <path> */` (and flags unique-symbol-branded types missing `@capabilityOwner`) and rejects constructing, spreading, cloning (`structuredClone`), `Object.assign`-ing, or asserting them outside their owning modules.
  - `brand-owner`: rejects minting brands declared in `brandOwners` via `.brand<'Brand'>()`, type assertions (`as Brand`), or ID helpers (`asId`, `zId`, `createZId`, `parseId`, `safeParseId`) outside their owning modules.
- `verifyEngineFixtures(root, fixtureDir, config)`: runs `scanEngineSources` over `fixtureDir` and checks that every line annotated `// expect: <rule>` (comma-separated for multiple rules) fires and no unannotated line produces a violation, returning human-readable mismatch strings (`[]` when every rule matches).
