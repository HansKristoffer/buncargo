# Testing

`bun run test` runs the hermetic suite with its files in parallel (`bun test --parallel`, about 15
s); plain `bun test` runs the same suite one file after another. `bunfig.toml` preloads
`scripts/test-runtime-isolation.ts`, which keeps unit tests off the developer's machine: failing
`docker`, `container` and `tailscale` stubs first on `PATH`, `DOCKER_HOST` pointed at nothing, a temporary `HOME`
for the run, `BUNCARGO_WATCHDOG_PARENT`, so every watchdog a test starts ends with the run, and
`BUNCARGO_TEMP_PARENTS` at an empty folder, so a test's `gc` never scans the real `/tmp` for
checkouts' temp folders. Tests are co-located with their module as `*.test.ts`; test helpers shared
across files are `*.testing.ts` and excluded from the package. The preload also clears the shell's
`BUNCARGO_*` flags (only `BUNCARGO_TEST_*` pass through), and a test takes every port it listens on
or starts an app on from `freePorts` (`src/core/test-env.testing.ts`); the architecture test rejects
a literal or `+ 1` port.

With `--rerun-each`, Bun runs the preload's cleanup after each pass of the last file but loads the
preload only once. Cleanup keeps `HOME` pointed at the test directory. Before Bun loads the repeated
file, the preload gives it fresh directories and stubs.

## Shared helpers

One way for each recurring piece of a test, so a fix to it lands everywhere:

- `src/core/test-env.testing.ts`: `useTempDirs()` (temporary directories, realpath'd and removed
  after each test through `removeTempDir`, which also clears unreadable fixtures), `useTempHome()`,
  `withEnv`/`useEnv` (override `process.env` and put it back; `undefined` unsets), `envWith` (a
  spawned child's environment), `NOT_CI` (unsets every CI variable `isCI` reads, to look like a
  developer's machine), `until` (poll a condition against a deadline; throws naming what it waited
  for), `fakeBinary` (a `#!/bin/sh` stand-in for a binary on `PATH`), `freePorts` and `optedIn`.
- `src/cli/cli.testing.ts`: `runCli` and `spawnCli` run the CLI from source with the preload's
  isolation; `spawnCli` does not block, for a test whose own process serves the child.
- `src/core/run-registry.testing.ts` builds `runs.json` entries; `src/docker/fake-docker.testing.ts`
  and `src/container-runtime/fake-runtime.testing.ts` stand in for container runtimes.

`bun run lint` runs its steps side by side and reports every failure at once; `tsc` keeps its
incremental state in `.buncargo/tsc.tsbuildinfo`, so a repeat takes seconds. It also runs
`knip --production` with `knip.production.jsonc`, which leaves tests and `*.testing.ts` out:
production code that only a test reaches fails it. A test reaches a module through the seams it
already takes; the two test seams it allows are listed there with their reasons.

## What CI runs

`bun run ci:local` runs the jobs of `.github/workflows/ci.yml` on this machine, reading their
commands from the workflow, with `CI=true` and `GITHUB_ACTIONS=true` set and the shell's
`BUNCARGO_*` flags removed. By default that is `lint`, `unit`, `package` and `startup` (about two
minutes); a job that reaches outside the checkout runs only when named: `--job=docker` creates real
containers and writes port claims to `~/.buncargo`, `--job=frp` downloads frp and needs Go.
`--job=lint,unit` runs a subset and `--list` prints the commands. The last line is `PASS` or `FAIL:
<jobs>`. It cannot run the macOS legs of a matrix, and says which jobs have one. CI splits the suite
into two shards on each system, cut to equal time by `scripts/test-timings.json`, and the `test (…)`
checks branch protection requires only report whether `unit` and `package` passed. The macOS shards
run with `--timeout 20000 --retry 1`: hosted macOS runners stall for seconds at a time, so a 5 s
default fails whichever test is spawning or stopping processes then, and one that still fails is
tried once more. Look for a flaky test in the macOS log, where the first error stays, before calling
a pass clean.

The timings only decide which shard and worker a file goes to: a new file counts as an average one
and still runs. When the two macOS shards drift more than about 10 s apart, record them again with
`bun run test --timings=scripts/test-timings.json --update-timings`, then `bun run fmt`.

## Opt-in suites

These touch the network, real binaries or real runtimes, or wait out a real timer, so the default
run skips them. Each gates on `describe.skipIf(!optedIn("BUNCARGO_TEST_…"))`, and a flag counts only
as `=1`. A new flag joins `REAL_MACHINE_SUITES` beside `optedIn`, where the preload reads it to keep
the real `HOME`.

