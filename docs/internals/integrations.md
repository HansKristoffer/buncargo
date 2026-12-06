# Integrations and stacks

User-facing guide: [integrations](../integrations.md).

`src/expo/`, `src/shopify/`, `src/supabase/` and `src/firebase/` (published as `buncargo/expo`,
`buncargo/shopify`, `buncargo/supabase`, `buncargo/firebase`) are integrations: plain
`BuncargoIntegration` objects applied by `config/integrations.ts` (`applyIntegrations`) in order before validation. It composes hooks (the
config's first), appends checks, and is idempotent (a symbol marks an applied config).

Core reaches integrations only through `appEnv`, `onAppReady`, `secretScopes`, `describeApp`,
`bannerHint`, `describe`, `exportEnv`, `setupChecks` and `commands`. Expo lives entirely there:
without `expo()` no app is Expo. Profiles may override integrations via
`profiles.<name>.integrations`, applied by `mergeProfileIntegrations` before validation: `false`
drops all integrations, an array replaces matching integrations by `name` and appends new ones,
and an object of options by name rebuilds each named integration in place through its
`withOptions(partial)`, which a factory implements as `factory({ ...options, ...partial })`
(`firebase()`, `shopify()`, `expo()`), so a profile never repeats the options it keeps. An
integration that declares `TAdds["options"]` (`{ firebase: FirebaseIntegrationOptions }`) is how
`defineDevConfig` types that object (`IntegrationOptions` → `ProfileIntegrationOptions`);
`profileIntegrationOptionsError` is the one message for a name the config lacks or an
integration without `withOptions`, thrown for the active profile and reported by validation for
every other. When a profile restricts `apps` (`"all"` does not), `resolved.activeApps` (expanded
transitively across `requiredApps` / `startAfter`) lets integrations gate env vars, credential
isolation and setup checks automatically.
`cli/integration-commands.ts` dispatches `buncargo <name> <cmd>`, preferring the configured
instance (its options) and falling back to the built-ins, so `expo sim` works without a config.

The names an integration adds reach a config's types through `BuncargoIntegration<TAdds>` and the
`integrations` tuple `defineDevConfig` infers. Before 16.0 they came from a global interface
augmentation, so importing `buncargo/firebase` anywhere made `"firebase"` legal in every config.
`TAdds` lives in a type-only `"~adds"` property; an integration typed plain `BuncargoIntegration`
adds no names.

The config's own values win over an integration's: its `env` over the integration's `env` keys, an
app it defines over one the integration adds, and an app's `staticEnv` and `envVars` over `appEnv`.
Shopify's `env` and every `appEnv` over `staticEnv` were on top until 16.0.

## Shopify

- The CLI app is `essential: false` with `p`/`g` actions and no `interactive`. A `preflight`
  (`login.ts`) trusts an unexpired stored session and otherwise runs `shopify app info --json` with
  the terminal, falling back to `auth login`; never `CI=1`, which also disables the device-code
  login.
- `link.ts` links into a scratch toml and takes only `client_id` and `name`, the rest from
  `shopify.app.toml` and the target's `dev_store_url`, because `app config link` rewrites the whole
  file from the app's bare remote config. The link fix is only offered without a valid
  `client_id`; a `CheckOutcome` may set its own `severity`, which is how an expired session warns
  while a missing one fails.
- One owner per process. The app toml's `web_directories` points at the generated
  `.buncargo/shopify/web`, whose web has the frontend's fixed `port` and runs only
  `buncargo wait --hold`. An empty `web_directories` makes Shopify CLI start every
  `shopify.web.toml`: a second API and Vite.
- `config()` is lenient without the toml, so CI and fresh clones load; the checks report it.
- `cli-contract.test.ts` (opt-in) pins the bundle strings buncargo depends on in 3.x and 4.x;
  `example/shopify-plugin` boots end to end with a fake `shopify` binary.

## Stacks

`BuncargoIntegration.stacks` is containers another CLI runs, and `ServiceConfig.external: { stack }`
the services one provides.

- They are allocated ports, URLs, env, hosts and registry rows like any service, and never reach
  the Compose model (`buildComposeModel` skips them; `environment/stacks.ts` splits them out).
- Selecting one of a stack's services selects all of them (`resolveServiceDependencies`), because
  one CLI starts them together.
- `lifecycle.ts` runs `stack.up` beside `compose up`, and `stop()` runs every stack's `down` argv,
  both under the project lifecycle lock like Compose: otherwise a sweep's `supabase stop` could
  finish just after a new run's `supabase start` returned against the still-running stack. A first
  `supabase start` can hold that lock for minutes; `stop` and a second run in the checkout wait up
  to 120s for it, and the sweep skips the project that pass.
- The claim records that argv in the run entry's `stacks` (and gives external services `stack`
  instead of `container`), so the sweep can stop a released stack after its hold with no config:
  `sweepStacks` decides with the same `decideSweep`, counting the stack as running (its containers
  carry none of our labels, so nothing lists them), clears `stacks` once stopped, and
  `finishedRuns` never retires an entry that still has some. `pendingStacks` keeps the
  watchdog alive meanwhile.
