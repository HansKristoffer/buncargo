# Container runtimes

Three layers, kept apart:

- `src/docker-compose/` generates the Compose artifact and the built-in presets. No runtime calls.
- `src/container-runtime/` is the runtime-neutral seam and the one import for everything outside
  the two backends. The sweep and volume pruning live here too; see
  [run registry and sweep](./run-registry-and-sweep.md).
- `src/docker/` and `src/apple-container/` are the backends.

Every removal of a volume by name (`prune`, `gc`, the sweep's opt-in settling) goes through
`removeVolumesOf` in `prune.ts`, the only caller of the adapter's `removeVolumes`, so each one is
recorded in `~/.buncargo/events.json`.

## Compose generation

- `interpolate.ts` (Compose's own `${VAR}` substitution, and the fingerprints built on it) lives
  here, not in a backend: `docker compose` interpolates the file itself and the Apple backend must
  reproduce exactly that. `BUNCARGO_LABELS` names the labels the model writes and both backends read.
- `computeDevIdentity` leaves the worktree name out of the project name when the directory already
  carries it.
- `serviceFingerprint` (the `buncargo.service-hash` label) governs reuse per service, independent
  of the selected subset. It includes effective interpolation, user labels and referenced
  definitions, and excludes only its own hash metadata. Inputs it cannot verify must reconcile.
- `buildComposeModel` takes the *resolved* runtime, not the configured one (`docker.runtime` may
  still say `"auto"`), for the few places the runtimes genuinely differ. Postgres on Apple sets
  `PGDATA` to a subdirectory, because Apple's named volumes are formatted block devices with a
  `lost+found` that `initdb` refuses. On Docker, Postgres 16/17 keep the root mount so existing
  databases stay visible; 18+ (whose upstream `VOLUME` moved) set `PGDATA` to
  `/var/lib/postgresql/data/pgdata` unless the user set it. Never branch a preset on runtime for
  anything cosmetic.

## The seam

- `ContainerUpRequest` carries both `composeFile` and `model`: one artifact seen two ways (Docker
  hands over the file, Apple walks the model). Deriving the model per backend would let them drift.
- Precedence (`resolve.ts`): `--runtime`, `BUNCARGO_CONTAINER_RUNTIME`, `config.docker.runtime`,
  `"docker"`. An explicit choice is returned even when its daemon is down, so the failure is that
  runtime's own remediation, never a silent switch to the other runtime's (different, possibly
  empty) volumes. `"auto"` asks whether Apple is *installed*, not running: its system service is
  down after every reboot until something starts it.
- One `binary` override serves two backends, so it means nothing until a runtime is chosen: under
  `"auto"` `resolveContainerRuntimeBinary` returns nothing, validation rejects the pairing, and
  `availableContainerRuntimes` applies the path only to the runtime named beside it. Otherwise a
  probe for Apple's `container` would execute whatever `docker` was pinned to.
- `containerRuntimeForEnv()` rebuilds an adapter from a finished `DevEnvironment`; name and binary
  travel together, or `status`, `doctor` and prisma silently drop a configured `docker.binary`.
- `ExecInServiceRequest.command` is argv, never a shell line, so the backends cannot disagree about
  quoting or which shell runs a probe.
- `availability()` tells `down` (stopped daemon/service, nothing installed) from `unreachable` (a
  socket this user may not open, a probe timeout, anything unclassified). Only `down` means no
  container runs: an unreachable runtime may hold every container a checkout has, so claim states
  still list it and a teardown fails rather than report nothing to stop. Docker reads `down` only
  off its own "cannot connect". It stays an adapter member because the difference cannot be read
  off a failed listing.
- `down` against a stopped runtime is a successful no-op. Each backend reads that off its own failed
  teardown or listing and only then probes, so a normal teardown spawns nothing extra.
  `removeVolumes` is the exception and fails, naming how to start the runtime: a `dev --reset` that
  reports success over volumes it never removed is a reset that did not happen. Docker's `down`
  resolves the compose file from the checkout, never the caller's cwd; without one it removes
  volumes by Compose's project label and fails naming any it kept.
- What a backend cannot do is said in its one `capabilities` object and nowhere else: not by an
  absent member, a name check, an ignored option or a missing field.
- Machine-wide readers (`ls`, `doctor`, `gc`, `dev --down --all`, the sweep) have no config in
  scope, so they ask every runtime through `readRuntimes` (`containers.ts`), which returns failed
  runtimes apart from answered ones: silence is never read as empty. The sweep skips a failed
  runtime; claim states and volume inventories refuse.
- `runtime-cli.ts` runs both backends' binaries as argv with one result (`ok`, `exit`, `notFound`,
  `timedOut`). A synchronous probe that was signalled or ended without a status reads as timed out,
  never as an answer.
- Assigned ports (what `buncargo ci` asks for) render bindings as `127.0.0.1::5432` and read the
  host port back from a listing `ensureServicesRunning` makes after `up` only for them; the context
  keeps it over a later allocation. The claimed block is still allocated, because apps need it.
  Apple's `--publish` needs a host port, so `capabilities.assignedHostPorts` is false there.

## Listing, readiness and reuse

- `containers(signal, project)` is each backend's one listing of its containers into
  `RuntimeContainer` records. Service states, port owners, the inventory, a service's diagnosis and
  Apple's tcp probe are projections of it (`container-runtime/containers.ts`), so Docker has one
  `docker ps` format and one parser. Under the lock a start lists once, warm or cold; only a failed
  listing calls `ensureRunning`, because a listing that answers proves the daemon is up. Nothing is
  listed after `up`: a container that just started reports no health, so its service is probed
  either way.
- Whoever only wants its own project says so (the start, readiness, the watch), because Docker's time
  grows with every container it lists: 0.7 s for 31 of them on a busy machine. It is a lower bound:
  Apple lists everything, so a reader still filters. What another project holds takes a full listing,
  and a start asks for one only once a port is not its own.
- One project's listing goes over the Engine's own socket (`docker/engine.ts`), the one the `docker`
  command would use: 10 ms, where starting that command takes 0.2 s. The answer is put into the
  `docker ps` format and read by the same parser. Behind any other transport (a pinned binary, a
  remote host or context) Docker lists everything: a port taken there can bind here, so only the full
  listing shows who holds it.
- `docker-proxy` runs as root, so on Linux a port another project's container holds has no visible
  owner. A check that has not listed every container must bind it (`withBindProbe`) to know that it
  has to look. Not binding is no verdict: `assertServicePortsClaimable` refuses only for a holder the
  full reading names, since a listener on another address leaves a service's port usable.
- No listing is kept for a later question. Asking before the config is loaded saves the wait, but an
  answer from before a `down` or a `docker rm` starts an app without its database.
- The synchronous port-owner lookups (`core/process/port-owner.ts`) ask Docker alone, through
  `docker/port-lookup.ts`, because the port has no blocking listing.
- `container-state.ts` is the one reading of both runtimes' state words. Paused and restarting are
  *live* (they hold ports and their stack, so prune, the sweep, `ls`, claim states and the
  allocator count them) but not *serving* (reuse, readiness and the watch require `running`). A
  word neither runtime has shown us is `unknown`: live, never stopped, so Apple's `down` still stops
  it gracefully before `delete --force`.
- Readiness is a pure `readinessPlan` per service and one poll loop with exponential backoff
  (20 ms → 200 ms). A job or portless service is decided by container state each tick; a probed one
  reads state every eighth tick, so a dead container fails quickly, not after the timeout.
  `startupVerdict` aborts on a stopped container or one seen restarting on two readings in a row (a
  preset's restart policy would otherwise keep a crash loop up until the timeout), matched
  positively so an unseen state keeps polling. Logs (`diagnoseService`) are fetched once, when the
  wait fails, never per reading. `waitForAllServices` shares a listing only while it is in flight.
  Each `readServiceContainer` call keeps its own deadline. The group cancels the listing on
  shutdown or failure, and calls adapter methods on the original instance. Apple drops
  `restart`, so only Docker loops.
- When `capabilities.hostPortProbe` is true, `pg_isready` and `redis-cli` speak the Postgres v3
  `StartupMessage` (rejecting SQLSTATE `57P01`/`57P02`/`57P03`) and Redis RESP `PING` (`+PONG` or
  `-NOAUTH`) wire protocols directly over `127.0.0.1:<port>` with zero subprocesses; backends
  without trustworthy host-port probes fall back to `runtime.exec`.
- `tcp` probes hit the published host port unless `capabilities.hostPortProbe` is false: Apple's
  port forwarder accepts and holds a host connection whether or not anything listens inside, so a
  host connect passes the moment the VM boots. There it connects to the container's own address and
  target port. `http` needs no help, since the forwarder resets once the request is written.
- `ensureServicesRunning` skips `up` only when each selected service runs with a matching
  fingerprint and every relevant input is proven unchanged. Every adapter call that talks to the
  daemon is async and cancellable.

## Docker backend

- `binary.ts` is the one place the `docker` name is spelled, so `docker.binary` reaches every
  command builder.
- Readiness probes use direct `docker exec` against the container resolved by Compose
  project/service/replica labels, never `docker compose exec`: Compose's startup can exceed the
  two-second probe budget while Postgres is healthy, timing out a new worktree. Lookup and exec
  share one deadline; never cache the container id across polls or guess it from a name.
- Presets probe through `start_interval`: a healthcheck starts a process in the container for as
  long as it lives, so the fast pace is for startup only. Compose refuses the whole `up` when the
  engine's API is below 1.44, so `start-interval.ts` asks for it (over the socket where it can, only
  when `up` runs) and hands Compose a copy of the file without the key. The generated file and the
  service hash stay the same on every engine.
- `preflight.ts` auto-starts Docker where it can. The plain Linux engine has no start command
  (buncargo never runs `sudo`); a VM without a service manager names its own in
  `docker.startCommand`, used only where no built-in applies and only from the dev start, not from
  `setup` or `doctor --fix`.
- Docker Desktop can hang with `com.docker.backend` alive and the socket silent; `open -a Docker`
  and a quit request do nothing. Desktop's processes are listed only after the daemon failed, so
  "running but not answering" reads apart from "not running". Only `doctor --fix`
  (`forceRestartUnresponsive`) acts on it, after the full wait and only when the newest Desktop
  process is older than a cold start (killing a starting one hard-stops every checkout's containers).
  It asks in a terminal, sends SIGTERM before SIGKILL, and signals only the pids it listed.

## Apple container backend

For macOS 26+ on Apple silicon. Apple has said Docker CLI/Compose compatibility is not a goal, so
the backend translates the generated model into per-container commands.

- `run-plan.ts` is a **pure** `ComposeDocument` → argv translation and carries most of the tests.
  It performs Compose's interpolation itself (the model writes `${POSTGRES_PORT:-5432}`, which
  Apple's CLI does not expand), in one pass so `$$` stays an escape. It keeps Compose's colon
  distinction (`${VAR:-d}` replaces empty, `${VAR-d}` keeps it; `:?`/`?` fail with the author's
  message), and refuses a `$` form it does not understand (`findUninterpolable`) rather than pass it
  on as text.
- `SILENTLY_DROPPED_KEYS` (`healthcheck`, `depends_on`, `restart`) are what every preset emits; a
  warning on them would fire every run and teach people to ignore the one that matters. Every other
  unsupported key a user wrote is reported, `container_name` included: the container is always
  `<project>-<service>` so exec, reuse and teardown agree on one name.
- Each runtime's container name for a service is `serviceContainerName`
  (`container-runtime/container-name.ts`): Apple's `containerNameFor` (sanitized, capped at 63
  characters), and Compose's `<project>-<service>-1` (or the service's `container_name`,
  interpolated with `COMPOSE_PROJECT_NAME` and the environment) on Docker.
  The run registry's `container.name` is it, so `status` names a container `docker exec` finds.
