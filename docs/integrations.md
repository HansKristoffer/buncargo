# Writing an integration

An integration packages what one kind of project needs, so the project's `dev.config.ts` stays short. `buncargo/shopify`, `buncargo/expo`, `buncargo/supabase` and `buncargo/firebase` are the reference implementations ([`src/shopify`](../src/shopify), [`src/expo`](../src/expo), [`src/supabase`](../src/supabase), [`src/firebase`](../src/firebase)).

An integration is a plain object. A function that returns one is how options get in:

```ts
import type { BuncargoIntegration } from "buncargo";

export function stripe(options: {
	app: string;
}): BuncargoIntegration<{ apps: "stripeListen" }> {
	return {
		name: "stripe",
		config: (config) => ({
			...config,
			apps: {
				...config.apps,
				stripeListen: {
					kind: "worker",
					devCommand: `stripe listen --forward-to "$${options.app.toUpperCase()}_LOOPBACK_URL/api/webhooks/stripe"`,
					startAfter: [options.app],
					captures: {
						webhookSecret: {
							pattern: /webhook signing secret is (whsec_\w+)/,
							as: "value",
							env: "STRIPE_WEBHOOK_SECRET",
							// A credential: in the run's env only, never the run registry.
							secret: true,
						},
					},
					exclusive: "stripe-listen",
				},
			},
		}),
		setupChecks: [
			{
				name: "Stripe CLI is logged in",
				fast: false,
				check: () => Bun.spawnSync(["stripe", "config", "--list"]).exitCode === 0,
				fix: "stripe login",
			},
		],
	};
}
```

## What each part does

