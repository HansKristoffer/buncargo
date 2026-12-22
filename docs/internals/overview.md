# Architecture

A `dev.config.ts` becomes a `DevEnvironment`. Construction is a read: identity, ports and URLs
are resolved once into a `DevEnvContext` (`src/environment/context.ts`) without touching a runtime.
`start()` then claims the run in `~/.buncargo/runs.json`, prepares the selected services
(Compose up, readiness, migrations, seed), spawns the apps in waves, and publishes what it
started back into the run entry; tunnels open only when the caller asks (`openPublicTunnels()`).
The CLI (`src/cli/run-cli.ts`) drives the same environment and adds the terminal: prompts, the
banner, the TUI or stream output, takeover and detach. The machine-wide watchdog and the
`ls`/`doctor` commands sweep stacks whose run has ended. BuncargoBar reads the run registry and
acts by spawning the run's CLI (`stop … --force`, `expo sim`, `run <task>`), the local CLI (`connect … --json`) and
`tailscale status --json`; the exact contract is in
[run registry and sweep](./run-registry-and-sweep.md).

## What only `buncargo dev` does

`runDevFlow` does more than `start()`, by decision: named hosts (`cli/dev-hosts.ts`; `start()`
leaves `env.urls` on `localhost:port`), the fast checks and integration `preflight` steps, connect
sharing, the per-run logs and the requests `restart`, `send` and `logs` act on, parking an app that
never came up, and starting an app the run left out. Each belongs to a long-lived run a person or
agent started: it asks at a terminal, claims machine-wide state held until that process exits
(host routes, connect), or describes that process to other tools. A library `start()` runs inside
a test or script buncargo does not own, often many sessions to one process.

Two crossed the line on purpose. `exclusive` leases: `start()` takes them per session, so a
`start()` and a `dev` never both run one exclusive app, and answers a held one the way `dev` does
without a terminal, never with a takeover. And the app rows `ls`, `stop` and BuncargoBar read, so an
app-only `start()` is visible to all three. The user-facing list is in `docs/reference.md`
(Programmatic API); port a behavior to `start()` only on purpose, and update that list when you do.

## Ownership

- `~/.buncargo/runs.json` is the one liveness record. Claim the run before preparation, so the
  sweep never sees a fresh stack as unowned.
- Reconciliation and the sweep share a per-project lock and recheck live owners. One run exiting
  must never condemn another run's services.
- A container is cheap to recreate; a volume is the database. Nothing removes volumes without an
  explicit, confirmed command.
- Own child process groups from spawn through readiness and shutdown. Signals cancel preparation,
  builds, health probes and tunnel opening; await bounded TERM/KILL cleanup before the CLI exits.
  A cleanup failure must not mask the original failure or skip other cleanup.
  See [process supervision](./process-supervision.md).

## Startup invariants

- Every command pays its static import graph on a cold start. `node:crypto`, `node:http`,
  `node:https`, `node:net`, `node:tls`, `node:readline` and `node:tty` each pull in Bun's stream
  stack (together about 20 ms), so code loads them where it uses them (`await import`,
  `process.getBuiltinModule`); a digest is `sha256Hex` (`src/core/sha256.ts`); color is decided in
  `src/core/colors.ts` without reading `process.stdout`, which builds the stream. The
  architecture test holds the CLI, loader and environment graphs to this.
- The build bundles hanzio, with `--target bun` (`build:js`). Left external, hanzio resolves to its
  TypeScript source under Bun, and Bun transpiles again on every start any file without the
  `// @bun` marker that target writes; together they were a quarter of the CPU a `dev` spends
  loading code. Never add the marker to another target's output: Bun reads a marked file as ASCII,
  and only this target escapes `✓` and `❌`. With the marker Bun also reads the shipped source maps,
  so a stack trace names `src/` files. It rejects a map without `sourcesContent`, hence the nulls
  `scripts/fix-sourcemap-sources.ts` writes. The entries loaded inside users' apps still load under
  Node. `verify:package` checks all of it on the packed tarball.
- Build and write one Compose artifact per start. Publish generated YAML atomically and keep its
  inode when unchanged. Never hash a different model from the file handed to Docker.