- `--entrypoint` takes one command, so Compose's list form splits: head to the flag, tail ahead of
  `command`. `command` and `entrypoint` strings split into words through `splitCommandLine`
  (`src/core/shell-quote.ts`), which honors quotes; an unsplit string is one long argument (the
  typesense preset prints its usage and exits).
- `ports`, `volumes` and `environment` are read only in the short forms `DockerComposeServiceRaw`
  types; widen the type before translating long forms. The list form of `labels` is normalized like
  the map form, because it carries buncargo's own labels; dropping it leaves a container `down`,
  `ls` and the sweep cannot find.
- Container names are capped at 63 characters (Apple's limit), ending in a hash of the full name.
  Volume names are never shortened: renaming one would hide its data.
- Each container's `buncargo.service-hash` is the plan's fingerprint, the same one
  `ensureServicesRunning` compares, so `up` starts a matching container instead of throwing away a
  warm volume. A second hash that disagrees recreates containers nothing changed.
- New named volumes are created at 256G: Apple formats each as a sparse ext4 image, and its 512G
  default takes over twice as long, paid by every new checkout's database. The CLI cannot grow one.
- The apiserver serializes VM creation and volume formatting; do not parallelize `up` for speed.
- A verbose `up` pulls a missing image itself, streamed and for one platform, before `run`, whose
  own pull is silent for minutes and `image pull` without a platform fetches all of them.
- Recreating a running container stops it before `delete --force` (which kills). `run` is retried
  once when Apple reports the container it is creating as not found, a transient after a delete of
  the same name.
- `status.ts` reads `container ls --all --format json` once and every reader filters client-side
  (Apple's `ls` has no `--filter`). The JSON shape moves between releases, so fields are read
  defensively; output that is not JSON is no listing, never an empty one.
- `preflight.ts` starts the service via `container system start` without
  `--enable-kernel-install`: with it a first run installs a kernel unasked; without it the command
  prompts and would hang a non-interactive spawn, so that stop is reported as the missing kernel
  with the command to run once in a terminal. In CI a stopped service is waited for, never started.