- The recorded argv starts with the checkout's own `node_modules/.bin/supabase`, which a deleted
  worktree takes with it; the spawn failed every pass and the stack stayed up for good. So
  `runStackDowns` retries the basename on `PATH`, and failing that stops the containers by the
  `composeProject` the entry records, through the Docker adapter (stopped, never removed: volumes
  stay). Docker only: no integration CLI runs on Apple's runtime.
- `stop` refuses one external service (exit 3) and runs the stacks when stopping the whole run.
- A buncargo older than this retires a stack-only entry at once, leaving that stack running as it
  would without the integration.

A stack's containers must carry `com.docker.compose.project` = `externalStackProjectName(projectName)`
(`core/ports.ts`: the name itself up to 40 characters, else a prefix plus a hash).
`classifyPortOccupant` reads that label as this run's, which is the whole ownership seam: without it
the allocator sees the stack's ports as foreign and shifts the block on every warm start. The
Supabase CLI sets the label from its project id, and cuts ids at 40 characters, which is where the
limit comes from. Compose ignores those containers on `down`: they have no
`com.docker.compose.service` label.

## Supabase

- The Supabase CLI reads every `config.toml` key from a `SUPABASE_<SECTION>_<KEY>` env var, so
  `config()` never rewrites the toml. The env builder sets the project id, the ports (unpublished
  ones as base + `portOffset`) and auth's site and redirect URLs, plus
  `SUPABASE_URL`/keys/`SUPABASE_DB_URL` for apps, and `buncargo exec -- supabase …` targets the
  checkout for free.
- The anon/service-role keys are HS256 over the CLI's fixed demo claims, signed with
  `auth.jwt_secret`, and match `supabase status` byte for byte; the publishable/secret keys are the
  CLI's local constants.
- `supabase start` on a running stack takes under a second and `migration up` with nothing to
  apply 0.3s, so neither is skipped by a check of ours.
- `stop` removes containers and keeps the volume (24s to start again), which is why the idle hold
  matters.
- An excluded container's service is not added. A stack keeps the settings it started with until it
  is stopped.

## Firebase

The Emulator Suite is a process, not containers, so it is an app rather than a stack, and it is not
held between runs. `src/firebase/index.ts` is the `buncargo/firebase` entry: the options, the
public exports and the `firebase()` hooks wiring the rest. Beside it: `emulators.ts` (pure: which
emulators, their ports and env), `project.ts` (reading `firebase.json` and `.firebaserc`, and
`functionsCodebases`, the one reader of the `functions` object-or-array), `functions-build.ts`
(`functionsBuild` and its watch), `functions-env.ts` (the Functions `.env`: values, write, rewrite,
restore), `milestones.ts`, `temp-dir.ts` (the per-checkout temp dir and hub locators),
`path-shims.ts`, `watch-path.ts`, `reload-tracker.ts`, `jvm.ts`, `pubsub.ts` and `checks.ts`. One
`firebase()` instance serves every checkout and profile that uses it, so its state is one
`FirebaseCheckout` per checkout root (`checkout-state.ts`): what `config()` settled, and the
current run's build `exec`, reload tracker, restart mark, link problem, warning flag and written
`.env`. `afterServersStop` ends that run (`FirebaseCheckouts.endRun` for its root) and keeps the
config and the tracker, which the app's milestones hold. What it depends on in `firebase-tools`
(checked against 15.34):

