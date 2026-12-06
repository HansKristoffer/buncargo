# Shared core

Cross-cutting utilities in `src/core/` that most features touch.

## Environment and state

- `runtime-flags.ts` is the only place `BUNCARGO_*` and `CI` are read. Every getter takes the
  environment as its last argument (defaulting to `process.env`), so tests inject a plain object
  and nothing is captured at import time. CI detection is `isCI()` (`CI=1|true`, `GITHUB_ACTIONS`,
  `GITLAB_CI`, `CIRCLECI`, `JENKINS_URL`), the same check for named hosts, Docker auto-start and
  readiness timeouts. `src/architecture.test.ts` enforces the single reader.
- `child-env.ts` is the environment of every process started for the project (apps, `exec`,
  `slot`, tasks, migrations, the seed, prisma): never the connect tokens, and never the config's
  `unsetEnv`, which the environment that spawns it passes down. It was module state once, and the
  environment built last decided for every environment in the process. buncargo's own tools (the
  connect coordinator, frpc, cloudflared, the Infisical CLI) get `connectProcessEnv` from the same
  module: no connect tokens, but the full environment. `pathWithNodeFirst` puts `node: "project"`'s
  chosen `bin` at the front of a `PATH`, moving it there when the `PATH` has it further back.
- `node-installs.ts` owns `node: "project"`: `parseNodeRequest` reads a pin (`22`, `22.21`,
  `lts/*`, `lts/<codename>`, `node`; anything else is unsupported and said so),
  `listNodeInstalls` lists nvm, fnm, Volta, mise and asdf installs with one `readdir` per manager
  directory (each manager's own env override, fnm's XDG and macOS homes), `pickNodeInstall` takes
  the newest match whose `bin/node` exists, and `resolveProjectNode` returns it or the problem,
  with the install command of the first manager found. No candidate's `node --version` is run:
  the directory name is the version, and the lookup is on every start. `readNodePin` is the one
  pin reader (the first line of `.nvmrc`, else `.node-version`, as written): doctor's pin check
  without the setting matches it with the same `parseNodeRequest` and `satisfiesNodeRequest`, so
  an `lts/*` pin is checked too. `detectNodeVersion` runs the `PATH`'s `node --version`, once per
  binary per process, for doctor's checks and the Firebase Functions check. `ProjectNode` is an
  install or a problem, never both.
- `read-scope.ts` shares reads across one command: inside `shareReads` (which `doctor` wraps its
  run in), each `sharedRead` key is read once (`runs.json` with its liveness, the process table,
  the Node installs, `git check-ignore`, `java -version`), so the checks of every profile doctor
  looks at ask the machine once. Outside a scope every read is fresh, because a `dev` process
  lives for hours.
- `state-paths.ts` owns both state directories: `~/.buncargo` (machine-wide: routes, runs,
  certificates, downloaded tools) and `<root>/.buncargo` (per-checkout: tunnel
  registry, `env.json` overrides, `links.json` cross-repo pins, typecheck artifacts), plus the `sudo`-aware home resolution and chown that make the
  first one correct when the root daemon writes it. Tests relocate it by pointing `HOME` elsewhere,
  deliberately *not* through a dedicated override: a second mechanism outranking `HOME` leaks
  between test files that already isolate this way.
- `links.ts` owns cross-repo linking: per-checkout pins in `<root>/.buncargo/links.json`, pure
  resolution against live `runs.json` entries (grouping multiple live sessions per checkout root,
  refusing to guess when two worktrees of a linked project run unpinned, never loading the other
  repo's config so bidirectional links stay cycle-free and fast), settled readiness fingerprints
  (`linkReadyFingerprint`, ignoring `"starting"` transitions), reactive restart selection
  (`appsToRestartForLinks`), non-secret `exportEnv` allow-list filtering (never persisting
  Infisical secrets or `.env` files), and linked-port collection so `strayLoopbackUrls` and
  `buildEnvFingerprint` recognize linked repos' ports.
- `link-watch.ts` watches `~/.buncargo` (for atomic `runs.json` renames, `RUNS_FILENAME`) and `<root>/.buncargo`
  (for `links.json` pin changes) once startup waves settle, debouncing rapid writes and firing
  only when a link's `linkReadyFingerprint` transitions.
- `package-manager.ts` is the single owner for detecting a checkout's package manager (`bun`,
  `pnpm`, `yarn`, `npm`) from lockfiles (`bun.lock`, `bun.lockb`, `pnpm-lock.yaml`, `yarn.lock`,
  `package-lock.json`), `pnpm-workspace.yaml` (read with `Bun.YAML`), or
  `package.json#packageManager` (through `readPackageJson`, the one `package.json` reader), returning
  frozen-install, dev-add, script-run and binary-exec (`execArgs`, never downloading) commands so
  non-Bun and rootless repos work across
  `version-guard`, `checkout-install`, `core-checks`, `typecheck` and integration setup checks.