| Script                                   | Variable                                   | What it proves                                                                                                       |
| ---------------------------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `bun run test:integration-cloudflared`   | `BUNCARGO_TEST_CLOUDFLARED_SMOKE=1`        | A quick tunnel returns a public HTTPS URL. Cloudflare may 429; may download `cloudflared`.                            |
| `bun run test:integration-cloudflared-e2e` | `…_SMOKE=1 BUNCARGO_TEST_CLOUDFLARED_E2E=1` | `curl` through `*.trycloudflare.com` reaches the local server.                                                     |
| `bun run test:integration-hosts`         | `BUNCARGO_TEST_HOSTS=1`                    | A real mkcert mint. Needs no sudo, system trust or `:443`; may download `mkcert`.                                    |
| `bun run test:integration-proxy-idle`    | `BUNCARGO_TEST_PROXY_IDLE=1`               | The proxy keeps a quiet streamed response (SSE) open past Bun's 10s idle default. Takes ~13s: only elapsed time proves it. |
| `bun run test:integration-hosts-soak`    | `BUNCARGO_TEST_HOSTS_SOAK=1`               | Several worktrees activate in parallel, repeatedly, and every hostname attaches every time. See below.               |
| `bun run test:integration-apple`         | `BUNCARGO_TEST_APPLE_CONTAINER=1`          | The live Apple `container` runtime (macOS 26+, Apple silicon).                                                       |
| `bun run test:integration-frp`           | `BUNCARGO_TEST_FRP=1`                      | frp publishing end to end.                                                                                           |
| `bun run test:integration-prisma`        | `BUNCARGO_TEST_PRISMA=1`                   | What the Prisma 8 CLI answers against a real Postgres. The script starts the container (Docker) and passes its URL; run it when `prisma8.ts` or the Prisma version changes. |
| `bun run test:integration-shopify-cli`   | `BUNCARGO_TEST_SHOPIFY_CLI=1`              | The Shopify CLI bundle strings buncargo depends on, in 3.x and 4.x.                                                  |
| `bun scripts/verify-docker.ts`           |                                            | Disposable Docker contracts (container reuse), run by the dedicated CI job.                                          |
| `bun run verify:package`                 |                                            | The release tarball installs and works in a clean consumer.                                                          |

The worktree soak exists for the failure a single run almost never shows: a hostname that
"sometimes" does not attach in a worktree, leaving the run on `localhost:port` with no error. It
runs against a real reloader, real file locking and a real mint. Reverting either the tolerant
route wait or the bind-before-stop rebind makes it fail (3 of 20 activations fell back), which is
what makes it a regression test rather than one that always passes.

`.github/workflows/integration-cloudflared.yml` runs both cloudflared suites on manual dispatch
only.

## Startup benchmarks

Run `bun run benchmark:startup` for the regression matrix: cold and warm service starts, four concurrent runs, app-only selections, port allocation, workers, preparation, shared-checkout reuse, and cancellation. Results, violations and warnings are saved to `.buncargo/benchmarks/startup.json`, including failed runs. Each scenario in `scripts/startup-budgets.ts` has a contract and a timing budget. The contract fails the run: the phases every sample reports, and a per-platform ceiling on the subprocesses one run forks. Timings over budget only warn, since they move with the load on the machine; the budgets are the numbers in that file. CI takes five samples per worker and applies `--budget-scale=1.5` to the timing budgets. Counters include process identity subprocesses. These measure orchestration overhead with simulated containers; they do not include image pulls or external network providers. The fixture owns its watchdog sentinel and isolates both container binaries.

For smaller regressions, compare with a saved successful run on the same platform and Bun version using `--baseline=path/to/startup.json`. A timing past the default allowance of 25% or 50ms, whichever is larger, warns; `--max-regression-percent` changes the percentage. Explicit `--max-p95` and `--max-cold-p95` override the timing budgets, and `--max-subprocesses` the subprocess ceiling. Capture a baseline on the same machine under similar load.

```sh
bun scripts/benchmark-startup.ts --scenario=allocation --parallel=4 --apps=2
bun scripts/benchmark-startup.ts --scenario=reuse --same-checkout --parallel=4
bun scripts/benchmark-startup.ts --scenario=output --samples=10 --app-delay=0
bun run benchmark:startup --samples=10 --baseline=.buncargo/benchmarks/baseline.json
```

The standalone `output` scenario starts an HTTP app that prints eight large JSON records before
its `readyWhen` message. Compare `entryToHttpReadyMs` with `entryToCliReadyMs` to estimate the
delay between serving requests and reporting readiness. The benchmark polls HTTP from the
parent process and the CLI measures its own startup. Pass `--cli=path/to/dist/cli/bin.js` to
time another build with the same fixture.

For reproducible overhead measurements, run `bun run build` followed by `bun scripts/benchmark-startup.ts --samples=10 --parallel=1`. Use `--parallel=5` or `--parallel=20` for contention. The fixture uses real CLI/app processes and a fake runtime; it excludes image pulls, real database readiness, migrations, HTTPS, and external tunnel latency. Reports are generated locally and uploaded as CI artifacts; they are not checked into Git.

## Library session stress

Run `bun run test:stress-sessions` to exercise 200 sessions across four projects in one process. It checks live HTTP apps, workers, startup and ready-session cancellation, process and signal-listener cleanup, file descriptors, worker locks, registry claims, and bounded memory growth after warmup. `--sessions=1000 --concurrency=8` increases the workload; `--max-heap-growth-mib` and `--max-rss-growth-mib` set memory ceilings. The harness isolates its home directory and container binaries, and CI runs it on macOS and Linux.

## Never

- Run the sweep, the watchdog or `dev --down --all` against an isolated `HOME` while the real
  container runtime is reachable. Every real stack on the machine then looks unowned. Stub the
  adapters, or point `DOCKER_HOST` at nothing as well.
- Write to the real `~/.buncargo`, `/etc/hosts`, the clipboard or the installed hosts service.
  `bun test` gives the run a temporary `HOME` unless an opt-in suite's flag is set; those suites
  keep the real one and must move `HOME` themselves before writing state. Inject the seams
  (`copy`, `privileged`, the reloader's edges) the modules already take.
- Wait on `sleep` for a state change. Await the event, poll the condition with a deadline, or
  inject the clock.