- Ports live only in the Firebase config (`configFile`, default `firebase.json`); there is no env
  override. `--config <file>` makes the file's directory the project directory, and
  `functions.source` is joined onto that directory, so an absolute path breaks it. The per-checkout
  copy therefore sits beside `configFile` (`firebase.buncargo.json`), not under `.buncargo/`, and
  `.firebaserc` is checked beside `configFile` before falling back to `workdir`. An unset hub, UI,
  logging, Eventarc or Tasks port makes the CLI pick a free one, so every port is written out.
- When `projectId` starts with `"demo-"` and `storage` is a multi-target array
  (`[{ target, rules }, ...]`), `generatedFirebaseConfig` collapses it to a single `{ rules }`
  object (preferring `target: "default"`, else the first entry with `rules`) so `firebase
  emulators:start --project demo-*` does not fail on missing `.firebaserc` targets.
- Adding `emulators.<name>` to the copy would make that emulator a target. Only the selected
  emulators get one, and `--only` always names them. Eventarc and Tasks are skipped by the CLI's
  target loop and only listen beside Functions, so they are safe to write whenever Functions runs.
- A web app's own code decides whether to call `connect*Emulator`, and with no variable it falls
  back to the SDK's default port, which another checkout's suite may hold. So for an emulator the
  web SDK dials that the run does not select, `unselectedEmulatorEnv` (pure) sets its variable to
  `127.0.0.1:9`, the discard port, where nothing answers. It is the default only for `demo-*`
  projects (`unselectedEmulators`), since any other id reaches the real product for what is not
  emulated, and a project may mean that.
- `webConfigEnv` writes `firebaseWebConfig(projectId)`: the emulators never check the API key, and
  the browser SDK uploads nothing without a default bucket, even to the Storage emulator, so the
  JSON carries a fake key and `<projectId>.appspot.com`.
- The suite listens on `127.0.0.1` unless `reachable` is set, and the `firebase` app declares
  that host (`anchorListenHost`): an app URL with `BUNCARGO_URL_HOST` or the LAN address refused
  the connection. With `reachable` every listener `firebase.json` gives no host binds `0.0.0.0`,
  hub and logging included: the Emulator UI's browser code opens the logging socket and each
  emulator itself. firebase-tools (13.x to 15.x) advertises a wildcard listener as `127.0.0.1`
  (`connectableHostname`) in the hub's and the UI's `/api/config`, but sends the `listen` specs
  beside it, and the UI's client (1.14) swaps a `0.0.0.0` address for `window.location.hostname`,
  so the UI works from another machine. What firebase-tools still keeps local: 14.x and 15.x
  answer the Functions emulator's `/backends` only to the UI's loopback origins
  (`getAllowedEmulatorUIOrigins`), so the UI's functions list stays empty from elsewhere; the
  hub's export refuses any request with an `Origin`. The browser's variables take the URL host
  rather than the LAN address: a page on a named `https://` host on this machine could not dial a
  plain-HTTP LAN address (mixed content), while `127.0.0.1` passes. The Firebase JS SDK's email
  sign-in against the Auth emulator and its IndexedDB persistence need no secure context
  (`crypto.subtle` is only on its Cordova redirect path), so plain HTTP on the URL host works for
  the SDK.