| Member | When | Use it for |
| --- | --- | --- |
| `name` | always | Identity, and the CLI namespace: `buncargo <name> <command>` |
| `config(config, { root })` | before validation, in `integrations` order | Adding apps, services, `env`, `generatedFiles`, `options`. What it adds is validated like the rest. Keep it pure; read files relative to `root` (the checkout, not the working directory), don't start anything |
| `hooks` | beside the config's own hooks, after them | `beforeServers`, `afterServers`, `onCapture`, … |
| `setupChecks` | `dev` (fast ones), `setup`, `doctor` | Preconditions with a fix: a command, or a function (`fixDescription` says what it does) |
| `preflight` | `dev`, with the terminal, before anything starts | Steps that may need the user, such as a login. `apps` limits a step to starts that select one of them; `ctx.interactive` is false in CI and without a terminal; a step that throws stops the start |
| `commands` | `buncargo <name> <command>` | Operations on the running checkout. `ctx.loadEnv()` loads the config; skip it for commands that only read the run registry, as `expo sim` does |
| `describe(ctx)` | `buncargo env`, `status`, `url` / `open` (`url` also lists a `host:port`), the run registry, BuncargoBar | Labelled values that are not captures, such as a dev store link built from a config file. A captured value labels itself with `label` |
| `appEnv(app)` | building one app's process env, on every spawn and restart | Env for apps, beneath their own `staticEnv` and `envVars` (Expo's `RCT_METRO_PORT`, Firebase's `TMPDIR` and credential isolation). `app.egressEnv` holds the egress guard's variables when the guard covers the app |
| `onAppReady(ctx)` | after one app passes readiness, before downstream waves | Post-readiness initialization against a live app (Firebase's `pubsubTopics`). `ctx.signal` ends with that process; `ctx.watch` is false under `dev --no-watch` |
| `secretScopes(ctx)` | prefetch, `secrets ls` and `secrets check` | Extra Infisical scopes fetched outside individual apps (Firebase's `functionsEnv.secrets`) |
| `describeApp(app)` | publishing the run | Fields on an app's registry entry (Expo's `expo`, which BuncargoBar's simulator button reads) |
| `bannerHint(app)` | the startup banner | A dim hint after the app's row |
| `stacks` | a start that selects one of its services; `stop`; the sweep | Containers another CLI runs. `up(ctx)` starts them idempotently beside `compose up`; `down(...)` returns the argv that stops them, which is recorded in the run registry so the sweep can run it after the idle hold without a config. Services name it with `external: { stack }`. The CLI must label its containers `com.docker.compose.project=<externalStackProjectName(projectName)>`, or their ports read as foreign |

## Guidelines

- **Merge, don't replace.** `mergeConfigs(config, { apps, env })` composes `env` builders and merges groups; spreading `config.apps` keeps the user's apps. An app the user defines should win over one you add under the same name.
- **The user's env wins.** Put your `env` values beneath the config's own, so a user can always override one: `mergeConfigs({ ...config, env: yourEnv }, { env: config.env })`.
- **Use the existing options.** Ordering is `startAfter`, steps worth reporting from output are `milestones` (and a step the output does not show, such as a rebuild the integration runs, goes through `step()` in `onAppReady`), values from output are `captures` (with `label` to show them, `env` to export them and `secret` to keep a credential out of the run registry), files other tools read are `generatedFiles`, one-at-a-time resources are `exclusive`, one-off builds are `prebuild`, workspaces are `discoverApps`. The Shopify integration is almost entirely these.
- **Be lenient in `config()`.** A missing file (a toml in CI, a fresh clone) should leave a working config and a failing check, not a config error that breaks every command.
- **Keep checks honest about cost.** Anything that spawns a process or calls a network is `fast: false`; `dev` runs the fast ones on every start in every worktree.
- **Declare the names you add.** Type the factory's return with the apps and services `config()` adds, as `stripe()` does with `BuncargoIntegration<{ apps: "stripeListen" }>` (services go in `services`). A config that lists the integration can then name them in `requiredServices`, `requiredApps`, `startAfter`, `tasks` and `profiles`; other configs cannot.
- **Let a profile change your options.** Implement `withOptions(partial)` as your factory called again with `{ ...options, ...partial }`, and declare the options under your name in the return type (`BuncargoIntegration<{ apps: "stripeListen"; options: { stripe: { app: string } } }>`). A profile can then write `integrations: { stripe: { app: "admin" } }` instead of rebuilding the integration with every option, and `defineDevConfig` checks those options. Keep the factory free of side effects, since a profile builds it again.

## The Shopify integration, as a map

- `config()` adds the `shopify` app (a non-essential worker, `startAfter` the frontend, backend and every extension, `captures` for `Using URL:`, the preview and GraphiQL URLs and the ready line, `exclusive` on the dev app). It adds the discovered extension watchers with their `prebuild`, the `SHOPIFY_*` env, the generated `.buncargo/shopify/web/shopify.web.toml`, and the frontend as primary app.
- `hooks.onCapture` touches theme extension assets once the CLI is ready, because it often skips the first dev-preview push.
- `setupChecks`: CLI installed and in the tested version range, logged in, linked, `web_directories`, URL settings, API versions and tomls agreeing.
- `preflight`: when the `shopify` app is selected, renews an expired CLI session with the terminal before anything starts.
- The captures label themselves (app URL, preview, GraphiQL) and the app URL sets `SHOPIFY_APP_URL`, so `buncargo url` / `open` reach them.
- `commands`: `login`, `link` (a toml to a dev app, keeping its scopes, webhooks and dev store) and `env`.
- `describe`: the dev store admin link for the app, and the storefront.

## The Expo integration, as a map

- `config()` resolves which apps are Expo apps (named, or those whose `devCommand` runs `expo`).
- `appEnv` gives each one `RCT_METRO_PORT` and `EXPO_PUBLIC_BUNCARGO_WORKSPACE_ID`.
- `describeApp` records the scheme and bundle id, which `sim` and BuncargoBar read without loading the config.
- `commands.sim` opens the app in this checkout's own simulator.

## The Supabase integration, as a map

- `config()` reads `supabase/config.toml` leniently and adds `supabase`, `supabaseDb`, `supabaseStudio` and `supabaseMail` as external services of the `supabase` stack (only the enabled, non-excluded ones). Its env builder sets the `SUPABASE_*` overrides the CLI reads instead of the toml (project id, every port, `auth.site_url`, the redirect list) and the URLs and keys apps read. The keys are derived, not asked for: the anon and service-role JWTs are signed with `auth.jwt_secret`, the publishable and secret keys are the CLI's local constants.
- `stacks.supabase`: `up` runs `supabase start [-x …]`; `down` is `supabase stop --project-id <id>`, with `--no-backup` for a reset. The CLI labels its containers with the Compose project label we pass as the project id, which is what makes their ports this run's.
- A `supabase migration up --local` migration, first in the list; `hooks.afterContainersReady` regenerates types when the migrations changed.
- `setupChecks`: CLI installed, `config.toml` present and readable, Docker rather than Apple's runtime, CLI version in the tested 2.x range.
- `describe`: Studio and the mail UI, for `buncargo open`.

## The Firebase integration, as a map

- `config()` reads `configFile` (default `firebase.json`, comments allowed) and `.firebaserc` (beside `configFile`, then in `workdir`) leniently, picks the emulators to start, and adds the `firebase` app: `firebase emulators:start --config firebase.buncargo.json --project <id> --only <emulators>` with `--import`/`--export-on-exit`, ready by its "All emulators ready" line, with a 60-second `stopGraceMs` so the export finishes, `stopDescendants`, because the CLI runs the JVM emulators in process groups of their own, and `stopAgain` on `emulators: Shutting down emulators.` (2 s), the line firebase-tools prints after the export and before the Functions emulator waits up to a minute for its queue, so a second SIGTERM skips that wait (`stopAgainAfterMs`, `false` to let it wait). The app's port is the Emulator UI's (the hub's with the UI off); every other emulator port moves by the same offset. Its env builder sets the `*_EMULATOR_HOST` variables the Admin SDK reads, plus `publicEnvPrefix` copies for the web SDK. With `unselectedEmulators: "unreachable"` (the default for `demo-*` projects), each emulator the web SDK dials (auth, Firestore, Realtime Database, Storage, Functions) that the run does not start gets `127.0.0.1:9` and its copies, where nothing answers, so its clients never fall back to a default port another checkout's suite may hold (`unselectedEmulatorEnv`, pure). `webConfigEnv` names a variable for the browser SDK's `initializeApp` JSON (`firebaseWebConfig`, pure): the project id, a fake API key, `authDomain: "localhost"` and the `<projectId>.appspot.com` bucket. Pair with `seed: { afterApps: ["firebase"], ... }` to seed the emulators once they are ready. With `persist: false` the app has `ephemeralData`, so `buncargo dev` reruns that seed once a restart of the suite is ready.
- `generatedFiles` writes `firebase.buncargo.json` beside `configFile`, with every port written out and listen hosts defaulting to `127.0.0.1`, or `0.0.0.0` with `reachable: true`. The `firebase` app declares the UI's listen host as its `host` (`anchorListenHost`), so its URLs stay on loopback unless the suite is reachable. With `reachable` the env builder dials wildcard-bound emulators at `BUNCARGO_URL_HOST` for the browser's variables only (`emulatorPorts(..., { wildcardHost })`, the `publicEnvPrefix` copies and `webConfigEnv`'s `authDomain`); the server-side ones keep `127.0.0.1`. For `demo-*` projects, multi-target `storage` arrays (`[{ target, rules }, ...]`) are normalized to a single `{ rules }` object (preferring `target: "default"`, else the first entry with `rules`) so the CLI does not fail on missing `.firebaserc` targets.
- The `firebase` app lists every other emulator port as `extraPorts`, so the allocator claims and probes them with the checkout's block, and a start clears a process of this checkout still holding one.
- `appEnv` gives the `firebase` app a short temp dir of its own (`TMPDIR`), clears a broken `JAVA_HOME`, gives the emulators' JVMs `-Xmx<size>` when `javaHeap` is set (`"auto"` = half of system RAM in GiB floored and clamped to `1g..8g`, a `-Xmx` in `JAVA_TOOL_OPTIONS`, `JDK_JAVA_OPTIONS` or `_JAVA_OPTIONS` wins) through a `java` shim on its `PATH` (and `CLOUD_PUBSUB_EMULATOR_OPTS` when `JAVA_HOME` is set, since the Pub/Sub launcher then skips `PATH`), and when `isolateCredentials` is active (default `true` for `demo-*` projects) clears `GOOGLE_APPLICATION_CREDENTIALS`, sets `CLOUDSDK_CONFIG` to an empty directory under that temp dir and sets `METADATA_SERVER_DETECTION=none` across `firebase`, sibling apps, and `exportEnv`. When the egress guard covers `firebase` (`app.egressEnv`), it puts a `node` shim first on its `PATH` (`path-shims.ts`) that starts every Node the CLI runs by name with the guard's variables, and an `npm` shim that runs the CLI's `npm show firebase-functions` offline while the process is behind the guard. Everything gates automatically off `activeApps` when a profile omits `firebase`.
- `onAppReady` creates configured `pubsubTopics` idempotently against the Pub/Sub emulator before downstream `startAfter` apps or `seed.afterApps` run. `functionsBuild` runs in `hooks.beforeServers` when the run starts the Functions emulator, before `functionsEnv` writes a filtered `0o600` `.env` file beside `functions.source` (declaring any Infisical scopes via `secretScopes`; the guard's uppercase proxy variables from `ctx.egressEnv("firebase")` last) and restores/removes it in `hooks.afterServersStop`. `onAppReady` arms `functionsBuild.watch` for the life of that emulator process (not under `dev --no-watch`, which `ctx.watch` says), every rebuild writes the `.env` again, and each reports its start and end (or failure) through `ctx.step`, which core records as a milestone of the app's process. In a checkout under a hidden folder, which firebase-tools' watcher ignores, the CLI is started through a link to the project directory in the suite's temp dir (`--config "$BUNCARGO_FIREBASE_CONFIG"`, set by `appEnv`), so the emulator still reloads a rebuild; where no link helps, the start warns and a watch rebuild restarts the app (`ctx.restart`) while `persist` keeps the data. A built-in `firebaseOom` capture surfaces JVM `OutOfMemoryError` output with a `javaHeap` hint. When the Functions emulator runs, the integration's `env` sets `FUNCTIONS_DISCOVERY_TIMEOUT=60` (seconds; firebase-tools 13.10+ reads it, default 10) beneath the config's own `env`, and not at all when the shell or root `.env` sets it; a `firebaseDiscoveryTimeout` capture turns "Cannot determine backend specification" into a warning that names it. `inspectFunctions` (`true` or a base port) adds `--inspect-functions="$FIREBASE_FUNCTIONS_INSPECTOR_PORT"` to the command when the Functions emulator runs, puts the base port (9229 by default) in the app's `extraPorts` so the allocator claims and probes it with the block, sets the variable to the moved port in the `firebase` app's `appEnv` (the command is written with base ports), and adds a `Functions inspector` row (`host:port`) to `describe` and the banner hint. The app's `milestones` turn firebase-tools' lines into the steps `restart firebase --wait` prints: `Starting emulators: …`, and `Loaded functions definitions from source: …` as `functions loaded: <count>` (or its failure). A restart replaces only the emulator process: `beforeServers` does not run again, so `functionsBuild` does not either.
- `setupChecks`: CLI installed (using the repo's detected package manager in fix hints), `configFile` present and configuring an emulator, Java major version check when any JVM emulator (`firestore`, `database`, `storage`, `pubsub`) runs (parses `java -version`; fails below Java 11, warns below 21 on `firebase-tools` 13.x and fails below 21 on 14+), the Node the CLI runs on (under the top-level `node: "project"` the chosen install, else the one on `PATH`) matching the major `functions.runtime` or the functions' `engines.node` asks for (a warning; the Functions emulator runs them on the Node that runs the CLI; the fix names `node: "project"` when a matching install is there, else its install command), the data directory gitignored, CLI version in the tested 13.x to 15.x range, and the jars and zips the selected emulators (and the Emulator UI) need present in the CLI's cache (`FIREBASE_EMULATORS_PATH`, else `~/.cache/firebase/emulators`; `missingEmulatorDownloads`, pure). That last check fails when the egress guard covers the `firebase` app, since the guard would refuse the CLI's first download, and warns otherwise; its fix runs `firebase setup:emulators:<name>` for each missing one through the project's package manager (`pnpm exec firebase …`, `bunx --no-install firebase …`), from wherever the CLI is installed.
- `describe`: the Emulator UI, and the `Functions inspector` address with `inspectFunctions`.
