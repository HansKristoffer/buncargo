# Glossary

Terms whose meaning matters across buncargo. Use them this way in code, comments, docs and PRs.

## Checkouts and runs

| Term              | Meaning                                                                                                                                 |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Checkout / root   | One directory holding a `dev.config.ts`: the main clone or a worktree. Everything buncargo isolates is isolated per checkout.            |
| Worktree          | A Git worktree checkout. Its directory name joins the project identity unless the directory already carries it.                         |
| Run               | One `buncargo dev` (or library `start()`) for a checkout: its services, apps, hosts and tunnels.                                        |
| Session           | A run's entry in `~/.buncargo/runs.json`, addressed by `sessionId`. Several sessions can coexist for one root.                           |
| Claim             | Writing a run's entry before its first container exists, so the sweep never sees a fresh stack as unowned.                             |
| Release           | The run ended on purpose; its `lifecycle` is `released` and its containers wait out the idle hold for the next run to reuse.            |
| Retire            | Remove an entry because nothing is left to hold: an explicit `stop()` tore the containers down, or the sweep did.                       |
| Stop              | Tear down now. `stop()` and `buncargo stop` stop or `down` containers instead of releasing them.                                        |
| Idle hold         | How long a released run's containers are kept (`hold`). The CLI passes three minutes; `checkout` means "as long as the checkout".     |
| Owner lost        | The sweep found an unreleased owner dead (`lifecycle` `lost`). The short crash grace counts from here.                                  |
| Takeover          | Stopping another run's servers for the selected apps and spawning them here instead of reusing them.                                   |
| Reuse             | An app or service already up for this checkout is used as-is instead of started twice.                                                |
| Connected viewer  | A TUI `dev` whose apps all run in another live run of the checkout: it shows that run (`dev-attach.ts`) until `t` takes over. Not an attached app. |

## What a run starts

| Term              | Meaning                                                                                                              |
| ----------------- | -------------------------------------------------------------------------------------------------------------------- |
| Service           | A container from `services` (Postgres, Redis, a custom image), generated into the Compose model.                     |
| Preset            | A built-in service builder (`service.postgres()` …). What a service *is* comes from its preset, not its name.        |
| Stack             | Containers another CLI runs (Supabase), declared by an integration. Allocated like services, never in Compose.       |
| Job               | A service with `kind: "job"` that runs to completion during preparation.                                             |
| App               | A dev server or other process from `apps`, spawned and supervised by buncargo.                                       |
| Worker            | An app with no endpoint. Ownership is claimed per checkout so two consumers never run at once.                       |
| Essential         | The default. An app with `essential: false` is parked when it exits instead of ending the run.                        |
| Wave / layer      | Apps start in two tunnel phases; `startAfter` splits a phase into layers. Without it a phase is one layer.            |
| Attached app      | The app holding the terminal in stream mode (`interactive`). In the TUI every app has its own pseudo-terminal.       |
| Capture           | A value read from an app's output (a URL, a token), with optional `label` and `env` names.                            |
| Integration       | A plain `BuncargoIntegration` object (`expo()`, `shopify()`, `supabase()`) applied to the config before validation.  |
| Lease             | An exclusive claim on a resource held by one `dev` process machine-wide (`AppConfig.exclusive`).                      |

## Machine-wide state

| Term              | Meaning                                                                                                                       |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Runtime           | The container backend a run uses: Docker or Apple `container`. `auto` probes; an explicit choice never falls back.            |
| Sweep             | The one cleanup policy (`container-runtime/sweep.ts`): decides which unowned stacks come down. It removes volumes only on a machine's opt-in (`BUNCARGO_PRUNE_DELETED_CHECKOUTS=1`), and only deleted checkouts'. |
| Watchdog          | One background process per machine that runs the sweep on a loop.                                                             |
| Offset / port block | A checkout's ports are the config's base ports plus its offset, claimed per checkout in `~/.buncargo/offsets.json`. |
| Port claim | A checkout's (or suffixed environment's) entry in `offsets.json`: its block, and which checkout runs under its project name. A claim can give up its block (`reclaimedAt`) and stay, naming the project its volumes belong to. |
| Reclaim | A claiming start that finds every block taken marks the idle port claim started least recently `reclaimedAt` and takes its block. The claim keeps the project name; containers and volumes are untouched. A throwaway run's teardown gives up its block the same way. Not the same as releasing a run. |
| Named host        | An `https://<name>.localhost` URL served by the root hosts daemon's proxy, backed by a route in `~/.buncargo/routes.json`.     |
| Process identity  | A pid plus its birth time (`v2:` prefixed). Liveness reads an unreadable identity as alive; signalling requires a strict match. |
| BuncargoBar       | The macOS menu bar app. It reads the run registry and acts on a run only through the CLI it records (`stop`, `expo sim`, `run`); `connect` uses the locally installed CLI. |

## Checkout files

| Term          | Meaning                                                                                                                      |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Checkout file | A gitignored file every checkout needs (usually a dotenv), listed in `options.checkoutFiles`. Managed with `buncargo files`. |
| File store    | This machine's copy of a repository's checkout files, in `~/.buncargo/files/<repository key>/`.                              |
| Base          | The store content a checkout's copy was last written from; it tells local edits from store updates.                          |