- Startup plan validation precedes hosts and runtime mutations. `requiredApps` expands the
  selection; it is not a per-app readiness barrier. Each app is health-checked once per process
  and marked ready as it passes; server hooks wrap actual spawning and readiness on the CLI and
  library paths.
- `prisma.generateCheck` is opt-in: true means generate. Never skip database migrations or seed
  checks automatically from a configuration hash.
- Package verification installs the exact release tarball into a clean consumer, and that verified
  artifact is what gets published, with scripts disabled. CI runs macOS and Linux on the Bun
  version `packageManager` in `package.json` pins, plus schema consumers and disposable Docker
  integration. Privileged hosts installation and Apple VM testing remain external runner checks.

## Monorepo startup

- `prepareStartAsync` validates the selection and resolves and probes infrastructure only for
  selected services, before host mutations. App-only runs do not write Compose or claim containers.
- `beforeMigrations` precedes Prisma and ordered custom migrations. Migration and seed
  `requiredServices` scope preparation: omitted, they prepare whenever a service is selected;
  `[]` explicitly permits app-only work. `afterPreparation` uses a second container subset after
  preparation, with `noDeps` so completed early jobs do not rerun.
- Workers have no endpoint. `core/process/worker-ownership.ts` atomically claims a per-checkout
  PID and birth identity before supervision; CLI reuse/takeover and library duplicate refusal must
  never permit duplicate consumers. An unexpected worker exit zero is a failure.
- Jobs require `kind: "job", rerun: "always"`; exited zero satisfies completion, running does not.
  Apple rejects jobs before mutation until it can report trustworthy exit codes. Compose
  completion references must target jobs.
- `core/env-input.ts` is the only dotenv input loader. It returns an isolated root-relative
  snapshot after config evaluation. Shared generated values beat defaults; app overrides stay
  last. `exec` uses the existing argv execution path and persisted ports, without startup or
  probes.

## Where code lives

All library source lives under `src/`; tests sit beside the module they test.

- `index.ts`: `buncargo`, what a `dev.config.ts` imports; every config load pays for its graph.
  `api/`: `buncargo/api`, the environment, loader and CLI for code. Add a public export to one of
  the two on purpose.
- `cli/`: the CLI (`bin.ts` executable, `run-cli.ts` dev flow, `commands/` one module per command,
  `tui/` the TUI).
- `config/`: `defineDevConfig`, validation and integration application (kept separate).
- `environment/`: `createDevEnvironment()`, composed from focused modules built on `context.ts`.
- `planning/`: pure start planning, app and service selection. No I/O.
- `docker-compose/`: Compose model generation and service presets. No runtime calls.
- `container-runtime/`: runtime-neutral adapter port, readiness, inventory, sweep, gc and volume
  pruning. Everything outside the backends imports runtimes from here.
- `docker/`, `apple-container/`: the two container runtime backends.
- `core/`: shared runtime (`process/`, `hosts/`, `secrets/`, `connect/`, run registry, port
  allocation, locks and state files).
- `loader/`, `typecheck/`, `prisma/`, `types/`: config loading, workspace typecheck pool, Prisma
  integration, public type surface.
- `expo/`, `shopify/`, `supabase/`, `firebase/`: integrations, published as subpaths.
- `vite/`, `next/`, `client/`, `runtime/`: small entry points loaded inside users' apps; keep their
  import graphs tiny.
- `engine-checks/`: opt-in `buncargo/engine-checks` subpath providing import-graph and AST checks
  over classic TypeScript (5.x/6.x), loaded lazily so `src/index.ts` never pulls in `typescript`.
  Each `inspectImportGraph` walk uses its own TypeScript module resolution cache. The next walk
  resolves from disk again, including imports that previously had no matching file.
  When `no-unlisted-cast` is the only rule, `scanEngineSources` parses the selected files with
  the project's settings and leaves dependencies, ambient types and libraries out of the program.
  The other rules need type information and keep the full program.
- `menubar/` (Swift), `server/` (connect relay), `example/` (configs and playground), `scripts/`
  (CI, benchmarks, package verification).

Import a directory through its `index.ts`; never add thin top-level files that only re-export
another module. The exception is startup cost: a command that needs one leaf of a heavy directory
imports the leaf (`core/process/exec.ts`, `core/process/port-probe.ts`, `core/secrets/scope.ts`)
rather than an `index.ts` that loads the rest.
