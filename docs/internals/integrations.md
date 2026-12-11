# Integrations and stacks

User-facing guide: [integrations](../integrations.md) and the integration options in the
[reference](../reference.md).

`src/expo/`, `src/shopify/`, `src/supabase/` and `src/firebase/` are integrations: plain
`BuncargoIntegration` objects that `applyIntegrations` (`config/integrations.ts`) applies in order
before validation. It composes hooks (the config's first), appends checks, and is idempotent (a
symbol marks an applied config).

- Core reaches an integration only through its hooks (`appEnv`, `onAppReady`, `secretScopes`,
  `describeApp`, `bannerHint`, `describe`, `exportEnv`, `setupChecks`, `commands`). Expo lives
  entirely there: without `expo()` no app is Expo.
- A profile's `integrations` is applied by `mergeProfileIntegrations` before validation: `false`
  drops all, an array replaces by `name` and appends, and an object of options rebuilds each named
  integration through its `withOptions(partial)` (`factory({ ...options, ...partial })`), so a
  profile never repeats the options it keeps. `profileIntegrationOptionsError` is the one message
  for an unknown name or an integration without `withOptions`: thrown for the active profile,
  reported by validation for every other.
- When a profile restricts `apps`, `resolved.activeApps` (expanded across `requiredApps` and
  `startAfter`) is what integrations gate their env vars, credential isolation and checks on. An
  integration must gate on it rather than on the config's apps, or a profile that leaves its app
  out still gets its env and checks.
- `cli/integration-commands.ts` dispatches `buncargo <name> <cmd>` to the configured instance,
  falling back to the built-ins, so `expo sim` works without a config.
- The names an integration adds reach a config's types only through `BuncargoIntegration<TAdds>`
  (a type-only `"~adds"` property) and the `integrations` tuple `defineDevConfig` infers. Never a
  global interface augmentation: importing one integration anywhere would make its names legal in
  every config. An integration typed plain `BuncargoIntegration` adds no names.
- The config's own values always win over an integration's: its `env` over the integration's
  `env`, an app it defines over one the integration adds, an app's `staticEnv` and `envVars` over
  `appEnv`.

## Shopify

- The CLI app is `essential: false` with `p`/`g` actions and no `interactive`. Its `preflight`
  (`login.ts`) trusts an unexpired stored session, else runs `shopify app info --json` with the
  terminal and falls back to `auth login`. Never `CI=1`: it also disables the device-code login.
- `link.ts` links into a scratch toml and takes only `client_id` and `name` from it, because
  `app config link` rewrites the whole file from the app's bare remote config. The link fix is only
  offered without a valid `client_id`; a `CheckOutcome` sets its own `severity`, so an expired
  session warns while a missing one fails.
- One owner per process. The app toml's `web_directories` must point at the generated
  `.buncargo/shopify/web`, whose web has the frontend's fixed port and runs only
  `buncargo wait --hold`: an empty `web_directories` makes Shopify CLI start every
  `shopify.web.toml`, a second API and Vite.
- `config()` is lenient without the toml, so CI and fresh clones load; the checks report it.
- `cli-contract.test.ts` (opt-in) pins the bundle strings buncargo depends on in 3.x and 4.x;
  `example/shopify-plugin` boots end to end with a fake `shopify` binary.

## Stacks

`BuncargoIntegration.stacks` are containers another CLI runs; `ServiceConfig.external: { stack }`
are the services one provides.

- They get ports, URLs, env, hosts and registry rows like any service, and never reach the Compose
  model (`environment/stacks.ts` splits them out).
- Selecting one of a stack's services selects all of them (`resolveServiceDependencies`): one CLI
  starts them together.
- `stack.up` and every stack's `down` run under the project lifecycle lock, like Compose: otherwise
  a sweep's `supabase stop` can finish just after a new run's `supabase start` returned against the
  still-running stack. A first `supabase start` can hold the lock for minutes; `stop` and a second
  run wait up to 120 s, and the sweep skips the project that pass.
