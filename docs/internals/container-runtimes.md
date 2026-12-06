# Container runtimes

Three layers, kept apart:

- `src/docker-compose/` generates the Compose artifact (model building, YAML serialization,
  generated-file logic) and the built-in presets in `services/`. No runtime calls.
- `src/container-runtime/` is the runtime-neutral seam and the canonical import for everything
  outside the two backends.
- `src/docker/` and `src/apple-container/` are the backends.

The sweep and volume pruning live in `container-runtime/` too; see
[run registry and sweep](./run-registry-and-sweep.md). Every removal of a volume by name (`prune`,
`gc`, the sweep's opt-in settling) goes through `removeVolumesOf` in `prune.ts`, the only caller
of the adapter's `removeVolumes`, which records it in the removal log; `removeListedVolumes`
is the confirmed-listing path `prune` and `gc` share (lock, decide again, remove).

## Compose generation

- `interpolate.ts` is Compose's own `${VAR}` substitution and the fingerprints built on it. It
  lives here rather than with one backend because it is Compose semantics: `docker compose`
  interpolates the file itself and the Apple backend has to reproduce it, so a second copy would be
  a second thing to keep in step. `BUNCARGO_LABELS` beside it names the labels the model writes
  and both backends read back.
- `computeDevIdentity` leaves the worktree name out of the project name when the directory already
  carries it.
- `serviceFingerprint` and `buncargo.service-hash` govern reuse per service, independent of
  selected subsets. Include effective interpolation, user labels and referenced definitions;
  exclude only self-referential hash metadata. Unverifiable external inputs must reconcile.
- `buildComposeModel` takes the *resolved* `ContainerRuntimeName`, not the configured selection,
  because `docker.runtime` may still say `"auto"` at that point. It exists for the few places the
  runtimes genuinely differ: the postgres preset sets `PGDATA` to a subdirectory on Apple, whose
  named volumes are formatted block devices carrying a `lost+found` that `initdb` refuses. On
  Docker, Postgres 16/17 volumes keep the root mount so existing databases stay visible, while
  Postgres 18+ images (whose upstream `VOLUME` moved to `/var/lib/postgresql`) also set `PGDATA`
  to `/var/lib/postgresql/data/pgdata` unless the user set `PGDATA` explicitly. A preset that
  branches on runtime for anything cosmetic is not worth the ambiguity it adds to the generated
  model.

## The seam

- `types.ts` is the `ContainerRuntimeAdapter` port. `ContainerUpRequest` carries both
  `composeFile` and `model` because they are one artifact seen two ways: Docker hands the file to
  `docker compose`, Apple walks the model. Deriving the model separately per backend would let the
  two drift.
- `resolve.ts` is the precedence: `--runtime`, then `BUNCARGO_CONTAINER_RUNTIME`, then
  `config.docker.runtime`, then `"docker"`. An explicit choice is returned even when its daemon is
  down, so the failure surfaces as that runtime's own remediation instead of a silent switch to the
  other one. The two keep their volumes in different places. For the same reason `"auto"` asks
  whether Apple is *installed*, not whether it is running: its system service is down after every
  reboot until something starts it, and a running-check sent those runs to Docker's empty volumes.
- There is one `binary` override for two backends, so it only means anything once a runtime is
  chosen: `resolveContainerRuntimeBinary` returns nothing under `"auto"`, config validation rejects
  the pairing outright, and `availableContainerRuntimes` applies the path only to the runtime named
  alongside it. Otherwise probing for Apple's `container` would mean executing whatever `docker`
  was pinned to, and reporting the wrong one down.
- `containerRuntimeForEnv()` is how a caller holding a finished `DevEnvironment` rebuilds its
  adapter. The runtime name and the resolved binary have to travel together; going through the name
  alone would silently drop a configured `docker.binary` in `status`, `doctor` and prisma.
- `ExecInServiceRequest.command` is argv, not a shell command line, so neither backend has to quote
  it and the two cannot disagree about which shell runs a probe. Both backends spawn argv
  throughout.
- `availability()` tells `down` (a stopped daemon or system service, or no runtime installed) from
  `unreachable` (a socket this user may not open, a probe cut off at its timeout, a failure nobody
  has classified). Only `down` means no container runs: an unreachable runtime may hold every
  container a checkout has, so claim states still list it and a teardown fails rather than
  reporting nothing to stop. Docker reads `down` only off its own "cannot connect".
- `down` with the runtime stopped (Docker's daemon, Apple's system service) is a successful no-op:
  a stopped runtime runs no containers. Each backend reads that off its own failed teardown or
  listing and only then probes, so a normal teardown pays no extra process. `removeVolumes` is the
  exception and fails, naming how to start the runtime: `dev --reset` reporting success over
  volumes it never removed is a reset that did not happen. Docker's `down` resolves the compose
  file from the checkout, never from the caller's working directory; without one it removes the
  volumes by Compose's project label after the containers, and fails naming any it kept.
- The machine-wide readers (`ls`, `doctor`, `gc`, `dev --down --all`, the sweep) have no project
  config in scope, so they ask every runtime rather than one, through `readRuntimes`
  (`containers.ts`). It returns the runtimes whose listing failed apart from the containers and
  volumes of the ones that answered, so silence is never read as empty: the sweep skips such a
  runtime, `claim-states` and a volume inventory refuse. `listBuncargoContainers` (public) is it
  with the failures dropped.
- `runtime-cli.ts` executes both backends' binaries, as argv, with one result: `ok`, `exit`,
  `notFound` or `timedOut`. A synchronous probe that was signalled or ended without a status
  reads as timed out, never as an answer. `docker/binary.ts` and Apple's injectable `cli.ts` sit
  on it.
- Assigned ports (`withSuffix(…, { ports: "assigned" })`, what `buncargo ci` asks for) render each
  generated binding as `127.0.0.1::5432` and read the host port back from the listing
  `ensureServicesRunning` already makes after `up` (Docker's `targetPorts`, parsed from
  `{{.Ports}}`), before readiness probes it; the context then takes it into `ports`, `urls` and the
  env, and keeps it over a later allocation. The claimed block is still allocated: apps need it.
  Apple's `--publish` needs a host port, so `capabilities.assignedHostPorts` is false there and the
  stack keeps its claimed ports.

## Readiness and reuse

- `readiness.ts` and `health-checks.ts` are the polling loop and the built-in probes, both driven
  through the adapter. `pg_isready` / `redis-cli` go through `adapter.exec`; `http` hits
  the published host port. `tcp` does too unless `capabilities.hostPortProbe` is false: Apple's port
  forwarder accepts a connection on the published port whether or not anything listens inside, and
  holds it open, so a host-side connect passed the moment the VM booted. There it connects to the
  container's own `address` and the `targetPorts` port behind the host port, from the listing. `http` needs no such help, since the forwarder resets the connection once the
  request is written.
- `container-state.ts` is the one reading of both runtimes' state words. Paused and restarting
  containers are *live* (they hold their ports and their stack, so prune, the sweep, `ls`, claim
  states and the allocator count them) but not *serving* (reuse, readiness and the watch's "up"
  require `running`). A word neither runtime has shown us is `unknown`: live, never stopped, so
  Apple's `down` still stops it gracefully before `delete --force`.
- Readiness is a pure `readinessPlan` per service and one poll loop. A job or a portless service is
  decided by its container's state, read from the runtime's listing every tick; a probed one reads
  it every eighth tick, which is why a dead container fails in about two seconds instead of after
  the full timeout. `startupVerdict` aborts on a stopped container, and a probed one seen
  restarting on two readings in a row, the crash loop a preset's restart policy (typesense,
  mailpit) would otherwise keep up until the timeout. Matched positively, so a state neither
  backend has shown us yet keeps polling. The logs come from `diagnoseService` (the listing plus
  `adapter.logs`), once, when the wait fails: fetching them with every reading was a `docker logs`
  four times a second. `logTail` is enrichment: a backend that cannot produce it returns empty and the state alone still fails
  fast. Apple drops `restart`, so only Docker loops.
