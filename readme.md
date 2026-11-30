# Buncargo

A Bun-first development environment toolkit. Define Docker services, app servers, ports, env, migrations, and tunnels in one typed `dev.config.ts`.

![BuncargoBar showing a running project, its apps and services](https://raw.githubusercontent.com/HansKristoffer/buncargo/main/buncargo-topbar.png)

*[BuncargoBar](menubar/README.md), the optional menu bar app: every running project, worktree, app and service. Open a URL, copy a connection string, or stop one of them.*

## Why Buncargo?

Local development environments are fragile: hand-written compose files, scattered ports, and conflicts when two checkouts run at once. Buncargo is the single source of truth. It generates Compose, allocates a unique port block per project (and per worktree), starts only the services the selected apps need, and tears containers down when the CLI is gone.

## Key features

- **Single config file**: services, apps, ports, URLs, migrations, hooks
- **Auto-generated Docker Compose**: stamped with `buncargo.*` labels
- **Port allocation**: hash of `projectPrefix` + worktree, then probe and claim the block in `~/.buncargo/offsets.json`
- **Built-in presets**: Postgres, Redis, ClickHouse
- **Dev server orchestration**: reuse healthy apps, kill own orphans, fail on foreign port owners
- **Terminal UI**: the default in a terminal (`--no-tui` for prefixed lines): every app in its own terminal pane, full-screen apps (Shopify CLI, Expo) render natively, an Overview interleaves the rest; apps `--apps` or the profile left out are listed `off`, and `r` starts one in the running run
- **Non-essential apps and logs**: `essential: false` apps stop without ending the run (`r` restarts); every run's output in `.buncargo/logs`, read with `buncargo logs`
- **Phased public tunnels**: start backend, wait for health, open tunnels, then start apps that need `*_PUBLIC_URL`
- **Checkout files**: gitignored `.env.local` files reach every worktree and clone from one copy per machine, without overwriting local edits (`buncargo files`)
- **Cross-repo linking**: each repository keeps its own `dev.config.ts`, port block and Git worktrees, and reads another running repo's live URLs, ports and exported non-secret env (`links`, `exportEnv`, `buncargo links pin`, plus `lookupRunningApp` / `lookupRunningService`)
- **Profiles**: `buncargo dev --profile=<name>` swaps the app selection (`apps: "all"` lifts a `default` limit), env, secrets, links, egress guard, tasks and integration options (`integrations: { firebase: { emulators: [...] } }`) without a `dev:*` script per combination
- **Reactive codegen tasks**: finite one-shot tasks (`tasks.<name>` with `onAppReady` or `watch`) automatically regenerate clients when local servers boot/restart or watched files change, without killing the dev session on failure
- **Prisma integration**: `bunx buncargo prisma` with the right `DATABASE_URL`, and `buncargo predeploy` to migrate and seed before a deploy
- **Egress guard**: `egressGuard` puts guarded apps and tasks behind a loopback proxy that blocks outside hosts not on its allowlist, so dev credentials cannot reach an outside API by accident. It works through the proxy variables only: a client that opens its own connections (its own undici `Pool`, as `@elastic/transport` does) goes around it, so keep such credentials out of guarded runs (an Infisical scope's `exclude`). See [egress guard](docs/reference.md#egress-guard)
- **Named HTTPS URLs**: opt-in `https://api.myapp.localhost` via a shared loopback proxy (mkcert + `:443`), or on a remote machine `https://<machine>.ts.net:<port>` through Tailscale Serve with `BUNCARGO_HOSTS=tailscale`
- **Watchdog**: one sweeper per machine removes containers once their run has ended, their checkout is deleted, or they are left stopped
- **Run registry + menu bar app**: every active run in `~/.buncargo/runs.json`, surfaced by `buncargo runs` and BuncargoBar
- **Works under AI agents**: `dev --detach` returns once the apps are up, `wait`, `logs`, `status --json`, `env --get DATABASE_URL` and `sql` answer what agents otherwise dig out of logs and `docker ps`; `buncargo help agents` is their guide

Buncargo requires Bun 1.4.4 or newer on macOS or Linux (WSL on Windows).

## Quick start

### 1. Install

```bash
bun add -d buncargo
```

### 2. Create `dev.config.ts`


```typescript
import { defineDevConfig, service } from "buncargo";

export default defineDevConfig({
	projectPrefix: "myapp",
	services: {
		postgres: service.postgres({ database: "mydb" }),
		redis: service.redis(),
	},
	apps: {
		api: {
			port: 3000,
			devCommand: "bun run dev",
			cwd: "apps/backend",
			requiredServices: ["postgres", "redis"],
			envVars: (_ports, urls) => ({
				API_BASE_URL: urls.api,
			}),
		},
		web: {
			port: 5173,
			devCommand: "bun run dev",
			cwd: "apps/frontend",
			requiredApps: ["api"],
			envVars: (_ports, urls) => ({
				VITE_API_URL: urls.api,
			}),
		},
	},
});
```

### 3. Add scripts

```json
{
	"scripts": {
		"dev": "bunx buncargo dev",
		"dev:up": "bunx buncargo dev --up-only",
		"dev:down": "bunx buncargo dev --down",
		"dev:reset": "bunx buncargo dev --reset",
		"dev:expose": "bunx buncargo dev --expose",
		"prisma": "bunx buncargo prisma"
	}
}
```

### 4. Run

```bash
bun run dev
```

## Starter recipes

### Minimal single service

```typescript
import { defineDevConfig, service } from "buncargo";

export default defineDevConfig({
	projectPrefix: "myapp",
	services: {
		postgres: service.postgres({ database: "myapp" }),
	},
});
```

### Monorepo API + Vite

```typescript
apps: {
	api: {
		port: 3000,
		devCommand: "bun run dev",
		cwd: "apps/api",
		healthEndpoint: "/health",
		requiredServices: ["postgres"],
	},
	web: {
		port: 5173,
		devCommand: "bun run dev",
		cwd: "apps/web",
		requiredApps: ["api"],
		envVars: (_ports, urls) => ({ VITE_API_URL: urls.api }),
	},
}
```

### API + Vite + Expo with tunnels

```typescript
expoApp: {
	port: 8081,
	cwd: "apps/expo",
	devCommand: "bunx expo start",
	interactive: true,
	needsPublicUrls: true,
	healthEndpoint: false,
	expose: true,
	requiredApps: ["api"],
	envVars: (ports, _urls, { localIp, publicUrls }) => ({
		// Metro inlines EXPO_PUBLIC_* from its own environment, so this
		// belongs on the Expo app. The LAN IP works in the simulator and on a
		// phone on the same network.
		EXPO_PUBLIC_API_URL: `http://${localIp}:${ports.api}`,
		...(publicUrls.expoApp ? { EXPO_PACKAGER_PROXY_URL: publicUrls.expoApp } : {}),
	}),
}
```

Add `integrations: [expo()]` (from `buncargo/expo`): every app whose `devCommand` runs `expo` then gets `RCT_METRO_PORT`, so each worktree's Metro listens on its own port instead of asking for 8081. See [Expo and the iOS simulator](#expo-and-the-ios-simulator).

```json
{
	"scripts": {
		"dev:with-api": "bunx buncargo dev expoApp",
		"dev:expose": "bunx buncargo dev expoApp platform --expose"
	}
}
```

`buncargo dev expoApp -- --clear` appends `--clear` to the attached Expo command.

### Shopify app

```typescript
import { defineDevConfig, service } from "buncargo";
import { shopify } from "buncargo/shopify";