- The claim records the down argv in the entry's `stacks` (external services get `stack` instead
  of `container`), so the sweep can stop a released stack after its hold with no config.
  `sweepStacks` decides with `decideSweep`, counting the stack as running (its containers carry
  none of our labels, so nothing lists them). `finishedRuns` never retires an entry that still has
  `stacks`, and `pendingStacks` keeps the watchdog alive meanwhile.
- The recorded argv starts with the checkout's own `node_modules/.bin/supabase`, which a deleted
  worktree takes with it. `runStackDowns` therefore retries the basename on `PATH`, and failing that
  stops the containers by the entry's `composeProject` through the Docker adapter (stopped, never
  removed: volumes stay). Docker only: no integration CLI runs on Apple's runtime.
- `stop` refuses one external service (exit 3) and runs the stacks when stopping the whole run.
- A buncargo that predates stacks retires a stack-only entry at once, leaving the stack running.

A stack's containers must carry `com.docker.compose.project` = `externalStackProjectName(projectName)`
(`core/ports.ts`). `classifyPortOccupant` reads that label as this run's, which is the whole
ownership seam: without it the allocator sees the stack's ports as foreign and shifts the block on
every warm start. The 40-character limit is the Supabase CLI's cut of its project id. Compose
ignores those containers on `down`: they have no `com.docker.compose.service` label.

## Supabase

- The Supabase CLI reads every `config.toml` key from `SUPABASE_<SECTION>_<KEY>`, so `config()`
  never rewrites the toml, and `buncargo exec -- supabase …` targets the checkout for free.
- The anon/service-role keys are HS256 over the CLI's fixed demo claims signed with
  `auth.jwt_secret`, byte for byte what `supabase status` prints; the publishable/secret keys are
  the CLI's local constants.
- `supabase start` on a running stack takes under a second and `migration up` with nothing to apply
  0.3 s, so neither is skipped by a check of ours.
- `stop` removes containers and keeps the volume (24 s to start again), which is why the idle hold
  matters. A stack keeps the settings it started with until it is stopped.

## Firebase

The Emulator Suite is a process, not containers, so it is an app (not a stack) and is not held
between runs. One `firebase()` instance serves every checkout and profile that uses it, so its
state is one `FirebaseCheckout` per checkout root (`checkout-state.ts`); `afterServersStop` ends
the run's part and keeps the config and the reload tracker, which the app's milestones hold.
Modules carry their own firebase-tools rationale in their headers (`path-shims.ts`,
`watch-path.ts`, `reload-tracker.ts`, `temp-dir.ts`, `worker-check.ts`); what follows is what
spans them. firebase-tools facts were checked against 13.x to 15.x.

### The generated config

- Ports live only in the Firebase config; there is no env override. For in-repo configs,
  `--config <file>` makes the file's directory the project directory and joins `functions.source`
  onto it, so the per-checkout copy (`firebase.buncargo.json`) sits beside `configFile`, not under
  `.buncargo/`, and `.firebaserc` is looked up beside `configFile` before `workdir`. When running
  from an external config (`ctx.external` / `usesExternalProjectState`), `firebase.buncargo.json`
  lives in `~/.buncargo/external/<workspaceId>/firebase/firebase.buncargo.json` beside a
  `project` symlink pointing at the directory holding `firebase.json` (and any relative `persist`
  directory resolves into `~/.buncargo/external/<workspaceId>/`). Relative paths in `firebase.json`
  (`firestore.rules`, `firestore.indexes`, `functions.source`, `storage.rules`, etc.) are rewritten
  under `project/…` so `firebase-tools`' `Config.path()` stays inside `projectDir` while leaving
  zero files in the target checkout, and `watchPlan` still links through a dot-free temp folder for
  chokidar hot reload. (When `functionsEnv` is configured, `firebase-tools` reads `.env` only from
  `functions.source`, so buncargo temporarily writes and restores it there on stop, keeping backups
  in the external state directory.)
- Every port is written out: an unset hub, UI, logging, Eventarc or Tasks port makes the CLI pick a
  free one. Only selected emulators get an `emulators.<name>` entry (an entry makes it a target)
  and `--only` names them; Eventarc and Tasks only listen beside Functions, so they are safe
  whenever Functions runs.
