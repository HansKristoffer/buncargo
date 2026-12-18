# Shared core

Traps in the cross-cutting modules of `src/core/`. Who owns which concern is the table in
[CODING_STANDARDS.md](../../CODING_STANDARDS.md#one-owner-per-concern).

## Environment and state

- `runtime-flags.ts` is the only reader of `BUNCARGO_*` and `CI` (enforced by
  `src/architecture.test.ts`). Every getter takes the environment as its last argument, so tests
  inject a plain object and nothing is captured at import time. `isCI()` is the one CI check, for
  named hosts, Docker auto-start and readiness timeouts alike.
- `child-env.ts` builds the environment of every process started for the project: never the
  connect tokens, never the config's `unsetEnv`. The environment that spawns passes it down; module
  state would let the environment built last decide for every environment in the process.
  buncargo's own tools (connect coordinator, frpc, cloudflared, Infisical) get `connectProcessEnv`:
  no tokens, but the full environment.
- `node-installs.ts` (`node: "project"`) never runs a candidate's `node --version`: the directory
  name is the version, and the lookup runs on every start. `readNodePin` is the one pin reader, and
  doctor's pin check uses the same `parseNodeRequest`/`satisfiesNodeRequest`, so `lts/*` pins are
  checked too. `knownNodeVersion` answers only for a binary that resolves to Node itself, never a
  version manager's shim, whose answer depends on the directory it runs in.
- `read-scope.ts`: inside `shareReads` (doctor), each `sharedRead` key is read once across every
  profile's checks. Outside a scope every read is fresh, because a `dev` process lives for hours.
  `startup-metrics.ts`, `timing.ts` (`PhaseTimer.run` / `withPhase`) and `cli/log.ts`
  (`withJsonOutput`) use `AsyncLocalStorage` the same way so concurrent runs in one process never
  bleed counters, nested phase parents, or stdout/stderr JSON routing.
- `errors.ts` is a zero-import leaf that owns `RUN_FAILURE_CODES`, `TaggedError`, `CancelledError`
  and the three-way outcome split (`classifyErrorOutcome`: `interrupted` | `expected` | `defect`).
  Deliberate cancellations (`CancelledError`, `RunInterrupted`, `AppStopped`,
  `PromptInterruptedError`, `CommandSignalError`, `AbortError`) are distinct from timeouts
  (`DeadlineExceededError`, `CommandTimeoutError`, `FileLockTimeoutError`, `TimeoutError`), which
  stay expected failures. `cli/errors.ts` and `cli/run-failure.ts` read `_tag`, `failureCode`,
  `cliMessage` and `hints` generically so adding a domain error does not pull its subsystem into
  the CLI's static import graph.
- `scope.ts` owns `ResourceScope` (`withScope`, LIFO finalizers, `onFailure` rollback,
  `deferParallel`, `move()` ownership handoff for library `start()`), `startBackgroundTask`
  (parent-signal cleanup plus backpressured `interrupt()` that aborts and drains), `acquireChecked`
  (releases a resource if the signal aborted mid-acquire), and `KeyedSerializer` (per-key
  serialization and single-queued coalescing for restarts, seeds and reactive links).
- `clock.ts` (`Clock`, `MONOTONIC_CLOCK`, `WALL_CLOCK`) and `deadline.ts` (`sleepWith`, `pollWith`,
  `fixedBackoff`, `exponentialBackoff`) share one timer and backoff seam across readiness polling,
  file locking, registry watches and timing; tests drive them deterministically with
  `createTestClock` (`test-env.testing.ts`).
- `state-paths.ts` owns `~/.buncargo` (machine-wide), `<root>/.buncargo` (per checkout),
  `~/.buncargo/configs` (repo-matched external configs) and `~/.buncargo/external/<workspaceId>`
  (per-checkout state when running from an external config so zero files land in `root`; marked
  with `.buncargo-owner.json` so `buncargo gc` prunes it once the checkout is deleted), plus the
  `sudo`-aware home and chown that keep the first correct when the root daemon writes it. Tests
  relocate state by pointing `HOME` elsewhere, deliberately not through a dedicated override: a
  second mechanism outranking `HOME` leaks between test files that already isolate this way.
- `links.ts` never loads the other repo's config, so bidirectional links stay cycle-free and fast,
  and refuses to guess when two worktrees of a linked project run unpinned. `exportEnv` is an
  allow-list and never persists Infisical secrets or `.env` values. Readiness fingerprints
  (`linkReadyFingerprint`) ignore `"starting"` transitions, so `link-watch.ts` fires only on a real
  change.
- `package-manager.ts` returns exec commands that never download (`execArgs`), so non-Bun and
  rootless repos work through every caller.

## Egress guard

`egress-guard/` is a cooperative deny-by-default proxy (`egressGuard`), not network enforcement: a
client that opens its own connections ignores proxy variables, so the ledger warns once per
well-known such key (`ELASTIC_CLOUD_ID`).

- The proxy env also turns off update checks the guard would block on every start
  (`npm_config_update_notifier=false`, `NO_UPDATE_NOTIFIER=1`; `update-notifier` records only
  answered checks, so it would ask every time).
- `--disable-warning=UNDICI-EHPA` is appended to `NODE_OPTIONS` only for a `node` known to accept it
  (`supportsDisableWarning`): Node refuses to start on an unknown `NODE_OPTIONS` flag. The version is
  seeded from `node: "project"` or one `node --version` run beside the proxy's start
  (`primeGuardedNodeVersion`); an integration's `PATH` shims are looked through to the real `node`.
- The allowlist grows at runtime: secrets load after the proxy starts, so each guarded app's spawn
  env reaches the proxy's `learnEnv` (through `startDevServers`' `onAppEnv`; tasks through
  `buildTaskEnv`). `settleEnvs` warns once per key no process resolved, only after every app of the
  start has its env, since a key only one app holds is fine for the rest.