export default defineDevConfig({
	projectPrefix: "sebprint",
	services: { postgres: service.postgres(), redis: service.redis() },
	apps: {
		api: { port: 3000, cwd: "apps/backend", devCommand: "bun run dev", requiredServices: ["postgres", "redis"], healthEndpoint: "/health" },
		platform: { port: 5173, cwd: "apps/platform", devCommand: "bun run dev", requiredApps: ["api"] },
	},
	integrations: [shopify({ config: "shopify.app.toml", frontend: "platform", backend: "api" })],
	profiles: { default: { apps: ["shopify"] } },
});
```

```toml
# shopify.app.toml: buncargo owns every process; the CLI gets one web that starts nothing.
web_directories = [".buncargo/shopify/web"]
```

`shopify()` adds a `shopify` app running `shopify app dev --config …`, started only once `platform`, `api` and every extension watcher are up. It adds a watcher per extension workspace (`apps/extension-*`, `extensions/*` with a `dev` script), each built once with its `build` script before the watcher starts. It adds `SHOPIFY_APP_URL` (the captured tunnel URL, through the capture's `env`), `SHOPIFY_API_KEY` (`client_id` from the toml), `SHOPIFY_APP_CONFIG` and `SHOPIFY_DEV_STORE` for every process, and an exclusive lease on the dev app, so two worktrees cannot both rewrite its URL. While another checkout holds it, `dev` starts everything else, says which checkout holds the lease, and offers to take it over (`--takeover` without a terminal). The `web_directories` line matters: when it is empty, Shopify CLI starts every `shopify.web.toml` it finds, a second API and a second Vite beside buncargo's. The generated web has the frontend's port and a `dev` command that only waits for it (`buncargo wait --app=platform --hold`), so the tunnel reaches buncargo's Vite through the CLI's proxy, and Vite's `/api` proxy (`buncargoVite({ proxy: { "/api": "api" } })`) reaches the API. Webhooks, the app proxy and customer-account extension calls all arrive through that one URL. `bunx buncargo setup` patches the toml, and checks the login, the link and version agreement between the tomls.

The `shopify` app is not essential: an extension build error or a lost session stops it, not the API and the frontend; fix it and press `r` in the TUI (where the CLI's own interface runs in its pane) or run `bunx buncargo restart shopify`. Before anything starts, a preflight renews an expired CLI session with the terminal, so a login never fails half-way through a run. `p` and `g` open the preview and GraphiQL from the TUI footer. `bunx buncargo shopify link --config=local` links a toml to a dev app without letting the CLI rewrite it: only `client_id` and `name` come from the linked app, everything else from `shopify.app.toml`, and the toml's `dev_store_url` is kept.

The app, preview and GraphiQL URLs are labelled captures and the admin and dev store links are the integration's `describe` rows, so `bunx buncargo url` lists them all and `bunx buncargo open "shopify admin"` or `open previewUrl` opens one. `bunx buncargo shopify env` prints the app toml. An app that reads `SHOPIFY_APP_URL` at startup sets `restartOn: ["captured.appUrl"]`. A generated file can carry the URL into an extension (see [captures](#captured-output-and-generated-files)). [`example/shopify-plugin`](example/shopify-plugin) is a runnable version, booted end to end in CI with a fake `shopify` binary.

### Supabase

```typescript
import { defineDevConfig } from "buncargo";
import { supabase } from "buncargo/supabase";

export default defineDevConfig({
	projectPrefix: "myapp",
	services: {},
	apps: {
		web: { port: 5173, devCommand: "bun run dev", requiredServices: ["supabase"] },
	},
	integrations: [supabase({ publicEnvPrefix: "VITE_", types: { output: "src/database.types.ts" } })],
});
```

The Supabase CLI keeps running the local stack (`bun add -d supabase`, then `supabase init`); buncargo gives each checkout its own copy. The stack runs under the checkout's project name and ports through the CLI's `SUPABASE_*` overrides, so two worktrees no longer share one database and `supabase/config.toml` is never rewritten. `supabase` (the API), `supabaseDb` and, when enabled in the toml, `supabaseStudio` and `supabaseMail` are services: requiring any of them starts the whole stack, and they get ports, URLs, named hosts and the TablePlus link like any other service. Every process gets `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_SECRET_KEY` and `SUPABASE_DB_URL`, plus prefixed browser copies of the first three. Auth's `site_url` points at the primary app (`siteUrlApp` to choose) and its redirect list gains every app's URLs.

Each start runs `supabase migration up`, so a pull with new migrations needs nothing else; `types` regenerates the TypeScript types when the migrations change. `functions: true` adds `supabase functions serve` as a worker, and `exclude` skips containers (`["studio", "imgproxy"]`; CI skips Studio and analytics by default). `buncargo exec -- supabase db diff` runs the CLI against this checkout's stack. A run's stack is held for the idle timeout after it exits, like containers; `dev --down` stops it, and `dev --reset` deletes its data. Settings the stack started with, such as the redirect list, change with the next start after `dev --down`.

### Next.js and Firebase

```typescript
import { defineDevConfig } from "buncargo";
import { firebase } from "buncargo/firebase";

export default defineDevConfig({
	projectPrefix: "myapp",
	services: {},
	apps: {
		web: { port: 3000, cwd: "apps/web", devCommand: "next dev", readyWhen: /Ready in/, startAfter: ["firebase"] },
	},
	integrations: [firebase({ publicEnvPrefix: "NEXT_PUBLIC_" })],
});
```

```ts
// apps/web/next.config.ts
import { withBuncargo } from "buncargo/next";
export default withBuncargo({});
```

`firebase()` runs the Emulator Suite (`bun add -d firebase-tools`, then `firebase init emulators`) as the `firebase` app, one suite per checkout. Emulator ports exist only in `firebase.json` (`configFile` to point at another config file), so buncargo writes a copy beside it, `firebase.buncargo.json`, with every port moved by the checkout's offset, and starts the CLI on that copy; the source config is never rewritten. For `demo-*` projects, multi-target `storage` arrays are normalized to a single `{ rules }` object so the emulators start without `.firebaserc` targets, and `isolateCredentials` (default `true` for `demo-*`) clears `GOOGLE_APPLICATION_CREDENTIALS` and isolates `CLOUDSDK_CONFIG` so local `gcloud` / ADC credentials never leak into demo emulators, and sets `METADATA_SERVER_DETECTION=none`, so Google's auth library stops looking for the GCE metadata server. That library still finds gcloud's application default credentials in `~/.config/gcloud` (it reads `$HOME`), and the Firebase CLI tries to refresh them on every start; behind the egress guard that call to `oauth2.googleapis.com` is blocked and logged once as harmless. Set `javaHeap: "auto"` (half of system RAM, clamped to `1g..8g`) or an explicit heap like `"6g"` to give the emulators' JVMs that `-Xmx`, through a `java` first on the app's `PATH` that passes it as an argument (a JVM option variable would make each JVM print `Picked up …`, which the Firebase CLI shows as `Unexpected rules runtime error`). When it runs the Functions emulator it sets `FUNCTIONS_DISCOVERY_TIMEOUT=60` unless the config or shell sets it, since firebase-tools gives a functions bundle only 10 s to load before it starts the emulators without any. It starts every emulator the config declares except Hosting and App Hosting, which would serve the app buncargo already runs (`emulators: [...]` to choose). The project is `.firebaserc`'s default, else `demo-<projectPrefix>`, which can never reach a real project (`projectId` to set it). To seed the emulators automatically after they boot (and support `buncargo dev --seed`), set `seed: { afterApps: ["firebase"], command: "..." }`.

Every process gets the variables `firebase emulators:exec` sets, so the Admin SDK and Google Cloud clients find the emulators on their own: `FIRESTORE_EMULATOR_HOST`, `FIREBASE_AUTH_EMULATOR_HOST`, `FIREBASE_STORAGE_EMULATOR_HOST`, `FIREBASE_DATABASE_EMULATOR_HOST`, `PUBSUB_EMULATOR_HOST`, `FIREBASE_EMULATOR_HUB` and `GCLOUD_PROJECT`, each only for an emulator that runs. The web SDK reads nothing on its own, so it gets prefixed browser copies of the emulator hosts plus `FIREBASE_FUNCTIONS_EMULATOR_HOST` and `FIREBASE_PROJECT_ID`, to pass to `connectFirestoreEmulator` and the other `connect*Emulator` calls. For a `demo-*` project, an emulator the web SDK dials (auth, Firestore, Realtime Database, Storage, Functions) that the run does not start, such as Functions in a lite profile, gets `127.0.0.1:9` (and its prefixed copies) instead of no variable, so a client fails at once instead of falling back to the SDK's default port, which may be another checkout's emulator; `unselectedEmulators: "unset" | "unreachable"` overrides the default (`"unset"` for other projects). `webConfigEnv: "NEXT_PUBLIC_FIREBASE_CONFIG"` writes the browser SDK's `initializeApp` config for the emulated project into that variable as JSON: the `projectId`, a fake `apiKey` (the emulators never check it), `authDomain: "localhost"` and `storageBucket: "<projectId>.appspot.com"`, without which the client uploads nothing, even to the Storage emulator.

**From another machine.** The emulators and the Emulator UI listen on `127.0.0.1`, so the UI's URL stays on loopback whatever `BUNCARGO_URL_HOST` says, as does that of any app bound there (`nextApp()` is, by default). Three settings open an emulator-backed Next app from another machine, over Tailscale say, at `BUNCARGO_URL_HOST`:

1. `firebase({ reachable: true })`: every emulator, the hub, the logging socket and the UI listen on `0.0.0.0` (a host `firebase.json` sets itself is kept), the browser's variables (the `publicEnvPrefix` copies and `webConfigEnv`'s `authDomain`) name `BUNCARGO_URL_HOST`, and the server-side ones (`FIRESTORE_EMULATOR_HOST`, …) keep `127.0.0.1`. Without `BUNCARGO_URL_HOST` the browser's variables stay on `127.0.0.1` too.
2. The Next app on every interface: `nextApp({ cwd: "apps/web", port: 3000, host: "0.0.0.0" })`.
3. `withBuncargo()` in its `next.config.ts`, so `next dev` accepts `BUNCARGO_URL_HOST` in `allowedDevOrigins`.

With `reachable`, anyone who can reach the machine on those ports can read and write the emulators' data: the emulators check no credentials, and a `demo-*` project has nothing to guard it but its own rules files. Turn it on per machine or per profile (`profiles.<name>.integrations.firebase.reachable`), on a network you trust. The page is plain `http://` on that host, which is no secure context: Firebase Auth's email sign-in against the emulator and its IndexedDB persistence work without one, while code of the app's own that needs one (`crypto.randomUUID`, `crypto.subtle`, the clipboard, service workers) fails.

**Cloud Functions.** `functionsBuild` builds `functions.source` before the Functions emulator starts, and again on change while it runs; the emulator reloads the bundle itself. A failed first build stops the run with the build's last lines. Each rebuild is a step of the `firebase` app (`functions rebuild started (<file> changed)`, then `functions rebuilt in <s>` or `functions rebuild failed …: exited with <code>: <last line>`), and so is the emulator's reload of the new bundle (`functions reloaded: <count>`): they go to the run's output, `firebase.log` and `buncargo.log`, `buncargo status` shows the last one, and `buncargo wait --app=firebase --step="functions reloaded"`, run right after an edit, waits for that reload (exit 3 when the build or the reload failed). Wait for it rather than firebase-tools' own `functions loaded: <count>`: the emulator reloads on every burst of writes in `functions.source`, so a build that writes its output over a few seconds (Nx writes `package.json` before `index.js`) makes it reload the old bundle mid-build and print that after the build has ended. buncargo reports the reload printed last once a debounce and a little more than one function load (timed on the emulator's first) have passed since the build exited, when every reload that began before the exit is in. Restarting the `firebase` app does not build again: the watch has kept the bundle current. `buncargo restart firebase --wait` prints each step as it happens: the emulators starting, `functions loaded: <count>` once the Functions emulator has read the bundle, ready, and a seed rerun.

firebase-tools' watcher ignores every path with a folder starting with a dot, so in a checkout under one (`~/.t3/worktrees/…`, `.claude/worktrees/…`) it never saw a rebuild. There buncargo starts the CLI through a link to the project directory in the suite's temp dir (`/tmp` when `TMPDIR` is itself under a hidden folder), and the emulator reloads as anywhere else. When no link helps (a `functions.source` with a dot folder inside the project), the start says so, and buncargo restarts the emulators after each watch rebuild while `persist` keeps their data; the restarted suite's first load is then the `functions reloaded` step. Without `persist` nothing reloads the rebuild on its own, so no such step comes: run `buncargo restart firebase`.

```ts
firebase({
	functionsBuild: {
		command: "pnpm exec nx build functions",
		// A rebuild that keeps the output folder never leaves the emulator without a bundle.
		watch: { paths: ["apps/functions/src", "libs"], command: "pnpm exec nx build functions --deleteOutputPath=false" },
	},
	functionsEnv: { secrets: { path: "/functions" } },
});
```

`functionsEnv` writes the functions' `.env` after that build, so a build that empties its folder never takes the `.env` with it, and after every rebuild. When the egress guard covers the `firebase` app, the functions are behind it while the emulator lists them too. firebase-tools loads them for that in a process of its own, which gets the `.env` (15.x) or nothing (13.x) of the emulator's environment, so the guard's variables never reached it. buncargo writes the proxy variables into the `.env`, and puts a `node` first on the `firebase` app's `PATH` that starts that process with all of them, `grpc_proxy` included, which a `.env` cannot hold, and with Node's `UNDICI-EHPA` warning turned off as in every guarded process (any other `node` on that `PATH` runs untouched). Both follow the proxy when it moves, and a `.env` kept with `keepOnExit` loses them when the run ends. `dev --no-watch` turns `functionsBuild.watch` off, and the functions' source folder never triggers a rebuild. `functionsBuild.watch.paths` are relative to `functionsBuild.cwd`, else the root (a task's `watch.paths` are relative to the task's `cwd`, an app's to its `cwd`), and `buncargo doctor` warns about one that names nothing. `buncargo doctor` warns when the Node the emulator runs the functions on is not the major `functions.runtime` (or the functions' `engines.node`) asks for. Set `node: "project"` at the top of the config, with that major in `.nvmrc`, and buncargo runs the CLI, its function workers, the other apps, tasks, `exec` and the seed on a matching install from nvm, fnm, Volta, mise or asdf ([the project's Node](docs/reference.md#the-projects-node)).

**One shared functions worker.** By default the Functions emulator starts one Node worker per function and never retires an idle one; each loads the whole bundle. With a large bundle that adds up: a 3.3 MB bundle that takes 8 s and 900 MB per worker, and a seed that touches 25 functions, made 21 workers and 15 GB. `inspectFunctions: true` starts the emulator with firebase-tools' `--inspect-functions`, its debug mode: one worker for every function, and a Node inspector on a port of the checkout's own block (9229 moved by the checkout's offset, or a base port you give: `inspectFunctions: 27150`), so two checkouts never share it. It applies only when the run starts the Functions emulator, so it fits a profile: `profiles: { functions: { integrations: { firebase: { emulators: [...], inspectFunctions: true } } } }`. `buncargo url`, `buncargo status`, `buncargo env` and the start banner show the inspector as `Functions inspector  127.0.0.1:<port>`, the address Chrome's `chrome://inspect` (Configure), VS Code's `attach` (`address` and `port`) and `node inspect` take. What it changes: executions run one at a time, so an HTTPS function that calls another function and waits for its answer waits forever; functions have no timeout; an unhandled error kills the shared worker, and the next call loads the bundle again; the emulator's "Beginning execution of" lines may name the wrong function; and the emulators report ready a few seconds later, because the worker loads the bundle up front. It pays for a large bundle that fans out to many functions (that seed: one worker under 1 GB, its 640 triggers done in a minute instead of minutes), or when you want a debugger. A config whose `functions` lists more than one Node.js codebase cannot use it: firebase-tools refuses one inspector port for several. `buncargo doctor` warns when a live suite of the checkout runs more than 5 such workers, with their count and memory (one `ps` read when you ask; nothing polls during `dev`).

The emulators' JVMs run in process groups of their own. Stopping or restarting the `firebase` app also stops those (`stopDescendants`), and every spawn, a restart's included, first clears a process of this checkout still holding one of the emulator ports, such as a JVM a killed CLI left, and a hub locator (`hub-<project>.json`) whose CLI is gone. When the CLI exits on its own while the run goes on (crashed, killed), what it left is stopped right away, and `buncargo status` says how it ended (`failed (signal SIGKILL)`, `exited (exit 0)`) rather than `stopped`.

Stopping takes seconds even right after a seed that queued hundreds of function calls: on the first SIGTERM firebase-tools exports the data, prints `Shutting down emulators.` and then waits up to a minute for the Functions emulator's queue, so buncargo sends a second SIGTERM 2 seconds after that line (`stopAgain`), which skips the wait. The export has finished by then; `stopAgainAfterMs` changes the 2 seconds, and `false` lets it wait. This holds for `stop`, `stop firebase`, `restart firebase`, Ctrl-C, the idle stop and `--takeover`.

The data survives: it is imported from `.firebase-emulator-data` on start and exported there on stop and restart, and the suite gets up to a minute to finish exporting before it is killed (`persist` to move it or turn it off, `stopGraceMs` for the time). Delete the directory to start empty. With `persist: false` the data lives only in memory, so a restart of the suite empties it: when `firebase` is in `seed.afterApps`, `buncargo dev` reruns the seed once the restarted suite is ready (`buncargo restart firebase --wait` waits for both, and `buncargo status` shows the seed). `bunx buncargo doctor` checks that the CLI, `firebase.json` and, for the Firestore, Realtime Database and Storage emulators, a compatible Java version (matching `firebase-tools` 13 vs 14+) are present, that the selected emulators' downloads are in the Firebase CLI's cache (`bunx buncargo setup` fetches missing ones with `firebase setup:emulators:<name>`, which matters behind the egress guard, where the CLI's own first download is refused), and that the data and the generated config are gitignored. The Emulator UI is the `firebase` app's URL, so `bunx buncargo open firebase` opens it. `withBuncargo()` lets `next dev` serve the page from a tailnet address, a tunnel or a named host; see [Next.js](docs/reference.md#nextjs).

### Built-in service helpers

All of `service.postgres()`, `redis()`, `clickhouse()`, `mailpit()`, `typesense()`, `minio()` accept `port`, `expose`, `healthCheck`, `serviceName`, and `docker`. Beyond that each takes only what it honors: `database` / `user` / `password` on `postgres` and `clickhouse` (their URLs carry credentials), `secondaryPort` on `clickhouse` and `mailpit`, `apiKey` on `typesense`, `user` / `password` / `buckets` on `minio` (the root credentials, `minioadmin` by default, also given to the apps as `MINIO_ROOT_USER` and `MINIO_ROOT_PASSWORD` beside `MINIO_URL`, and optional buckets created idempotently over MinIO's S3 API once it is ready, with an optional anonymous policy `"none" | "download" | "upload" | "public"`). Anything else is a type error. Use `service.custom({ ... })` for a service that needs more.

Health check defaults follow what each image can actually run: `pg_isready` on postgres, `redis-cli` on redis, in-container HTTP on clickhouse, and `tcp` on mailpit, typesense and minio, whose images ship no `wget` or `curl` to probe with. A `tcp` check emits no Compose healthcheck and is polled from the host instead; minio keeps one that bash runs, so a job can wait for it. Passing `buckets: ["app"]` (or `buckets: [{ name: "uploads", policy: "download" }]`) to `service.minio()` creates buckets directly without an extra init container, on both Docker and Apple `container`.

`service.job({ docker })` is a container that runs to completion on every start, for any custom one-shot container init task:

```typescript
redis: service.redis(),
redisInit: service.job({
	docker: {
		// A digest, not `latest`, so a warm start can skip `compose up`.
		image: "redis@sha256:0000000000000000000000000000000000000000000000000000000000000000",
		command: ["redis-cli", "-h", "redis", "CONFIG", "SET", "notify-keyspace-events", "Ex"],
		depends_on: { redis: { condition: "service_healthy" } },
	},
}),
```

An app lists the job in `requiredServices` to start after it. See [finite jobs](docs/reference.md#portless-containers-and-finite-jobs).

### Custom service

```typescript
rabbitmq: service.custom({
	port: 5672,
	healthCheck: false,
	env: { RABBITMQ_URL: "url" },
	docker: {
		image: "rabbitmq:3-management-alpine",
		ports: ["${RABBITMQ_PORT:-5672}:5672"],
	},
}),
```

## Working with AI agents

Agents get the same isolated environment per worktree as people do, and a few commands that keep them from guessing:

```bash
bunx buncargo dev --detach              # Background run; returns once the apps are up, stops after 2h idle
bunx buncargo dev --detach --json       # The same, the outcome as one JSON document
bunx buncargo dev --detach --wait-seed  # Also wait for the seed after the apps (exit 1 if it failed)
bunx buncargo wait --app=api            # Block until one app is healthy
bunx buncargo wait --app=admin --warmed # Until every path of the app's warm list compiled, even before the call
bunx buncargo wait --app=firebase --step="functions reloaded"  # After an edit: until the emulator reloaded it
bunx buncargo env --get DATABASE_URL    # Any variable the apps get
bunx buncargo sql -c "select 1" --json  # This checkout's database, nobody else's
DATABASE_URL=$(bunx buncargo sql --create-scratch=check) bun test  # A throwaway one
bunx buncargo exec --db=scratch_check -- bun test  # Every database URL pointed at it
bunx buncargo send expoApp i            # Press a key in Expo, which runs in its own terminal
bunx buncargo status --json             # Ports, containers, URLs and app states
bunx buncargo logs api --errors
bunx buncargo check                    # Biome, typecheck, gates and tests for the change
bunx buncargo stop                     # Stop this checkout's run
```

`bunx buncargo setup --agents` adds a short block to the project's `AGENTS.md` with the rules agents most often miss, pointing at `bunx buncargo help agents` (a short guide; `help agents <topic>` for the rest, and `help agents exits` for every command's exit codes). Without a terminal, `dev --reset` and `dev --down --all` refuse unless passed `--yes`.

## Documentation

- [CLI, configuration and programmatic API reference](docs/reference.md)
- [Integrations](docs/integrations.md), including Expo, Shopify, Supabase and Firebase
- [Remote sharing and relay operation](docs/frp.md)
- [BuncargoBar](menubar/README.md)
- [Container lifecycle and cleanup](docs/runtime-maintenance.md)
- [Release and recovery instructions](docs/releasing.md)

Requires Bun 1.4.4+ on macOS or Linux (Windows through WSL). Docker Compose is needed for Docker services; Apple container is an optional backend on supported Macs. App-only configurations can run without a container runtime.

## Upgrading

[`docs/migration.md`](docs/migration.md) lists what changed in each major version and what to do about it. Config validation names the replacement for each renamed field.

## License

MIT

## Development and releasing

Run `bun install --frozen-lockfile`, `bun run lint`, `bun test`, `bun run build`, and `bun run verify:package`. Startup benchmarks are reproducible CI regression checks; their generated reports stay in ignored `.buncargo/` and CI artifacts.

Squash PRs with conventional titles. Release Please proposes versions and changelogs; merge the release PR when ready to deploy the relay and publish the CLI and/or BuncargoBar. See [releasing](docs/releasing.md).