- The hub writes `hub-<project id>.json` in `os.tmpdir()`, and a second suite on the same id reads
  the first one's (the CLI only warns). Each checkout's suite gets its own `TMPDIR` rather than its
  own project id, so the id the apps' SDK config uses stays the project's. It is a short directory
  under the system's (`bcfb-<checkout hash>`), not under the checkout: the Functions emulator puts
  its Unix socket there, and a worktree's path pushes it past the 103-byte limit on macOS.
  `beforeServers` makes it and writes its owner marker (`.buncargo-owner.json`, naming `firebase`
  and the checkout), and the same into the `/tmp` folder holding the `project` link when that is
  another, so `gc` removes it once the checkout is deleted
  ([run registry and sweep](run-registry-and-sweep.md#checkout-temp-folders)).
- When `javaHeap` is set (`"auto"` = `clamp(floor(totalmem / 2 GiB), 1, 8)` or an explicit size
  such as `"6g"`), `appEnv` writes a `java` shim into `bin/jvm/` under the suite's temp dir
  (`path-shims.ts`) and puts it on the app's `PATH`. It execs the first other `java` on `PATH`
  with `-Xmx<size>` before the caller's arguments; firebase-tools starts the Firestore, Database
  and Storage emulators as `java` by name. Not an option variable: `JAVA_TOOL_OPTIONS`,
  `JDK_JAVA_OPTIONS` and `_JAVA_OPTIONS` each make the JVM print `Picked up …` on stderr, and the
  Storage emulator's rules runtime reports any stderr as `Unexpected rules runtime error`. A
  `-Xmx` in one of those variables wins: the shim checks them when it runs, since the app's own
  env may set one, and an argument would override it. The Pub/Sub emulator's launcher runs
  `$JAVA_HOME/bin/java` when `JAVA_HOME` is set, so then the heap also goes into
  `CLOUD_PUBSUB_EMULATOR_OPTS`, which it passes as arguments after `$JAVA_OPTS` (left out when the
  shell's option variables or `JAVA_OPTS` set `-Xmx`; a `-Xmx` only the config's env sets loses to it
  there, since `appEnv` cannot see the config's env). Without a shim (Windows,
  no `java` on `PATH`) the heap falls back to `JAVA_TOOL_OPTIONS`, echo included. When
  `process.env.JAVA_HOME` points to a missing `bin/java` executable, `appEnv` clears
  `JAVA_HOME=""` for the `firebase` app so a stale shell path never breaks emulator startup. A
  built-in `firebaseOom` capture detects JVM `OutOfMemoryError` output and logs an actionable
  warning pointing at `javaHeap`.
- firebase-tools lists the functions by loading the bundle in a separate process and gives up
  after `FUNCTIONS_DISCOVERY_TIMEOUT` seconds (10 by default; read since 13.10, older CLIs ignore
  the variable); a large bundle on a busy machine (Kanpla's 122 functions took 12–13 s) then
  leaves the emulators "ready" with no functions. So when `functions` is emulated the
  integration's `env` (not `appEnv`, which sits above the config's `env`) sets it to 60 beneath the
  config's own values, and skips it when the shell or root `.env` sets one, since the shared env
  would otherwise override the inherited value. The `firebaseDiscoveryTimeout` capture matches
  "Cannot determine backend specification" (both the 13.x timeout and 15.x's load errors) and
  warns with the variable's name.
- When `isolateCredentials` is on (default `true` for `demo-*` projects), `appEnv` sets
  `GOOGLE_APPLICATION_CREDENTIALS=""` and points `CLOUDSDK_CONFIG` at an empty `gcloud` directory
  under the checkout's emulator temp dir (created in `hooks.beforeServers`) across the `firebase`
  app, sibling apps, and `exportEnv` so developer `gcloud`/ADC sessions cannot leak into local
  demo emulators. `appEnv`, not `exportEnv`, also sets `METADATA_SERVER_DETECTION=none` (what
  firebase-tools gives its own workers): with no credentials to find, Google's auth library would
  only probe the GCE metadata server, which the egress guard blocks and logs on every start. It
  cannot hide gcloud's
  application default credentials: google-auth-library reads
  `$HOME/.config/gcloud/application_default_credentials.json` whatever `CLOUDSDK_CONFIG` says, and
  the Firebase CLI refreshes them at `oauth2.googleapis.com` on every start, a demo project
  included. Only another `HOME` would hide the file, which would also move the emulators' download
  cache, so the guard reports that block as a known harmless one instead (`harmlessEgress`). An
  empty `XDG_CONFIG_HOME` was tried and does not help: the CLI's configstore held no login, only its
  MOTD cache, whose loss made the CLI fetch the MOTD on every start. All emulator env vars, credential isolation and setup checks are automatically
  skipped when the active profile omits `"firebase"` from `activeApps`.
- `pubsubTopics`: created idempotently in parallel (bounded concurrency) against the Pub/Sub emulator
  (`src/firebase/pubsub.ts`) in `onAppReady` as soon as `firebase` reports ready, before downstream
  `startAfter` apps or `seed.afterApps` run.
- `functionsEnv`: rendered atomically with `0o600` permissions beside `functions.source` before
  servers start (`src/firebase/functions-env.ts`), combining optional Infisical scopes (fetched via
  `fetchEachScope`, the per-scope fetch-and-warn loop app secrets use too, with shell `process.env`
  overrides layered on top so local overrides reach
  `functions/.env`, and declared via `secretScopes` so `secrets check` / `prefetch-secrets` include
  them) and explicit `values`, stripping Firebase reserved keys and credentials, and backing
  up/restoring any pre-existing `.env` on `hooks.afterServersStop`.
- The Functions emulator lists the functions by loading them in a process of its own (`serveAdmin`,
  through `firebase-functions`' `#!/usr/bin/env node`), whose environment it builds: the functions'
  `.env` in 15.x (13.x passes not even that; a bundle that calls `dotenv` reads it from its cwd),
  its own variables, and `HOME`, `PATH` and `NODE_ENV`. The workers inherit the emulator's
  environment, the guard's variables included; discovery did not, so whatever the functions did on
  import went out unguarded. Two things close it when the guard covers `firebase`. `functionsEnv`
  writes the uppercase proxy variables (`ctx.egressEnv("firebase")`, `functionsEgressEnv`) last into
  the `.env`, over the config's own: firebase-tools refuses a `.env` with a lowercase key, so
  `grpc_proxy` cannot go there. And `appEnv` writes a `node` shim into `bin/guard/` under the
  suite's temp dir (`path-shims.ts`) and puts it first on the app's `PATH`, which discovery keeps:
  when `FUNCTIONS_CONTROL_API=true` (firebase-tools' mark on that process, in 13.x and 15.x) it
  exports every guard variable, and it always execs the `node` that was first on the app's `PATH`
  (`app.path`, which under `node: "project"` starts with the chosen Node, else buncargo's own)
  without the shim directories, so `NODE_USE_ENV_PROXY` takes effect at Node's start. That process
  gets none of the app's `NODE_OPTIONS`, so the shim also appends `ENV_PROXY_WARNING_OFF` to its
  own (a shell `case` keeps it once) when the wrapped `node`'s version is known to take the flag
  (`knownNodeVersion`). firebase-tools
  runs the function workers on `process.execPath` (`getNodeBinary` in
  `deploy/functions/runtimes/node`, 13.x to 15.x), so the CLI running on the chosen Node is what
  puts the workers on it. The mark keeps the shim out of every other `node`: a task that borrows the
  app's env with `egressGuard: false` gets the shim on its `PATH` too, and must stay unguarded.
  `appEnv` runs on every spawn, so a respawn that finds the proxy moved rewrites both
  (`WrittenFunctionsEnv.egressEnv`). That is why the shims are the one thing `appEnv` writes: no
  hook runs on a respawn, and the proxy's port is the spawn's. A shim is rewritten only when its
  content changed, so a read-only `buncargo env` after a run writes nothing. On every load of the
  functions firebase-tools runs `npm show firebase-functions` for the newest SDK, which the guard
  would block and log, so `bin/guard/` also holds an `npm` shim that sets `npm_config_offline=true`
  for that command alone, and only while `HTTPS_PROXY` is still the guard's (an opted-out task has
  it removed). Not an `npm_config_offline` variable: an offline `npx` would fail with `ENOTCACHED`
  where the guard names the host to allow, and the app's variables reach a task that opted out of
  the guard. The guard's shims and the `java` one have directories of their own, each on `PATH` only
  when it applies, and nothing removes a shim: `appEnv` also runs in another process of the same
  checkout (`buncargo run` of a task that borrows the app's env), whose settings may differ from
  those of the run still using the shims. A `.env` kept by `keepOnExit` is rewritten without them on
  `afterServersStop`: it outlives the proxy, and a deploy would upload it.
- `functionsBuild` (`functions-build.ts`) runs in `beforeServers` before the `.env` is written: a build that empties its
  output folder (`nx build`) would take it. A failure throws with the build's last 20 lines.
  `watch` is armed in `onAppReady` with the emulator process's signal, so a restart re-arms it and
  a stop ends it, unless the run does not watch (`IntegrationAppReadyContext.watch`, false under
  `dev --no-watch`). The functions' source folder is always ignored: the build and the `.env`
  write into it, and watched they would start the next build. Builds run one at a time through the `beforeServers` context's `exec`, a change
  during one queues one more (named after the first file it saw), and each is followed by
  `rewriteFunctionsEnv`. Each reports its start and end through `IntegrationAppReadyContext.step`
  (`functions rebuild started (<file> changed)`, `functions rebuilt in <s>`, or a `failed` step with
  the exit code and the output's last line; the 20-line tail still goes to the console). Core turns
  a step into a milestone of the app's current process, an event in its pane and log, a
  `buncargo.log` line and a stream-mode line (`reportStep` in `dev-servers.ts`), so `status`,
  `restart --wait` and `wait --step` read rebuilds the way they read the emulator's own lines. A restart of the
  `firebase` app replaces only its process (the supervisor's spawner): `beforeServers` does not
  run again, so neither does the build, and the emulator loads the bundle the watch kept current.
  An edit between the old process's exit and the new one's readiness falls in no watcher's life
  and waits for the next change.
- `inspectFunctions` is firebase-tools' `--inspect-functions=<port>` (checked in 13.31.1, 14.27.0
  and 15.37.0, identical in each): the Functions emulator runs in debug mode, the worker pool's
  `getKey` returns `~shared~` for every trigger (`FunctionsExecutionMode.SEQUENTIAL`), timeouts are
  disabled (`disabledRuntimeFeatures.timeout`), and the worker is spawned with
  `--inspect=${connectableHostname(functions host)}:<port>` before the runtime script, which is
  why `inspectorAddress` maps `0.0.0.0` to `127.0.0.1` and `::` to `[::1]`. A reload exits the
  shared pool instead of refreshing it, so a rebuild still loads the new bundle. Nothing else of
  the worker's start changes: the same `backend.bin` (the CLI's `process.execPath`), the same env
  (the emulator's plus the functions' `.env`, so the guard's proxy variables in it), and
  discovery, a separate process with `FUNCTIONS_DISCOVERY_TIMEOUT` and the `node` shim, runs as
  before. `parseInspectionPort` takes `true` (a portfinder port from 9229, shared between
  checkouts) or a number in 1024..65535; buncargo always passes a number from the block, takes a
  base up to 56535 (an offset reaches 9000), and refuses at config time what firebase-tools would
  refuse at start: a port outside that range, or a `functions` array with more than one Node.js
  codebase. It also refuses a config that defines `apps.firebase` itself: that app never gets
  the flag, and the inspector row (read from the integration's state, set only when its own app
  carries the flag) would name a port nothing listens on. The command is built once
  with base ports, so the flag reads `$FIREBASE_FUNCTIONS_INSPECTOR_PORT`, which `appEnv` sets on
  every spawn from the app's allocated port. The base port is in `extraPorts`: claimed with the
  block (another checkout's block that holds it is skipped), probed, cleared of a leftover
  holder on spawn, and waited for on stop. The row is a `describe` value, so it reaches `env`,
  `status` (`runDetailLines`), the run registry and `url`, which lists a labelled `host:port`
  but never offers it to `open`.
- Piled-up default-mode workers: firebase-tools logs no per-worker line at the default verbosity,
  so the hint is a `doctor` check (`worker-check.ts`, `fast: false`, so `dev` never runs it and
  nothing polls). It reads the registry doctor shares (`readRunsAndLiveness`) for a live run of
  the checkout whose `firebase` row is owned (`ready`/`starting`) with `stopDescendants` and a
  pid, then that suite's descendants (`readDescendantRows` in `core/process/process-table.ts`:
  on Linux only that tree, from `/proc/<pid>/task/*/children`, each process's `cmdline` and
  `VmRSS`; elsewhere one `ps -ww -eo pid=,ppid=,rss=,args=` per doctor run), and counts those whose
  command line names `functionsEmulatorRuntime`. Above 5 it warns with the count and their RSS,
  naming `inspectFunctions` and its trade-offs; with `inspectFunctions` on it reads nothing. The
  registry, the process table and the path helpers are imported inside `check()`, so they stay
  off `buncargo/firebase`'s config load.
- The Functions emulator reloads the function list itself, through chokidar on
  `<project dir>/<functions.source>` with `/(^|[/\\])\../` among its `ignored` (13.x `connect()`,
  15.x `createIgnoredFilter`). chokidar 3 and 4 test that against the absolute path, so under any
  hidden folder (`~/.t3/worktrees/…`) no change ever reloads. `watch-path.ts` plans around it in
  `config()`: `direct` when no folder on the way starts with a dot; `link` when only the project
  directory's path has one; `unfixable` when the source itself has one inside the project, or no
  place for the link is safe. For `link`, the command reads `--config "$BUNCARGO_FIREBASE_CONFIG"`
  and `appEnv` sets it on every spawn to `<link>/firebase.buncargo.json`. `beforeServers` makes (or
  keeps) the link `<emulator temp dir>/project` -> the project directory, once per run; when
  `TMPDIR` or what it resolves to has a hidden folder (macOS spells `/var/folders` as
  `/private/var/folders`), `/tmp` instead. `appEnv` writes no link or marker: it also serves the
  read-only `buncargo env --app=firebase` and `secrets ls`. A link someone deletes during a run is
  not made again by `restart firebase` (no hook runs on a respawn); the suite then cannot read its
  config until the next `buncargo dev`, an accepted edge case. firebase-tools takes the project
  directory from the `--config` path without resolving it (`detectProjectRoot`), and `Config.path()`
  refuses a source outside it, so the link stands in for the project directory, not the source
  folder. Rules files, `.firebaserc` and the functions' `.env` resolve through it;
  `--import`/`--export-on-exit` resolve against the cwd, which stays the real workdir, as do the
  kernel's cwds of the CLI and its workers that port-owner and leftover checks match. chokidar 3's
  FSEvents backend watches the real path and maps events back onto the link's. A link that cannot be
  made falls back to the real config with a warning; `unfixable` warns once, as the suite is first
  ready (it knows then whether the run watches), and with `persist` on a successful watch rebuild
  restarts the app (`IntegrationAppReadyContext.restart`; a respawn that fails is a `failed` step,
  never a rejection that would end the run). `step` and `restart` are bound to the process that
  became ready: one a restart replaced drops them, so a late "rebuilt" never lands on the new row.
  An emptying rebuild deletes the watched folder, after which chokidar sees nothing more:
  `watch.command` should keep the output folder.
- `firebaseMilestones` (`milestones.ts`) gives the app firebase-tools' own lines as `milestones` (13.x
  `emulator/controller.js` and `functionsEmulator.js`): `Starting emulators: …`, `Watching "…"
  for Cloud Functions` as `loading functions`, `Loaded functions definitions from source: a, b,
  c.` counted as `functions loaded: 3`, and its `Failed to load` and (15.x) `Failed to reload
  triggers` lines, both `failed`. That is how the integration tells `restart --wait` what the boot
  is doing without a hook of its own: core records them per process and knows nothing of Firebase.
  The two function lines also feed the checkout's `FunctionsReloadTracker` (`reload-tracker.ts`;
  one scanner per process calls `text` once per line). The emulator reloads on each debounced
  (1 s) burst of changes in `functions.source`, and reloads run side by side: Kanpla's Nx build
  writes `package.json` 4 s before `index.js`, so a reload of the old bundle starts mid-build and
  prints its "functions loaded" after the build exited, ahead of the new bundle's. After a watch
  rebuild exits 0 the tracker waits a debounce, 1.25 loads (a load timed from `Watching` to the
  first `Loaded` line of that process; a reload repeats that work: 12.3 s, then 12.1 s) and 1 s, then reports the load printed
  last since the exit as the step `functions reloaded: N (<reason>)`, or the next one when none
  came yet. Every reload that read the old bundle began before the exit, so it is in by then.
  A new build or the end of the process cancels it. Measured in Kanpla: edit to "functions
  reloaded" in about 25 s (an 8 s build, a 12 s first load).
- `doctor` warns when the Node on `PATH` is not the major `functions.runtime` (or the functions'
  `engines.node`) asks for: the CLI runs them on its own Node (`process.execPath`) and only warns
  in its output.
- `checks.ts` respects a valid `JAVA_HOME`, reads the JDK `release` file before spawning `java
  -version` asynchronously (handling legacy `1.8.x` -> `8` and modern `17.x`/`21.x`), and validates
  against the installed `firebase-tools` major version (read from `package.json` before spawning
  `firebase --version`) for all JVM emulators (`firestore`, `database`, `storage`, `pubsub`): Java
  `< 11` always fails; Java `11..20` warns on `firebase-tools` 13.x (or unknown) and fails on 14+;
  Java `>= 21` passes. CLI install hints use the checkout's detected package manager
  (`detectPackageManager`).
- The emulators' jars and zips live in the CLI's cache (`FIREBASE_EMULATORS_PATH`, else
  `~/.cache/firebase/emulators`) and are downloaded on first start, which a guarded `firebase` app
  cannot do: the egress guard refuses the download. `missingEmulatorDownloads` (pure) matches the
  cache's entry names against each selected emulator's prefix (and the UI's), and the check reads
  the run's effective guard from `CheckContext.egressGuard` (after the active profile) to fail
  rather than warn. Its fix runs `firebase setup:emulators:<name>` through
  `PackageManagerSpec.execArgs`, which never downloads a CLI, from the directory the CLI is
  installed in.
- Emulator ports are the app's `extraPorts`. They are spaced like the offset step (9099, 9199,
  9299…), so moving them by the offset alone put one checkout's Auth on the next one's Storage;
  claimed and probed with the block, a block that lands on another's emulators moves on.
- `--export-on-exit` runs on the first SIGINT/SIGTERM/SIGHUP/SIGQUIT (`commandUtils.js`,
  `processKillSignal`: `controller.onExit`, the export, then `cleanShutdown`, which logs
  `Shutting down emulators.` and stops the emulators one by one); a second signal more than 100 ms
  later skips both. The Functions emulator stops first and waits for its work queue
  (`WorkQueue.flush`, 60 s, still taking work), so a stop after a busy seed took a minute. The app
  sets `stopAgain` on that line with 2 s (the default profile's clean stop takes under a second):
  the export is done by then in 13.x, 14.x and 15.x alike, and the forced exit's leftovers are
  `stopDescendants`' and the locator rule's below. The CLI is run directly, not through
  `npx`/`bunx`, which forward the signal again, and `stopGraceMs` (60 s) stays the limit for a
  slow export.
- The JVM emulators are spawned `detached`, in their own process groups. A clean stop ends them; a
  SIGKILL after the grace runs out left them holding their ports, and leaves the hub's locator in
  the checkout's `TMPDIR`. So the app sets `stopDescendants`: its processes are recorded while it
  stops (`core/process/descendants.ts`) and whatever is left of them once it is down is stopped
  too. A JVM from a run that died with its CLI (a SIGKILLed `dev`) is the init process's by then,
  so every spawn, a restart's included, first clears a process of this checkout holding one of
  the app's `extraPorts`, as a start does one on the port itself. A suite forced out by
  `stopAgain` leaves its locator, and the next start printed "multiple instances of the emulator
  suite". firebase-tools 13 and 14 write it without a pid (15 adds one), so nothing can tell it
  from a live hub's; the app's command starts with a `find <temp dir> -maxdepth 1` that deletes
  `hub-<project>.json` and `fire_emu_*.sock` (quoted patterns: zsh aborts a line on a glob that
  matches nothing), then `exec firebase …` (not on Windows), since the temp dir is this
  checkout's alone and the suite is about to start on its ports. That runs on every spawn, a
  `restart firebase` included, which `beforeServers` never sees, and never from `exec` or
  `secrets`, which build `appEnv` while a suite runs. The sockets are the function workers',
  which no suite removes (300 had piled up in Kanpla's). `beforeServers` still removes a
  locator of any project id whose pid no longer runs (`removeStaleHubLocators` in `temp-dir.ts`).
- The data directory defaults to `.firebase-emulator-data` beside `firebase.json`, not under the
  per-checkout `.buncargo/`, which is disposable state; nothing in buncargo removes it. With
  `persist: false` there is none, so the added app sets `ephemeralData`: a restart of the suite
  empties it, and a `buncargo dev` run with `firebase` in `seed.afterApps` reruns the seed once the
  restarted suite is ready, after `onAppReady` (the Pub/Sub topics) like the first seed. The
  integration only declares the fact; core decides the rerun (`environment/seed-runs.ts`).
- `exportEnv(ctx)` shares `buildEmulatorEnv` with `env()`, publishing active emulator host vars,
  `FIREBASE_PROJECT_ID`/`GCLOUD_PROJECT`/`GOOGLE_CLOUD_PROJECT`, `unselectedEmulatorEnv`,
  `webConfigEnv`, and `publicEnvPrefix` copies to `runs.json` `exports` for cross-repo links, and
  only when `firebase` is in `ctx.selectedApps`, so a run that did not start the emulators leaves no
  dead emulator endpoints in the registry.