- `ensureServicesRunning` skips `up` only when each selected service is running with a matching
  service fingerprint and every relevant input can be proven unchanged. Old unlabeled containers
  reconcile once. Every adapter operation that talks to the daemon is async and cancellable.
- The port is `containers`, `logs`, `exec`, `execArgv`, `up`, `down`, `stop`, `ensureRunning`,
  `availability`, the volume and Compose-resource calls, and one `capabilities` object. What a
  backend cannot do is said there and nowhere else: not by an absent member, a check of its name, an
  option it ignores or a field it leaves out. `availability()` stays a member because "down" against
  "unreachable" cannot be read off a failed listing.
- `containers(signal)` is each backend's one listing of every container, into `RuntimeContainer`
  records (state, exit code, health, labels, numeric ports, and Apple's address and target ports).
  Service states, port owners, the inventory, a service's diagnosis and Apple's tcp probe are
  projections of it in `container-runtime/containers.ts`, so Docker has one `docker ps` format and
  one parser (`prune --project`'s Compose-project containers are a projection of it too). A warm
  start lists once inside the project lock and takes states and port owners from that reading;
  only a listing that fails calls `ensureRunning`, since a listing that answers proves the daemon
  is up.
- The synchronous port-owner lookups in `core/process/port-owner.ts` (`getPortOwner`, a snapshot
  without `containers`, `isPortInUse`) ask Docker alone, through `docker/port-lookup.ts`: the port
  has no blocking listing. The async snapshot asks the runtime it is given, or a default Docker
  adapter, through `containerPortOwners`.

## Docker backend

- Split by concern: `preflight.ts` (daemon checks, auto-start, `assertDockerRunning`),
  `lifecycle.ts` (`docker compose` up/down), `containers.ts` (the one `docker ps` listing and its
  parser), `logs.ts`, `exec.ts`, `volumes.ts`, `project-resources.ts` (`prune --project`) and
  `port-lookup.ts` (the blocking owner map for the synchronous lookups). `adapter.ts` is a factory
  binding them to the port, taking the same `{ binary }` as Apple's.
- `binary.ts` is the one place the `docker` command name is spelled. Every command builder goes
  through it, so `docker.binary` reaches all of them rather than only the ones somebody
  remembered.
- `exec.ts` resolves the running service by Compose project/service/replica labels and probes it
  with direct `docker exec`. Do not use `docker compose exec` for readiness: Compose startup can
  exceed the two-second probe budget even when Postgres is healthy, making a new worktree time out
  until the next invocation skips probing via container health. Lookup and exec share one deadline;
  never cache the container ID across polls or guess it from a name. `logs.ts` takes the id the
  listing just gave.
- `preflight.ts` detects the local Docker runtime and auto-starts it when possible.
  The plain Linux engine has no start command of ours: buncargo does not run `sudo`. A
  project whose agents run in a VM without a service manager (Conductor) names its own
  in `docker.startCommand`; it is used only where no built-in command applies and is
  passed only from the dev start, not from `setup` or `doctor --fix`.
  Docker Desktop can hang with `com.docker.backend` alive and the socket silent, which
  `open -a Docker` does nothing about and a quit request does not end. Its processes are
  listed only after the daemon failed, so "running but not answering" reads apart from
  "not running". Only `doctor --fix` (`forceRestartUnresponsive`) acts on it, after the full
  wait and only once the newest Desktop process is older than a cold start: killing one
  that is starting hard-stops every checkout's containers for nothing. It asks in a
  terminal, sends SIGTERM before SIGKILL, and signals only the pids it listed.

## Apple container backend

For macOS 26+ on Apple silicon. Apple has said Docker CLI/compose compatibility is not a project
goal, so this translates the generated model into per-container commands instead of swapping a
command prefix.

- `run-plan.ts` is a **pure** `ComposeDocument` → argv translation, which is why it carries most of
  the tests. It also does Compose's `${VAR:-default}` substitution itself: the model writes port
  bindings as `${POSTGRES_PORT:-5432}` on the assumption that `docker compose` interpolates the
  file, and Apple's CLI does not. `interpolate` matches every form in one pass, which is what makes
  `$$` an escape rather than a `$` a second pass could re-read.
- `interpolate` keeps Compose's colon distinction: `${VAR:-d}` replaces an empty value, `${VAR-d}`
  keeps it, and `${VAR:?msg}` / `${VAR?msg}` fail with the author's message. Collapsing the two
  would substitute a default over a variable somebody deliberately set to empty.
- `SILENTLY_DROPPED_KEYS` is `healthcheck`, `depends_on` and `restart`: the three the preset
  builders emit on every service. Warning on those would fire on every run and teach people to
  ignore the warning that matters. Everything else a user hand-wrote is reported.
- `--entrypoint` takes one command, so Compose's list form splits: head to the flag, tail ahead of
  `command` in the container's arguments. Joining the list would ask Apple to exec a binary
  literally named `/bin/sh -c`.
- `command` and `entrypoint` both go through `commandWords`, because Compose splits their string
  form into words. Passing the string through whole hands the image one long argument: the
  typesense preset writes `command` as a string, and unsplit it printed its usage and exited
  instead of starting. The split is `splitCommandLine` (in `src/core/shell-quote.ts`), which honors quotes and backslashes;
  splitting on whitespace alone turns `sh -c "echo hi"` into four broken tokens.
- `ports`, `volumes` and `environment` are read in the short forms `DockerComposeServiceRaw`
  types (string lists, a value per variable). The long forms used to be translated too, reachable
  only past the type; widen the type before adding them back. Compose's list form of `labels` is
  normalized like the map form: it is the one a typed config can write, and it carries buncargo's own labels too: dropping it
  left a container that `down`, `ls` and the sweep could not find by project.
- Container names are capped at 63 characters, the most Apple accepts, ending in a hash of the full
  name. Volume names are not: Apple takes them longer, and renaming one would hide its data.
- `container_name` is in the *warned* set, not the translated one. The container is always
  `<project>-<service>` so exec, reuse and teardown agree on one name; honoring a user-set value
  would mean threading a second name through all three, for a key buncargo's own presets never
  emit.
- Each container carries a `buncargo.service-hash` label, so `up` can tell "mine and still matching"
  (start it) from "config changed underneath it" (recreate) rather than throwing away a warm data
  volume on every run. It is the fingerprint `ensureServicesRunning` compares, computed by the plan:
  a second hash that disagreed with it recreated containers nothing had changed.
- Apple has no Compose to hand interpolation to, so the plan refuses a value whose `$` forms
  `interpolate` does not understand (`findUninterpolable`) rather than passing it on as text.
- New named volumes are created at 256G. Apple formats each as a sparse ext4 image, and formatting
  its 512G default took about a second against ~0.4s, paid by every new checkout's database. The
  CLI cannot grow one later.
- The apiserver serializes VM creation and volume formatting: three `run`s in parallel took as long
  as in sequence. Do not parallelize `up` for speed.
- A verbose `up` pulls a missing image itself, streamed, before `run`: inside `run` the pull is
  captured and silent for minutes. The pull names the platform, because `image pull` without one
  fetches every platform the image publishes.
- Recreating a running container stops it before `delete --force`, which kills. `run` is retried
  once when Apple reports the container it is creating as not found, a transient seen after a
  delete of the same name.
- `cli.ts` is the backend's handle on the binary (run through `runtime-cli.ts`), and is
  injectable so `lifecycle.ts` and `status.ts` are tested without the runtime installed.
- `status.ts` reads `container ls --all --format json` once, straight into `RuntimeContainer`
  records, and everything (`up`, `down`, `execArgv`, the runtime-neutral readers) filters those
  client-side: Apple's `ls` has no `--filter`. Its JSON shape has moved between releases, so each
  field is read defensively rather than against a fixed schema. Output that is not JSON is no
  listing, never an empty one.
- `preflight.ts` auto-starts via `container system start` but never passes
  `--enable-kernel-install`: with it, a first run would install a kernel without asking; without
  it, the command prompts and would hang a non-interactive spawn. A start that stops there is
  reported as the missing kernel, with the command to run once in a terminal. In CI, as with
  Docker, a stopped service is waited for and never started.