- `egress-guard/` implements the built-in local deny-by-default outbound HTTP/CONNECT proxy
  (`egressGuard`): `rules.ts` holds pure allowlist/loopback/RFC1918 matching and proxy env
  generation (`HTTP_PROXY`, `HTTPS_PROXY`, `grpc_proxy`, `NO_PROXY`, `NODE_USE_ENV_PROXY=1`, and
  the off switches of update checks the guard would block on every start:
  `npm_config_update_notifier=false` for a package manager's, `NO_UPDATE_NOTIFIER=1` for a CLI's
  bundled `update-notifier`, which records only answered checks and so asks on every start), and
  `withEnvProxyWarningOff`, the `--disable-warning=UNDICI-EHPA` that `env-vars.ts` appends once to a
  guarded process's final `NODE_OPTIONS`. Node refuses to start on a `NODE_OPTIONS` flag it does
  not know, so it is added only for a `node` whose version is known to take it
  (`supportsDisableWarning`): `node-installs.ts` keeps answered versions by binary
  (`knownNodeVersion`, sync, and only for a `node` that resolves to Node itself, never a script
  or a version manager's shim, whose answer depends on the directory it runs in), seeded from `node: "project"`'s install or one `node --version` the
  pipeline runs beside the proxy's start (`primeGuardedNodeVersion`); an integration's `PATH` shims
  (firebase's `node`) are looked through to the shared `PATH`'s `node`.
  `proxy.ts` runs an ephemeral `127.0.0.1:0` proxy for the run's lifetime, blocking or warning on non-allowlisted outbound traffic. `createBlockedEgressReporter`
  decides what each block logs: a known harmless host (`harmlessEgress`: the cloud metadata server, the
  Firebase CLI's message of the day, `registry.npmjs.org` for Next's version check on every `next dev`
  start, `oauth2.googleapis.com` for Google's auth library refreshing gcloud's ADC; the last two
  lines also say what would need them allowed) once per reporter, naming what it is. Every other block of a `mode host:port` is said at once the first time; its repeats in the next
  10 s are counted and summed in one line when that window ends (an injected `schedule` in tests),
  repeats open the next window, and a quiet window closes it. The proxy's `onClose` flushes what is
  still counted, so a run that ends mid-window loses no count. Hooks see the proxy as `HookContext.egressProxyUrl` and an
  app's variables as `egressEnv(app)`; integrations' `appEnv` as `app.egressEnv`. Its allowlist grows at runtime: the
  pipeline hands each guarded app's spawn env, secrets included, to the proxy's `learnEnv` through
  `startDevServers`' `onAppEnv`, because secrets load after the config and after the proxy starts,
  and `buildTaskEnv` does the same for a guarded task. The proxy's `GuardedEnvLedger`
  (`createGuardedEnvLedger`, pure) adds each process's `allowHostsOf` hosts (`allowedHostsOf`) and
  keeps which keys any process resolved; `settleEnvs`, called from the pipeline's `onReadyWatch`
  once the start's apps all have their env, warns once per key that none resolved (a key only one
  app holds is fine for the rest), and a later process that leaves such a key unresolved is warned
  about as it comes. The ledger also warns once per key when a guarded env holds a well-known key of
  a client that opens its own connections (`ELASTIC_CLOUD_ID`: `@elastic/transport`'s own undici
  `Pool`), which no proxy variable reaches; the guard is cooperative, not network enforcement. Tasks are guarded by `guardsTask` (their own
  `egressGuard`, else their `app`'s): `env-vars.ts` `buildTaskEnv` points a reactive task at the
  run's proxy, and `startTaskEgressGuard` gives `buncargo run` a proxy of its own.

## Persisted files and locks

- `registry-file.ts` reads and writes the persisted state files (`routes.json`,
  `hosts-service.json`, `offsets.json`, and the owner marker `checkout-temp-dirs.ts` writes into a
  checkout's temp folder) through typed validators, and owns the one atomic writer
  (`writeFileAtomicSync` / `writeFileAtomic`: a unique temp file, then a rename, with an exact
  mode) that every other replaced-in-place file uses, the checkout-files store included. Writes go
  via temp file + rename: the hosts daemon re-reads `routes.json` every second, and a truncating
  write would let it read the file empty and conclude there is no state.
  A read is lenient by default. A strict read (a list registry's `strict`,
  `readJsonDocumentStrictSync`) treats only a missing file as "no state yet": an unreadable one is
  state we cannot see, so the daemon fails rather than serve an empty world, and a read-modify-write
  of `offsets.json` refuses rather than replace other checkouts' claims. A newer version always
  throws. `isMissingFile` is the one `ENOENT` check.
- `file-lock.ts` guards every shared read-modify-write using kernel flock on a persistent
  `.lock.v2` inode. Never unlink that inode or steal a live holder. Death releases the kernel lock;
  acquisition times out with an error and never executes unlocked. Bun FFI loads lazily on
  macOS/Linux; Windows users need WSL.

## Tools and startup cost

- `tool-binary.ts` resolves external binaries: env override, then `PATH`, then the download cache.
  That cache is `~/.buncargo/bin`, not `tmpdir()`, which macOS purges: a vanished `mkcert` takes
  named hosts down on the next run that has to widen the certificate. Its `lookupOnPath` scans
  `PATH` with `access` rather than shelling out to `command -v`. That is a builtin, so it looked
  free, but it is still a fork and an exec, reached for `docker`, `container` and `mkcert` before a
  run starts anything.
- Code that sleeps through hanzio's `promiseTimeout` imports it from `hanzio` directly. It rejects
  a negative or non-finite `ms` (`Bun.sleep` does not), so a deadline loop on it returns on
  `remaining <= 0` before it sleeps for `Math.min(step, remaining)`. Never route a helper like this through `utils.ts`: it holds
  `getEnvVar` and so imports the checkout view (port allocation, the host plan, the network
  helpers). A `sleep` taken from it once pulled that whole graph into the single file a root
  launchd job executes.
- `timing.ts` measures CLI entry through actual app readiness (or startup failure), including
  config/ports, preparation, tunnels and both waves. `--timing-json` includes numeric-only startup
  metrics. `reported()` returns the breakdown `report()` printed and `formatStartupTiming` renders
  one, so a detached run's parent prints what the run measured. Keep diagnostics free of commands, secrets and environment values; counters are dormant
  when unobserved.

## Shared answers

- `prompt.ts` is the one module that asks prompts: `askChoice`/`askConfirm` and `confirm` (buncargo's one yes/no shape: the question, then what `y`
  and a bare Enter do), `isInteractive`, decline
  markers, and `claimFirstRunPrompt`. That last one is why it exists: "at most one first-run setup
  question per run" cannot be enforced while each prompt owns its own gating, and a fresh machine
  can otherwise hit both named-hosts setup and the menu bar offer in one `dev`. Ctrl-C and Ctrl-D
  at a prompt never pick the fallback (the hosts offer's is the password-asking setup): readline's
  raw mode swallows the signal, so `askChoice` rejects with `PromptInterruptedError` and re-raises
  SIGINT, which kills a command with no listener and sends `dev` into its teardown.
- `primary-app.ts` answers "which app is this project about" once, from `options.primaryApp`.
  `resolvePrimaryApp` infers from the dependency graph when nothing is configured;
  `configuredPrimaryApp` never infers and is what named hosts use.
- `config/resolve.ts` resolves a validated config's services and apps once, into one variant per
  kind with every default filled, and the environment holds only that. Readers used to apply
  their own defaults and disagreed: `healthEndpoint` was `/` to the readiness wait and "no probe"
  to port reuse, and an app's `healthTimeout` meant four different numbers. A service's preset is
  its only identity: URLs were built from the key, so `db: service.postgres()` got
  `http://localhost:5432` while the Compose side knew the preset all along. A bare preset key
  resolves to its helper's output. `service-identity.ts` answers the banner, run registry and menu
  bar from the resolved preset, and `tablePlusUrl` lives there.
- Validation keeps one key table per section (`config/validation/key-tables.ts`), pinned to its
  type with `satisfies`, so a field added to a type without its check fails to compile. The
  tables drive the unknown-key errors and the renamed-field hints.