- Emulator ports are spaced like the offset step (9099, 9199, 9299…), so they are the app's
  `extraPorts`, claimed and probed with the block: moving them by the offset alone would put one
  checkout's Auth on the next one's Storage.
- For `demo-*` projects a multi-target `storage` array is collapsed to one `{ rules }`, or
  `emulators:start --project demo-*` fails on missing `.firebaserc` targets.

### Hosts and the browser

- The suite listens on `127.0.0.1` unless `reachable`, and the `firebase` app declares that host
  (`anchorListenHost`): an app URL on `BUNCARGO_URL_HOST` or the LAN address is refused otherwise.
- With `reachable`, every listener binds `0.0.0.0`, hub and logging included, because the Emulator
  UI's browser code opens the logging socket and each emulator itself. firebase-tools advertises a
  wildcard listener as `127.0.0.1` but sends the `listen` specs beside it, and the UI swaps
  `0.0.0.0` for `window.location.hostname`, so the UI works remotely. Two things stay local in
  firebase-tools: the Functions emulator answers `/backends` only to the UI's loopback origins
  (`getAllowedEmulatorUIOrigins`), and the hub's export refuses any request with an `Origin`.
- The browser's variables take the URL host, not the LAN address: a page on a named `https://` host
  cannot dial a plain-HTTP LAN address (mixed content), while `127.0.0.1` passes. The JS SDK's email
  sign-in and IndexedDB persistence need no secure context, so plain HTTP works for the SDK.
- An emulator the web SDK dials but the run does not select gets `127.0.0.1:9`
  (`unselectedEmulatorEnv`), because app code with no variable falls back to the SDK's default
  port, which another checkout's suite may hold. Default only for `demo-*`: any other id reaches the
  real product for what is not emulated, and a project may mean that.
- `firebaseWebConfig` carries a fake API key (the emulators never check it) and
  `<projectId>.appspot.com`: the browser SDK uploads nothing without a default bucket, even to the
  Storage emulator.

### The suite's temp dir and its leftovers

