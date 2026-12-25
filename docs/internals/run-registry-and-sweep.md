# Run registry, sweep and BuncargoBar

User-facing behavior: [Watchdog](../reference.md#watchdog) and
[Run registry and the menu bar app](../reference.md#run-registry-and-the-menu-bar-app).

## One liveness record

`~/.buncargo/runs.json` (`src/core/run-registry.ts`) is the **only** record of which runs are live.
Everything that needs another checkout's endpoints reads it instead of loading that checkout's
config: `run`, `exec` and `env` (the active run's profile and ports), sibling lookups
(`core/sibling-lookup.ts`), cross-repo links (`core/links.ts`), the sweep and BuncargoBar.

- Several sessions in one root coexist. Every write addresses an entry by its required `sessionId`;
  entries without one are dropped on read. Updates are serialized, and terminal states never regress
  to ready. Read-only consumers filter live entries without writing; writers prune.
- The schema is one guard per entry type (`core/json-shape.ts`) with the TypeScript type inferred
  from it, so a field the type has cannot be missing from the guard.
- A file an older buncargo wrote reads as empty, strict readers included, and the next write
  replaces it, keeping its bytes in `runs.json.recovery-*`. Reading it as unreadable would fail every
  sweep, `ls` and `stop` after an upgrade until some run published.
- New fields are optional, and a new state is a field, never a new status value: older CLIs drop
  an entry with a status they do not know, and BuncargoBar shows it as `starting`. A service's `problem` and a run's
  `seed`/`seedPlanned` are fields for that reason.
- A publish reads `runs.json` once (`ListRegistry.update`) and prunes under the lock with
  `kill(pid, 0)` alone, because a start publishes a dozen times and must not fork `ps` each time. A
  reused pid keeps its entry until the sweep, which compares identities; the prune never drops an
  entry that might be live.
- Waiters (`dev --detach`, `start --wait`, `restart --wait`, `wait`) watch the state directory
  through `core/run-registry-watch.ts`. A fallback tick every `REGISTRY_FALLBACK_MS` takes
  precedence over queued writes. Its read covers those writes and asks liveness again, so even
  a busy registry exposes a run killed without writing. Between ticks only an identity or
  lifecycle change calls for a new liveness check.
- An app row's `milestones` belong to its current pid (a new pid starts the list over). `exit`
  records an exit nothing asked for; a new pid drops it, a `stopped` row never takes it, and
  `stop <app>` clears it, since its own signal reaches the run as an unasked exit. `extraPorts` and
  `stopDescendants` let `stop <app>` finish the job without the config. `tunnelUrl` marks the
  tunnel's `publicUrl`; a run reusing the app inherits only that.

## Lifecycle and hold

A run's state is two values. `lifecycle` is `live`, `released` (the owner exited on purpose) or
`lost` (the sweep found the owner gone), the last two with `at`. `hold` is how long its containers
outlive it: `checkout`, or `timed` with `ms` and `inherited`. Every reader, BuncargoBar included
(`Run.phase(alive:)`), turns lifecycle plus its own liveness reading into one phase with
`runPhase(entry, alive)`: released is never live, and lost is live again once the owner reads as
itself. Never define "finished" locally.

- `environment/run-claim.ts` publishes the entry *before* the first container exists, so the sweep
  never sees a fresh stack as unowned. The entry carries the hold, runtime, pinned binary, service
  endpoints and allow-listed `exports`. The library claims too, and `start()` ensures the watchdog
  right after claiming (`watchdog: false` opts out; the claim happens either way).
- Releasing sets `released` once (first release wins) and **keeps the entry until the containers are
  gone**; a run with no services is withdrawn instead. An explicit `stop()` *retires* instead,
  because it has just downed the containers: its own session goes, and so does each finished
  session of the project whose containers were all on the runtimes it downed (`heldOnlyOn`, which
  `stop` applies too). Retiring sessions held on another runtime would drop the only record of a
  stack still standing.
- While another live run of the project uses the services, `stop()` keeps them and releases
  instead (`environment/run-keep.ts`, also `stop`'s rule for a sibling session), so two runs sharing
  a project never remove each other's database.
- A library run with no hold asked for keeps its containers after it exits ("no hold" means "as long
  as the checkout"): a script that brings a stack up and ends is indistinguishable from a crash.
  `options.autoShutdown` is the CLI's, which passes its three-minute default explicitly.
- Exception: a claim that reuses a stack another run left in its hold inherits that run's timed
  hold (`holdToInherit`, `inherited: true`), applied from when the new run ends. The sweep decides
  from the newest entry only, so without this a one-second `start()` would pin a reused stack for
  its own, much longer hold. Newest means ended last, by the lifecycle's `at`, then `startedAt`
  (`newestLifecycleFirst`), never `updatedAt`, which every patch moves. Finished here uses
  `kill(pid, 0)`, so the start path forks no `ps`. `--keep-containers` (`idleTimeoutMs: false`)
  inherits nothing.

## Process identity

Liveness is forgiving where signalling is strict. A process whose identity cannot be read is
*alive* to `runLivenessAsync` and `ownersAliveSync` (the synchronous readers inside `getEnvVar`),
because reading a live run as dead lets the sweep tear its containers down. To
`matchesProcessIdentity` (before `stop` signals, and for worker ownership) it is *not a match*.

- Identities are compared across processes, so they must not depend on the reader's environment:
  `ps -o lstart` follows locale and time zone on macOS, so it is always asked in `LC_ALL=C`,
  `TZ=UTC`, and identities carry a `v2:` prefix.
- The batch asks `ps` only about pids that exist and reads its output whatever the exit status, so
  one rejected pid cannot void the batch.

## Writers

The claim (`publishRun`, in `run-claim.ts`) and the describe (`describeRun`, `core/run-publish.ts`)
both build entries with `buildRunEntryAsync`, so identity, worktree and the recorded CLI cannot drift
between `dev` and a library `start()`. They are two kinds of write onto the same session
(`claimedOver` and `describedOver` in `core/run-registry.ts`):

- The claim owns the lifecycle: selected services, their stacks (merged by name, so a re-claim
  selecting none keeps a held one), exactly one hold, and reopening a released entry, which takes the
  new `startedAt` (ranking and released claims date from it).
- The describe owns what the run serves and keeps everything else (`startedAt`, the hold, a release,
  captures, app process state, a service's `problem`). It adds services but never removes one, and
  never turns a `stopped` service `ready` (`nextServiceStatus`); only a claim brings one back.
  Replacing the entry whole would reopen released runs and erase the services a later release needs.
- An app-only run has no claim, so the describe writes its first entry; it is withdrawn when its
  apps stop, its start fails, or the next prune finds its process gone. `RunSource` is structural
  because `DevEnvironment`'s app keys appear in parameter and return positions, so a widened one is
  not a supertype.
- Every writer swallows its own failures: a run that could not write a status file is still a
  working dev environment.
- `runDevFlow` publishes *after* the takeover is decided; before that, `env.urls` may still hold
  the localhost fallback.
- The seed's state is queued with the app rows, so a seed's end never lands before its start; a claim
  reopening a finished entry drops `seed` and `seedPlanned` with the old run.
- `recordAppSpawn` stores the process identity with the pid, because `stop` refuses to signal an
  app without one.
- `core/cli-entry.ts` records buncargo's own CLI as the command BuncargoBar calls back;
  `process.argv[1]` is the user's script under a library `start()`.
- `preferredAppUrl` (`core/app-url.ts`) is the "open" rule; it is recorded as `openUrl` so
  BuncargoBar never re-derives it.

## Stop

`src/cli/commands/stop.ts` reads only the registry: no config load, no runtime unless a service is
the target, because BuncargoBar calls it from any checkout.

- Stopping one app must not end the run: `exitVerdict` treats a signalled exit (and `130`/`143`,
  what shell wrappers report) as a clean stop.
- Exit 3 means "refused: leave it running" and `help agents` tells agents exactly that, so nothing
  else may return it: bad arguments and failed stops are `1`, an unmatched target is `2`, a bare
  `stop` with nothing running is `0`. A run that ends between the read and the signal is not a
  refusal: `stop` rereads and takes down what it left.
- Stopping a whole run (or what a finished run left), and the sweep's teardown, withdraw the
  checkout's service routes (`withdrawStoppedRoutes`); routes carry no pid, so nothing else retires
  them.
- Services are `stop`ped, never `kill`ed, so a `restart:` policy cannot undo it. Stopping a whole run
  `down`s its containers (the run alone would only release them into the hold), but only on the
  runtimes the entry records, never by probing every runtime.
- `stop --all` also takes down what finished runs left, without asking. A live run of the same
  project keeps them, and a live run the person declined to stop keeps the whole checkout's.

## The sweep

`src/container-runtime/sweep.ts` is the one cleanup policy; `decideSweep` is pure.

- A stack nobody owns comes down when its checkout is gone, every container is stopped, its release
  is older than its hold, its owner has been gone longer than the grace, or it has no entry and its
  present checkout has been idle `DETACHED_IDLE_LIMIT_MS` (from the claim's `usedAt`, last command
  and last proxied request). A live owner keeps its stack before the checkout is looked at: a run
  between `start()` and `startServers()` is using it.
- "Stopped" is `keepsUnownedStack`: live in `isContainerLive`'s sense except `restarting`, so a
  crash-looping stack nobody owns comes down. `unknown` keeps a stack, since misreading a live
  database is the costly mistake.
- Only a stack this `HOME`'s state names is a candidate (`isKnownStack`: a `runs.json` entry or an
  `offsets.json` claim). Several users share one daemon, and another user's live stack has no entry
  here. Everything else is `foreign`: reported with `manualDownCommand`, never touched (`dev --down
  --all` follows the same rule). So a claim must outlive its stack: `settleDeletedCheckouts` keeps a
  deleted checkout's claim while a stack of it is still listed or no runtime answers.
- "Checkout gone" is `checkoutPresence` saying `deleted`, only on `ENOENT` or `ENOTDIR`. Any other
  error (`EACCES` on another user's home) is `unknown` and counts as present wherever a root decides
  what to remove or forget. Never use `existsSync` for this: it reads `EACCES` as missing, and a
  watchdog running as one user would tear down another user's stacks.
- The grace counts from a `lost` lifecycle's `at`, stamped the first time the sweep finds an owner
  gone, never from `updatedAt` (a quiet run may not write for hours). The sweep, and the owner's own
  publish, make it `live` again when the owner reads as itself, so one wrong reading is not
  permanent. `holdExpiry` is the one rule for when a finished run's containers come down (`ls`
  reads it too).
- `sweepOrphanedContainers` lists every runtime without probing (a failed `containers()` is the
  probe), reads the registry and liveness once, decides each stack under its project lock
  (`project-lock.ts`; busy is skipped, not failed), then retires entries whose containers are gone,
  the ones it just removed included, only when the runtime that held them answered: an empty listing
  from a down daemon means "cannot tell". So its `down` sets `runtimeRequired`: a daemon that went
  away after the listing fails the teardown instead of reading as nothing to stop.
- It throws before touching anything when the registry cannot be read: with no registry every stack
  looks unowned. It returns what it listed, what is left and what it retired, so `ls` and `doctor`
  never list or read again.
- A condemned stack is decided again from a fresh registry read under its lock, because a new run
  publishes its claim before it takes the lock to reuse those containers.
- `retireRuns` and `clearRunStacks` drop an entry only if its `startedAt` and `lifecycle` are
  unchanged since the pass read them: by session id alone, a library session that released and
  claimed again in between would lose its live entry. Integration stacks are decided by the
  checkout's newest entry (`runFor`), as containers are.
- Containers are found by label, so teardown needs no config, and the Docker backend passes `-f`
  only when the compose file still exists and never requires the checkout as `cwd`: a deleted
  worktree's stack must still come down. Only `removeVolumes` needs the model.
- `buncargo gc` (`container-runtime/gc.ts`) composes `decideSweep`, the volume decision
  (`volumeStateOf` and `decideVolume` in `container-runtime/prune.ts`) and `staleDeletedClaims`,
  then the temp folders below; it adds no rule of its own.

Running the sweep outside unit-test stubs needs both `HOME` and the container runtime isolated; see
AGENTS.md guardrail 1 and [testing](../testing.md). Docker Desktop finds its Compose plugin through
`HOME`, so a teardown that fails under a stray isolated `HOME` is luck, not safety; `stopContainers`
names that failure (`'compose' is not a docker command`) rather than passing it through.

### The events log

A container cannot be relabelled, and a removed one carries nothing, so who removed what is
recorded on our side: `core/removal-log.ts` writes `~/.buncargo/events.json` (newest
`EVENT_LOG_LIMIT`, rewritten whole under its file lock). Kinds: `containers` (the sweep, `stop`,
`dev --down --all`, the library's `stop()`), `volumes`, `services` (`buncargo stop <service>`) and
`run-stopped` (the watchdog's [detached-run limits](#detached-runs-that-end)).

- Every volume removal by name goes through `removeVolumesOf` (`container-runtime/prune.ts`):
  `prune`, `gc` and the sweep's opt-in settling all record there, and the architecture test rejects
  another caller. `dev --reset` is the exception: its Compose `down -v` (and Apple's equivalent)
  removes the checkout's own volumes on that explicit, confirmed request.
- Recording never throws: a removal that happened must not read as failed.
- Each actor carries its parent process's name, since BuncargoBar's Stop and a terminal both run
  `buncargo stop`.
- It is read only on failure paths, never before startup: `explainMissingContainers` reads it only
  when a selected container is missing. The log is per user, which is why "no record" points at
  other users' `watchdog.log` and `docker events` instead of guessing.

### The service watch

A run watches its own service containers (`container-runtime/service-watch.ts`, wired in
`environment/service-watch.ts`) from services-up until `stop()` or `releaseRun()`, which end it
first so the run's own teardown is never reported. It polls the one `containers()` listing; a poll
that throws changes nothing, an answered empty listing means every service was removed, and
`unknown` leaves the last report standing. A stopped, missing or unhealthy service gets an output
line with the removal record that explains it, and a `problem` on its entry, cleared on recovery.

It never restarts the service: whoever stopped it is unknown when the watch fires, and restarting
would hide the one signal and race them.

## The watchdog

One per machine (`core/watchdog-runner.ts`, started by `ensureWatchdog`). `core/watchdog-loop.ts`
logs and retries a pass that throws, and logs a repeated failure once. `ls` and `doctor` sweep
inline, so a dead watchdog is never the last line of defence. Each pass first removes ended runs'
Tailscale Serve entries ([named hosts](./named-hosts.md#tailscale-mode)).

- It serves live entries as a `runs.json` document on the Tailscale address
  (`core/tailnet-directory.ts`) to BuncargoBar on other machines, so registry compatibility holds
  across machines and versions. That is why a run without containers ensures the watchdog too, once
  its apps are up (`runDevFlow` from `onReady`; `start()` unless `watchdog: false`).
- It stays while any entry is live, but not for another user's stacks (`watchesNothing`). It exits
  once its state directory is confirmed gone, or once the process `BUNCARGO_WATCHDOG_PARENT` names
  has ended (the test preload sets it to `bun test`, so a watchdog a test started cannot outlive it
  and sweep with the real `docker`). A real watchdog never gets the variable.
- Whichever buncargo started it decides for every checkout, so `ensureWatchdog` replaces a runner
  whose recorded version is strictly older or missing; strictly, so two current versions never take
  turns and an older CLI leaves a newer runner alone. It signals only after a strict identity match,
  never a pid file without an identity or itself, waits for `.runner` with a bound, then SIGKILLs
  after the same match: JavaScript handles SIGTERM only between calls, so a runner stuck in a hung
  synchronous `docker` would never exit. The replacement runs inside the `.spawn` hold without
  deadlocking: the old runner exits on SIGTERM without taking `.spawn`, and one already waiting for
  `.spawn` in `exitUnlessClaimed` is killed while it waits. An exiting runner can still match
  its pid file after the kernel releases its lock. Startup waits for a live owner with a current
  or newer version. A test stand-in's pid file must record the current version.
- On Linux it starts in a systemd user scope of its own (`process/user-scope.ts`;
  `BUNCARGO_SYSTEMD_SCOPE=0` turns it off), like `dev --detach` and the sharing coordinator: an agent
  harness running as a `systemctl --user` service kills its whole cgroup on restart.
  `systemd-run --scope` execs in place, so the recorded pid is unchanged.
- Two locks, both needed: the runner holds `.runner` for life (the "is one running?" answer a
  `kill -9` cannot fake), and a spawner holds `.spawn` across spawn-and-confirm so two `dev` runs
  cannot each launch one. One lock deadlocks: the spawner would hold the lock its child must take.
- To exit, the runner takes `.spawn` (`exitUnlessClaimed`): a run may have claimed after its last
  pass and seen this runner, so it removes its pid file, rereads the registry, and either keeps
  watching or exits still holding `.spawn`, released after `.runner`. A session it did not see
  (`claimedSincePass`) keeps it even if already finished, since its containers still need sweeping.
  It never waits on `.spawn` at start, and a spawner only try-acquires `.runner`.

## Detached runs that end

Nothing that started a `dev --detach` run can end it, so the watchdog does (`core/run-limits.ts`,
before each sweep; `decideRunLimit` is pure). Only a live entry marked `detached` is a candidate,
and not while a live terminal run shares its checkout (it may serve from the detached run's apps on
`localhost`, out of the proxy's sight). Stopping is `terminateRun`: SIGTERM to the run's group after
an identity match, so the run tears itself down and releases into the hold. Nothing here removes a
container or volume.

- A checkout confirmed deleted on two passes `DELETED_CHECKOUT_SETTLE_MS` apart stops its run,
  `--keep` or not. The first sighting lives in memory, so a replaced watchdog waits one more period.
- The idle limit (`idleLimitMs`, absent with `--keep` or Tailscale mode, whose traffic never reaches
  the proxy) counts from the latest of: the run's start, the last proxied request to its checkout,
  the last buncargo command in it, and the last pass that saw an established connection on an app
  port (`readConnectionActivity`). An entry without `idleLimitMs` is never stopped for idling. A run
  is `unknown`, never stopped, when neither requests nor connections can be read.
- Requests: the hosts daemon counts route lookups per checkout and merges them into
  `~/.buncargo/proxy-activity.json` at most once a minute (`hosts/proxy-activity.ts`), rewriting it
  every five minutes as a heartbeat; a missing or stale file means no daemon counts requests.
- Commands: `bin.ts` touches `<root>/.buncargo/last-command` (`run-activity.ts`, root by
  `resolveConfigLocation`) with one `utimes`, no fork or lock, since every command pays it.
  `childProcessEnv` drops `BUNCARGO_DETACHED`, so a `buncargo dev` an app starts is not detached.
- Each stop is recorded as `run-stopped` because the entry is gone soon after; `recentRunStops` is
  what `stop` and `ls` print.

## Checkout temp folders

An integration may keep a per-checkout folder outside the checkout (Firebase's `bcfb-<hash>`).
`gc` loads no config, so the folder says whose it is: an owner marker `.buncargo-owner.json`
(`{ owner, roots, pidFiles? }`, `markCheckoutTempDir`, written only when missing or not listing the
root). There is no central registry and no lock: removing the folder is forgetting it. A folder made
without a start (`buncargo env` writes Firebase's shims) has no marker and stays (accepted: a few
small files).

`gc` (`finishGc`, on every path, so a machine with no runtime still sheds them) scans one level of
the temp parents (`findCheckoutTempDirs`; `BUNCARGO_TEMP_PARENTS` replaces the list, which the test
preload points at an empty folder).

- Anyone can write into `/tmp`: only a directory this user owns, holding a marker that is a small
  regular file of this user's, is read.
- `cleanCheckoutTempDirs` removes a folder only when every root is confirmed deleted, no live run of
  those roots is on record, and `tempDirInUse` finds no live pid file and no accepting top-level socket
  (firebase-tools writes no pid in its hub locator, so the worker sockets are the signal). An
  unreadable `runs.json` keeps every folder and fails `gc`.
- Removal is `rm -r` (unlinks links rather than following them; the `project` link points at the
  checkout) and refuses short paths, paths not directly in a scanned parent, a served root, the home
  or state directory, or anything this user does not own.
- The sweep does not remove them: nothing in them is worth a watchdog pass.

## Volumes

Containers are disposable; a volume is the database. Volume removal is deliberately not automatic,
and needs positive evidence. `decideVolume` (`volume-decision.ts`, pure) is the one owner of the
rule, used by `prune`, `gc`, the orphan report, `doctor` and the sweep's settling: it proposes a
volume only when an `offsets.json` claim names its Compose project, every checkout claiming that
project is confirmed deleted, and no container or entry names it. Absence never counts as orphaned:
after `dev --down` an idle checkout's claim is the only thing saying its volume is still its
database. A suffixed claim (`ci`, E2E) of an existing checkout keeps its volume too.

- The claim outlives the port block (a claim that gave up its block stays), and the sweep drops a
  deleted checkout's claim only once nothing of its project is left to propose.
- Deletion needs two confirmed sightings `DELETED_CHECKOUT_SETTLE_MS` apart (`deletedSeenAt`,
  stamped on the claim under the claims lock and cleared if the checkout returns), so an unmounted
  disk or a recreated worktree costs nothing. Containers still come down on the first sighting.
- After confirmation `prune` decides each project again under its lifecycle lock from fresh
  inventories and removes only what was listed.
- Every read-modify-write of `offsets.json` is strict: missing is empty, and an unparsable file or
  another `version` throws `StateFileUnreadableError` and is left alone, because several buncargo
  versions share it and a lenient write would replace every other claim.
- Buncargo attaches **no labels to volumes**: Compose compares them against the file and prompts to
  recreate ("data will be lost"), which hangs non-interactive runs. So a volume's checkout is only
  known through claims; anonymous (64-hex) volumes are never ours, and anything unattributable is
  counted and left alone.
- Opt-in per machine, `BUNCARGO_PRUNE_DELETED_CHECKOUTS=1` makes the sweep remove what
  `decideVolume` proposes for deleted checkouts (`settleDeletedCheckouts`), working from claims
  because a deleted worktree's containers are usually long gone. A run on record or a standing
  container defers to the next pass; a runtime that does not answer defers everything.
- The watchdog reports (hourly at most, only when the set changes) what `prune` would propose
  (`orphan-report.ts`), judging only runtimes that answered; `doctor` counts them. Neither removes.
  `buncargo ci` keeps service data on tmpfs, so it leaves no volume.
- `prune --project` (`project-prune.ts`) knows the project's stacks exactly from Git's worktree list
  (`checkoutProjectNames`, deleted worktrees and pre-12 naming included). Never a prefix match: a
  renamed worktree's dev stack can look like another's ci stack, and projects can share a prefix. A
  container keeps its whole stack unless its recorded `buncargo.root` is the root the stack's name
  belongs to (not resolved through links). A root below the repository's top level gets no worktree
  name (`getWorktreeName` reads the root's own `.git`), so such checkouts share one dev and one ci
  name. A failed inventory aborts rather than reading as empty. Each stack is decided again under its
  lifecycle lock from fresh Git, runtime and registry inventories, only what was listed is removed,
  and a refused container keeps the rest of its stack. Docker only: Apple records no Compose project
  on volumes.

## BuncargoBar

`menubar/` is the macOS menu bar app (SwiftPM, no Xcode project), released on its own `bar-v*` tags,
not in the npm package. See [its README](../../menubar/README.md) for building and layout.

- It is a **reader** of `runs.json`. Its only mutations are CLI calls through the program the entry
  records (`cli`), so a worktree on another version acts with its own build: `stop … --force`
  (reading `STOP_EXIT`: 0 stopped, 2 not found, 3 refused), `expo sim <app>`, and `run <task>`
  (without `--root`/`--run`; the working directory picks the checkout). It also runs
  `connect status|token|revoke|disconnect|tcp … --json` through the local CLI from `bar.json` or
  `connect-coordinator.json` (else `buncargo` on `PATH`; remote metadata never picks it), and `tailscale status --json`, and creates
  `~/.buncargo` if it is missing. It never signals a process or talks to a container runtime.
- Version: `< 2` reads as no runs, `> 2` is an error naming the newer version
  (`RunRegistry.supportedVersion`). It decodes each run on its own, drops one it cannot read, and
  reads an unknown status as `starting`, so a newer CLI's field or status costs one row at most.
- Liveness follows the CLI's rule: `ProcessIdentity` encodes the `sysctl` start time exactly as
  `process-identity.ts` does, pinned by `RunRegistryTests`; an unreadable identity keeps the row
  unless the run is `lost`. A pid alone would show a crashed run whose Stop takes down held
  containers.
- `menubar/fixtures/runs.v2.json` and `runs.v2.lossy.json` are the contract, read by
  `src/core/run-registry.fixture-keys.test.ts`, `RunRegistryTests` and `menubar/scripts/smoke-test.sh`.
- `RunRegistry.stateDirectory` reads `HOME` first; otherwise the smoke test reads the developer's
  real registry.
- `src/core/menubar.ts` is the only updater (download with checksum, install, update, uninstall);
  the app has no checker, so two updaters never race on one bundle. `fetchLatestBarRelease`
  filters releases by the `bar-v` prefix, since `releases/latest` is usually a CLI tag.