- `createBlockedEgressReporter` says each new blocked `host:port` at once and sums its repeats per
  10 s window; known harmless hosts (`harmlessEgress`) are named once. The proxy's `onClose` flushes
  the open window, so a run ending mid-window loses no count.

## Persisted files and locks

- `registry-file.ts` owns the one atomic writer (`writeFileAtomicSync`/`writeFileAtomic`: unique
  temp file, rename, exact mode). Every replaced-in-place file uses it: the hosts daemon re-reads
  `routes.json` every second, and a truncating write would let it read an empty world.
- A read is lenient by default. A strict read (`readJsonDocumentStrictSync`, a list registry's
  `strict`) treats only a missing file as "no state yet"; an unreadable one is state we cannot see,
  so the daemon fails rather than serve nothing, and a read-modify-write of `offsets.json` refuses
  rather than replace other checkouts' claims. A newer version always throws on a strict read.
  A list update validates existing entries once and records whether any were dropped before the
  callback can mutate the list. A repair saves the original bytes before replacing the file.
- `file-lock.ts` uses kernel flock on a persistent `.lock.v2` inode. Never unlink that inode or steal
  a live holder: death releases the lock, and acquisition times out with an error, never running
  unlocked. Both entry points retry contention after 1–2 ms, then double the delay with jitter
  up to 20–40 ms, bounded by the remaining time. On closing a held async lock, one local
  waiter for the same path retries immediately. It still has to acquire the kernel lock.
  Bun FFI loads lazily. Windows needs WSL.

## Tools and startup cost

- `tool-binary.ts` caches downloads in `~/.buncargo/bin`, never `tmpdir()`, which macOS purges (a
  vanished `mkcert` takes named hosts down on the next certificate widening). `lookupOnPath` scans
  `PATH` with `access`: `command -v` is a builtin but still a fork and exec, paid before a run starts
  anything.
- Import hanzio's `promiseTimeout` from `hanzio` directly, never through `utils.ts`: that module holds
  `getEnvVar` and imports the checkout view, which would pull port allocation and the host plan into
  the single file a root launchd job executes. `promiseTimeout` rejects a negative or non-finite
  `ms`, so a deadline loop returns on `remaining <= 0` before it sleeps.
- `timing.ts` measures CLI entry through app readiness. Keep diagnostics free of commands, secrets
  and environment values; counters stay dormant when unobserved, and `timer.run()` isolates
  counters and nested `withPhase` parents per async context. A detached run's parent prints the
  breakdown the run measured (`reported()`, `formatStartupTiming`).

## Shared answers

- `prompt.ts` exists for `claimFirstRunPrompt`: "at most one first-run question per run" cannot be
  enforced while each prompt gates itself, and a fresh machine would otherwise get both the
  named-hosts setup and the menu bar offer in one `dev`. Ctrl-C and Ctrl-D never pick the fallback
  (the hosts offer's is the password-asking setup): raw mode swallows the signal, so `askChoice`
  rejects with `PromptInterruptedError` and re-raises SIGINT. `confirm` is the one yes/no shape (the
  question, then what `y` and a bare Enter do).
- `primary-app.ts`: `resolvePrimaryApp` infers from the dependency graph; `configuredPrimaryApp`
  never infers and is what named hosts use.
- `config/resolve.ts` resolves services and apps once, every default filled, and the environment
  holds only that, so no reader applies its own defaults (they disagreed on `healthEndpoint` and
  `healthTimeout`). A service's preset is its only identity, never its key: `db: service.postgres()`
  is Postgres. `service-identity.ts` answers the banner, registry and menu bar from the preset.
- Validation keeps one key table per section (`config/validation/key-tables.ts`), pinned to its type
  with `satisfies`, so a field added to a type without its check fails to compile.
