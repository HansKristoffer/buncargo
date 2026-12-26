# Coding standards

The judgement calls a review applies to every buncargo diff (the `review-buncargo` skill), in
`src/` and `scripts/` alike. Rules a check can enforce live in `src/architecture.test.ts` and Biome
instead. Each rule names what to look for in a diff.

## One owner per concern

A concern that has an owner is reached through it. A diff that reads, places, spells or decides one
of these anywhere else has written a second owner: flag it and name the first.

| Concern | Owner |
| --- | --- |
| `BUNCARGO_*` and CI flags | `src/core/runtime-flags.ts` |
| A command's argv: flags, values, positionals and their errors | `parseArgs` over the command's spec in `src/cli/command-spec.ts` |
| A service's or app's kind, preset and defaults | `resolveConfig` in `src/config/resolve.ts` |
| The env-name stem of a service or app key | `envName` in `src/core/ports.ts` |
| Where state files live | `src/core/state-paths.ts` |
| Whether one path is inside another | `isInside` (`isPathInside` when symlinks matter) in `src/core/state-paths.ts` |
| A child process's environment | `src/core/child-env.ts` |
| Running a command to completion and reading what it printed | `runSync` / `execAsync` in `src/core/process/exec.ts` (both count toward `--timing`) |
| Asking git something | `git` in `src/core/git.ts` (tests: `git` and `commitRepo` in `src/core/test-env.testing.ts`) |
| Waiting until a condition holds, with a deadline and backoff policy | `pollUntil` / `pollWith` / `exponentialBackoff` in `src/core/deadline.ts` (tests: `until` and `createTestClock` in `src/core/test-env.testing.ts`) |
| The signals that end a run, and holding Ctrl-C back from it | `onRunSignal` and `holdInterrupt` in `src/core/process/run-signals.ts` |
| The clock of code whose tests drive time (other code uses `performance.now()` and `remainingTime`) | `Clock` (`MONOTONIC_CLOCK`, `WALL_CLOCK`) in `src/core/clock.ts` |
| Structured domain error tags, failure codes and cancellation classification | `TaggedError`, `CancelledError`, `isCancellation`, `isTimeoutError` and `RUN_FAILURE_CODES` in `src/core/errors.ts` |
| LIFO resource scopes, backpressured background tasks and per-key async serialization | `ResourceScope`, `withScope`, `startBackgroundTask`, `acquireChecked` and `KeyedSerializer` in `src/core/scope.ts` |
| A count with its noun in output (`2 apps`) | `plural` in `src/core/style.ts` |
| Terminal colors and whether stdout gets them | `pc` and `colorEnabled` in `src/core/colors.ts` |
| A one-shot SHA-256 hex digest (a multi-part one is a `Bun.CryptoHasher`) | `sha256Hex` in `src/core/sha256.ts` |
| Asking the user | `src/core/prompt.ts` |
| The `docker` binary | `src/docker/binary.ts`, over the runner both runtimes share (`src/container-runtime/runtime-cli.ts`) |
| Asking the Docker Engine without the `docker` binary | `askDockerEngine` in `src/docker/engine.ts`, on the socket `dockerUnixSocketPath` names |
| The `tailscale` binary, and the Serve entries buncargo adds | `src/core/hosts/tailscale-cli.ts`, `src/core/hosts/tailscale-serve.ts` |
| buncargo's package root and version | `src/core/version.ts` |
| Reading and extending `.gitignore` | `src/core/gitignore.ts` |
| Whether a checkout is deleted (only `ENOENT` or `ENOTDIR` is) | `src/core/checkout-presence.ts` |
| Who removed a stack or volume, or stopped a service or a run | `src/core/removal-log.ts` |
| A checkout's `buncargo env set` overrides | `src/core/env-overrides.ts` |
| Canonical checkout path resolution across symlinks | `src/core/canonical-path.ts` |
| Cross-repo links, pins (`.buncargo/links.json`), link readiness fingerprints and non-secret `exportEnv` | `src/core/links.ts` |
| Ad-hoc sibling-project run lookup (`lookupRunningApp` / `lookupRunningService`) | `src/core/sibling-lookup.ts` |
| A checkout's git directories and current branch, read without forking git | `src/core/git-branch.ts` |
| Parsing Git remote URLs and matching `~/.buncargo/configs/` | `src/core/git-remote.ts` |
| Package manager detection (`bun` / `pnpm` / `yarn` / `npm`) and lockfile/install commands | `src/core/package-manager.ts` |
| One query over a Postgres connection of its own | `queryPostgres` in `src/prisma/postgres-query.ts` |
| Which Prisma major is installed, and the command that applies its migrations | `src/prisma/version.ts`, `prismaApplyCommand` in `src/prisma/migrations-for.ts` |
| Which Node a checkout asks for, where it is installed (`node: "project"`, nvm/fnm/Volta/mise/asdf) and which `node` is on `PATH` | `src/core/node-installs.ts` |
| Reads one command shares between its checks (`doctor`: `runs.json` and liveness, the process table, Node installs) | `shareReads` / `sharedRead` in `src/core/read-scope.ts` |
| Exclusive leases as a run takes and explains them | `src/core/app-leases.ts` |
| A run's entry and app rows in `runs.json` | `src/core/run-publish.ts` |
| Reading `runs.json` | `loadRuns` in `src/core/run-registry.ts`; `readLiveRunsSync` there is the synchronous reader, for `getEnvVar` and cross-repo links |
| Selecting apps and checking profile compatibility for `start` and `dev --detach` | `src/cli/profile-compat.ts` |
| Adding apps to a live supervisor and waiting for the selected apps | `startInLiveRun` in `src/cli/live-start.ts` |
| Waiting for `runs.json` (or a file beside it) to change, with a fallback tick and memoized liveness | `src/core/run-registry-watch.ts` |
| Whether a checkout's named URLs are live | `liveNamedHosts` in `src/core/hosts/registry.ts` |
| A container's state (running, paused, …) and whether it is live or serving | `src/container-runtime/container-state.ts` |
| The name a service's container has on each runtime | `src/container-runtime/container-name.ts` (`serviceContainerName`; Apple's `containerNameFor`) |
| What the sweep removes | `decideSweep` in `src/container-runtime/sweep.ts` |
| Removing volumes (and recording it) | `removeVolumesOf` in `src/container-runtime/prune.ts`; the architecture test rejects any other `.removeVolumes(` caller |
| Which detached runs the watchdog stops, and which local ports have a connection | `decideRunLimit` and `readConnectionActivity` in `src/core/run-limits.ts` |
| When a checkout was last used (commands, proxied requests) | `src/core/run-activity.ts`, `src/core/hosts/proxy-activity.ts` |
| Whether a check step or typecheck job already passed on this working tree | `src/core/check-passes.ts` (`treeFingerprint`, `reusablePass`, `recordPasses`) |
| JSON state on disk, and replacing any file other processes may read | `src/core/registry-file.ts` (`writeFileAtomic`: temp file and rename), `src/core/file-lock.ts` (`withFileLock` around a read-modify-write) |
| The shape a JSON state file must have | a guard built from `src/core/json-shape.ts` and hanzio's `isString`, `isBoolean`, `isOneOf`, its type inferred with `Guarded` |