- The hub writes `hub-<project id>.json` in `os.tmpdir()`, and a second suite on the same id reads
  the first's (the CLI only warns). So each checkout's suite gets its own `TMPDIR`, not its own
  project id, which the apps' SDK config must keep. It is short and under the system's
  (`temp-dir.ts` says why); `beforeApp` writes its owner marker, and the same into the `/tmp`
  folder holding the project link, so `gc` removes both once the checkout is deleted
  ([run registry and sweep](run-registry-and-sweep.md#checkout-temp-folders)).
- The JVM emulators are spawned `detached`, in their own process groups, and outlive a SIGKILLed CLI
  on their ports. So the app sets `stopDescendants`, and every spawn (a restart's included) first
  clears a process of this checkout holding one of its `extraPorts`: a JVM from a run that died with
  its CLI is the init process's by then, and only its port names it.
- A suite forced out by `stopAgain` leaves its locator, and the next start prints "multiple
  instances of the emulator suite". 13.x and 14.x write it without a pid, so nothing tells it from a
  live hub's. `beforeApp` (called on both initial start and respawn via `{ respawn: true }`) removes
  stale `hub-<project>.json` locators and leftover `fire_emu_*.sock` sockets in pure JS
  (`removeStaleHubLocators`), so the app's command launches directly with `exec firebase …` without
  forking `find`. `appEnv` sets `NODE_COMPILE_CACHE` to `~/.buncargo/cache/node-compile` unless the
  caller already configured `NODE_COMPILE_CACHE` or `NODE_DISABLE_COMPILE_CACHE`.
- The data directory defaults to `.firebase-emulator-data` beside `firebase.json`, never under the
  disposable `.buncargo/`; nothing in buncargo removes it. With `persist: false` the app sets
  `ephemeralData`; core decides the seed rerun (`environment/seed-runs.ts`), the integration only
  declares the fact.

### `appEnv` and the shims

- `appEnv` runs on every spawn and also in read-only commands (`buncargo env --app=firebase`,
  `secrets ls`) and in other processes of the checkout (`buncargo run` of a task borrowing the app's
  env). So it writes nothing but the `PATH` shims, rewrites a shim only when its content changed,
  never removes one, and never makes the project link or marker (`beforeServers` does). The shims
  are the one write because no hook runs on a respawn, and the egress proxy's port is the spawn's.
- Each shim kind (`bin/guard/` for `node` and `npm`, `bin/jvm/` for `java`) has its own directory,
  on `PATH` only when it applies. The `node` shim execs the `node` first on the app's `PATH` without
  the shim directories (the chosen Node under `node: "project"`), and acts only when
  `FUNCTIONS_CONTROL_API=true`, so a task with `egressGuard: false` that borrows the app's env stays
  unguarded. firebase-tools runs the workers on its own `process.execPath` (`getNodeBinary`), so the
  CLI running on the chosen Node is what puts the workers on it.
- Discovery's environment is built by firebase-tools (the functions' `.env` in 15.x, its own
  variables, `HOME`, `PATH`, `NODE_ENV`), so guard variables reach it two ways: the `node` shim, and
  `functionsEnv` writing the uppercase proxy variables last into the `.env` (firebase-tools refuses
  a lowercase key, so `grpc_proxy` cannot go there). A `.env` kept by `keepOnExit` is rewritten
  without them on `afterServersStop`: it outlives the proxy, and a deploy would upload it.
- `javaHeap` and `javaFlags` (default `["-XX:ActiveProcessorCount=2", "-XX:TieredStopAtLevel=1"]`,
  opt-out with `javaFlags: false`) go through the `java` shim as arguments, never an option variable
  (the shim's header says why). Under `javaHeap: "auto"` or a per-emulator object, the shim inspects
  its arguments to choose `-Xmx` per emulator (`1g..2g` for Firestore, `512m` for Pub/Sub, Storage
  and Realtime Database under `"auto"`). A `-Xmx` or matching `-XX:` flag in `JAVA_TOOL_OPTIONS`,
  `JDK_JAVA_OPTIONS`, `_JAVA_OPTIONS` or the caller's own arguments still wins, checked when the shim
  runs, since the app's own env may set one. The Pub/Sub launcher runs `$JAVA_HOME/bin/java` when
  `JAVA_HOME` is set, so then its heap and `javaFlags` also go into `CLOUD_PUBSUB_EMULATOR_OPTS`
  (respecting `JAVA_OPTS` and the JVM option variables). Without a shim (Windows, no `java` on `PATH`)
  only the fallback heap uses `JAVA_TOOL_OPTIONS`, `Picked up …` included. A `JAVA_HOME` without a
  `bin/java` is cleared for the app, since a stale one breaks the Pub/Sub and Firestore emulators even
  with a working `java` on `PATH`.
- `isolateCredentials` cannot hide gcloud's application default credentials: google-auth-library
  reads `$HOME/.config/gcloud/application_default_credentials.json` whatever `CLOUDSDK_CONFIG` says,
  and the CLI refreshes them at `oauth2.googleapis.com` on every start. Only another `HOME` would
  hide the file, which would also move the emulators' download cache, so the egress guard reports
  that block as harmless (`harmlessEgress`). An empty `XDG_CONFIG_HOME` does not help either: the
  CLI's configstore holds only its MOTD cache, whose loss makes it fetch the MOTD on every start.
  `METADATA_SERVER_DETECTION=none` is set in `appEnv` only (what firebase-tools gives its own
  workers): with no credentials, Google's auth library would only probe the metadata server, which
  the guard blocks and logs on every start.
- `FUNCTIONS_DISCOVERY_TIMEOUT` goes in the integration's `env`, not `appEnv` (which sits above the
  config's `env`), and is skipped when the shell or root `.env` sets one, since the shared env would
  otherwise override the inherited value.

### Functions builds, reloads and the watch

- `functionsBuild` runs in `beforeApp` (initial start only, not respawns) before the `.env` is
  written: a build that empties its output folder (`nx build`) would take it. Because Firebase uses
  `beforeApp` instead of `hooks.beforeServers`, it never blocks container/app overlap. When
  `functionsBuild.watch.paths` are configured and their mtime/size fingerprint matches the last
  successful build stamp (`firebase-functions-build.stamp.json`) with output present, the initial
  build is skipped. The functions' source folder is never watched: the build and the `.env` write
  into it and would trigger the next build.
- A restart of the `firebase` app calls `beforeApp({ respawn: true })`, which cleans stale hub
  locators and `fire_emu_*.sock` without rerunning `functionsBuild`: the watch keeps the bundle
  current while the run lives. An edit between the old process's exit and the new one's readiness
  falls in no watcher's life and waits for the next change.
- `onCapture` listens for `firebasePubsubReady` to start `ensurePubsubTopics` (concurrency 32) as
  soon as Pub/Sub opens its port in parallel with Functions discovery, and `onAppReady` awaits that
  promise (linked to `app.signal`). `firebaseFunctionsLoadFailed` captures `Failed to load function
  definition from source` so `onAppReady` rejects with an actionable error instead of reporting the
  suite healthy.
- `step` and `restart` handed to `onAppReady` are bound to the process that became ready, so a late
  "rebuilt" from a replaced process never lands on the new row. A respawn that fails is a `failed`
  step, never a rejection that ends the run.
- firebase-tools' watcher ignores every absolute path with a dot-folder (`watch-path.ts`). The
  link stands in for the project directory, not the source folder, because firebase-tools takes the
  project directory from the `--config` path unresolved and refuses a source outside it.
  `--import`/`--export-on-exit` resolve against the cwd, which stays the real workdir, as do the
  kernel cwds that the port-owner and leftover checks match. The link goes under `/tmp` when
  `TMPDIR` resolves through a hidden folder. An emptying rebuild deletes the watched folder, after
  which chokidar sees nothing more: `watch.command` must keep the output folder.
- Core knows nothing of Firebase's boot: `firebaseMilestones` turns firebase-tools' own lines into
  milestones, which is how `restart --wait` and `wait --step` follow it. Reloads run side by side and
  a multi-second build starts a reload of the old bundle mid-build, so "functions reloaded" comes
  from `reload-tracker.ts`'s timing rule, not the first "Loaded" line after a build.

### Inspector, workers and stopping

- `inspectFunctions` maps to `--inspect-functions=<port>`: firebase-tools then runs every trigger in
  one shared worker (`getKey` returns `~shared~`), disables timeouts, and spawns the worker with
  `--inspect=<connectable host>:<port>` (hence `inspectorAddress` maps `0.0.0.0` and `::` to
  loopback). A reload exits the shared pool, so a rebuild still loads the new bundle. buncargo always
  passes a number from the block, and refuses at config time what firebase-tools would refuse at
  start (a port outside 1024..65535, a `functions` array with more than one Node.js codebase), plus
  a config that defines `apps.firebase` itself: that app never gets the flag, and the inspector row
  would name a port nothing listens on. The command is built with base ports, so the flag reads
  `$FIREBASE_FUNCTIONS_INSPECTOR_PORT`, set per spawn by `appEnv`.
- Without `inspectFunctions`, firebase-tools starts one worker per function and never retires one,
  and logs nothing per worker, so the hint is a `doctor` check (`worker-check.ts`, `fast: false`, so
  `dev` never runs it). Its registry, process-table and path imports stay inside `check()`, off
  `buncargo/firebase`'s config load.
- `--export-on-exit` runs on the first signal; a second one more than 100 ms later skips the export
  and the Functions emulator's 60 s queue flush. `stopAgain` on `Shutting down emulators.` therefore
  comes after the export in every supported version. The CLI must run directly, not through
  `npx`/`bunx`, which forward the signal again, and `stopGraceMs` (60 s) stays the limit for a slow
  export.
- The emulators' jars are downloaded on first start, which the egress guard refuses, so the cache
  check fails (not warns) when the run's effective guard covers `firebase`
  (`CheckContext.egressGuard`, after the active profile). Its fix uses `PackageManagerSpec.execArgs`,
  which never downloads a CLI.
- The CLI runs functions on its own Node and only warns about a runtime mismatch in its output, so
  `doctor` checks the Node against `functions.runtime` / `engines.node`.
- `exportEnv` publishes only when `firebase` is in `ctx.selectedApps`, so a run that did not start
  the emulators leaves no dead endpoints in `runs.json`.
