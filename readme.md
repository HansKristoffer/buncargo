# Buncargo

A Bun-first development environment toolkit. Define Docker services, app servers, ports, env, migrations, and tunnels in one typed `dev.config.ts`.

![BuncargoBar showing a running project, its apps and services](https://raw.githubusercontent.com/HansKristoffer/buncargo/main/buncargo-topbar.png)

*[BuncargoBar](https://github.com/HansKristoffer/buncargo/blob/main/menubar/README.md), the optional menu bar app: every running project, worktree, app and service. Open a URL, copy a connection string, or stop one of them.*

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
- **Prisma integration** (7 and 8): `bunx buncargo prisma` with the right `DATABASE_URL`, and `buncargo predeploy` to migrate and seed before a deploy
- **Egress guard**: `egressGuard` puts guarded apps and tasks behind a loopback proxy that blocks outside hosts not on its allowlist, so dev credentials cannot reach an outside API by accident. It works through the proxy variables only: a client that opens its own connections (its own undici `Pool`, as `@elastic/transport` does) goes around it, so keep such credentials out of guarded runs (an Infisical scope's `exclude`). See [egress guard](docs/reference.md#egress-guard)
- **Named HTTPS URLs**: opt-in `https://api.myapp.localhost` via a shared loopback proxy (mkcert + `:443`), or on a remote machine `https://<machine>.ts.net:<port>` through Tailscale Serve with `BUNCARGO_HOSTS=tailscale`
- **Watchdog**: one sweeper per machine removes containers once their run has ended, their checkout is deleted, or they are left stopped
- **Run registry + menu bar app**: every active run in `~/.buncargo/runs.json`, surfaced by `buncargo runs` and BuncargoBar
- **Engine checks**: optional `buncargo/engine-checks` subpath for import-graph (`import type` + dynamic `import()`) and TypeScript AST checks (`no-unlisted-cast`, `no-default-switch`, `capability-owner`, `brand-owner`) wired via `check.gates`. See [engine checks](docs/reference.md#engine-checks)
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

Add `integrations: [expo()]` (from `buncargo/expo`): every app whose `devCommand` runs `expo` then gets `RCT_METRO_PORT`, so each worktree's Metro listens on its own port instead of asking for 8081. See [Expo and the iOS simulator](docs/reference.md#expo-and-the-ios-simulator).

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
	projectPrefix: "myshop",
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

`shopify()` adds a `shopify` app running `shopify app dev`, a watcher per extension workspace, the `SHOPIFY_*` env for every process, and an exclusive lease on the dev app, so two worktrees never both rewrite its URL. Keep the `web_directories` line: without it Shopify CLI starts a second API and a second Vite beside buncargo's. `bunx buncargo setup` patches the toml. See [Shopify](docs/reference.md#shopify) for the rest, and [`example/shopify-plugin`](https://github.com/HansKristoffer/buncargo/tree/main/example/shopify-plugin) for a runnable version.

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

The Supabase CLI keeps running the local stack (`bun add -d supabase`, then `supabase init`); buncargo gives each checkout its own copy under its own project name and ports, without rewriting `supabase/config.toml`, and runs `supabase migration up` on every start. Every process gets the `SUPABASE_*` URLs and keys. See [Supabase](docs/reference.md#supabase).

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

`firebase()` runs the Emulator Suite (`bun add -d firebase-tools`, then `firebase init emulators`) as the `firebase` app, one suite per checkout: it starts the CLI on a copy of `firebase.json` with every port moved by the checkout's offset, gives every process the emulator variables, and keeps the emulators' data in `.firebase-emulator-data` across runs. A `demo-*` project never sees your Google credentials. An external config can pin its own `firebase-tools` with `firebase({ cliDir: configDir })`. See [Firebase](docs/reference.md#firebase) for Cloud Functions builds, `javaHeap`, opening the emulators from another machine, and stopping.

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

- [CLI, configuration and programmatic API reference](docs/reference.md), including the [Shopify, Supabase, Firebase and Expo integrations](docs/reference.md#integrations) and [engine checks](docs/reference.md#engine-checks)
- [Writing an integration](docs/integrations.md)
- [Remote sharing](docs/reference.md#remote-services)
- [Containers, the watchdog and cleanup](docs/reference.md#watchdog)
- [BuncargoBar](https://github.com/HansKristoffer/buncargo/blob/main/menubar/README.md)

Docker Compose is needed for Docker services; Apple container is an optional backend on supported Macs. App-only configurations can run without a container runtime.

## Upgrading

[`docs/migration.md`](docs/migration.md) lists what changed in each major version and what to do about it. Config validation names the replacement for each renamed field.

## License

MIT

## Development and releasing

See [AGENTS.md](https://github.com/HansKristoffer/buncargo/blob/main/AGENTS.md) for the workflow and checks, and [releasing](https://github.com/HansKristoffer/buncargo/blob/main/docs/releasing.md) for how versions ship.