A new shared concern gets one owner and a row here.

## Production code serves production callers

Tests reach a module through the seams it already takes: a `deps` object, `privileged`, `copy`, an
injected clock. A default, optional parameter or fallback that only a test uses is test code
shipped in production: make the parameter required and have the test pass it.

## Types state what is guaranteed

A member that is always set is required in its type and called directly. A `?.`, `??` or guard on a
value the type guarantees hides the next real optional among the noise. The repo compiles without
`noUncheckedIndexedAccess`, so `list[i]` is typed as the element: a guard on it is a decision
about an empty list, made in plain sight, never a `!`, a cast or a `?? fallback` that a budget
check then reads as a number. Types are inferred unless another module needs the name. A branch
over a closed union is a hanzio `typedSwitch` (or a `switch` ending in `assertNever` where
control flow leaves the switch); `any` and a cast that silences the compiler get
fixed at the type's source.

## Pure decisions, I/O at the edges

A decision (`decideSweep`, `run-plan.ts`, `render.ts`) is a pure function that carries most of the
tests; the code around it reads, calls it, and acts. A diff that buries a decision inside I/O
leaves it testable only through a real process.

## One idea per line

- A nested template literal, a ternary inside a template, or a message built inline in a `throw`
  becomes a named value on the line before.
- A condition of three clauses, or one a reader has to decode, becomes a named boolean. Handle
  `NaN` and `undefined` in plain sight (`Number.isNaN`, an explicit check), so a negated comparison
  never carries them.
- Setup, validation, side effects and cleanup sit in blank-line-separated phases.
- Comments carry intent, constraints and phase transitions, never the incident that taught the
  constraint. Each doc comment sits on the declaration it documents and stays under about 6 lines;
  one that explains concurrency or data loss may be longer.

## Messages say what to do next

An error or warning names the checkout, port, process or file involved and the command that fixes
it.

## Tests pin behaviour

- The test goes red without the fix.
- It awaits the event, polls a condition against a deadline, or injects the clock.
- Whatever it starts ends with it: a library `start()` in a test passes `watchdog: false`
  (`src/architecture.test.ts` checks), and a spawned CLI keeps the preload's temporary `HOME` and
  dead `DOCKER_HOST` (`scripts/test-runtime-isolation.ts`), never an environment of its own that
  drops them.
