# Buncargo

A Bun-first development environment toolkit. Define Docker services, app servers, ports, env, migrations, and tunnels in one typed `dev.config.ts`.

![BuncargoBar showing a running project, its apps and services](https://raw.githubusercontent.com/HansKristoffer/buncargo/main/buncargo-topbar.png)

*[BuncargoBar](https://github.com/HansKristoffer/buncargo/blob/main/menubar/README.md), the optional menu bar app: every running project, worktree, app and service. Open a URL, copy a connection string, or stop one of them.*

## Why Buncargo?

Local development environments are fragile: hand-written compose files, scattered ports, and conflicts when two checkouts run at once. Buncargo is the single source of truth. It generates Compose, allocates a unique port block per project (and per worktree), starts only the services the selected apps need, and tears containers down when the CLI is gone.

## Key features

- **One config file**: services, apps, ports, URLs, migrations, [hooks](docs/reference.md#devhooks-and-hookcontext) and [profiles](docs/reference.md#checks-tasks-and-profiles)
- **Isolated checkouts**: every worktree gets its own [ports](docs/reference.md#ports-and-isolation), containers and volumes from generated Docker Compose
- **Supervised dev servers**: started in [order](docs/reference.md#startup-order), healthy ones reused, each in its own pane of a [terminal UI](docs/reference.md#output-the-tui-and-stream-mode)
- **Named HTTPS URLs**: opt-in [`https://api.myapp.localhost`](docs/reference.md#named-local-urls), or `https://<machine>.ts.net:<port>` through Tailscale
- **[Public tunnels](docs/reference.md#public-tunnels)**: opened once the backend is healthy, before the apps that need `*_PUBLIC_URL`
- **Codegen and database steps**: [tasks](docs/reference.md#checks-tasks-and-profiles) that rerun when a server boots or a file changes, [Prisma 7 and 8](docs/reference.md#prisma-7-and-prisma-8), and `buncargo predeploy`
- **[Cross-repo links](docs/reference.md#cross-repo-linking)** to another running repo's URLs and ports, and [checkout files](docs/reference.md#checkout-files) (`.env.local`) copied to every worktree
- **[Egress guard](docs/reference.md#egress-guard)**: a proxy that blocks outside hosts not on its allowlist. It works through the proxy variables only: a client that opens its own connections goes around it
- **Cleanup**: a [watchdog](docs/reference.md#watchdog) removes the containers of ended runs and deleted checkouts; `buncargo runs` and [BuncargoBar](docs/reference.md#buncargobar) show what is running
- **[Engine checks](docs/reference.md#engine-checks)**: optional import-graph and TypeScript AST gates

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
			healthEndpoint: "/health",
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

`apps` is optional: with `services` alone, buncargo only runs the containers.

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
		EXPO_PACKAGER_PROXY_URL: publicUrls.expoApp,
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

`service.postgres()`, `redis()`, `clickhouse()`, `mailpit()`, `typesense()` and `minio()` each take the options they honor; anything else is a type error. See [`ServiceConfig`](docs/reference.md#serviceconfig) for the options, and [finite jobs](docs/reference.md#portless-containers-and-finite-jobs) for a container that runs to completion on every start (`service.job()`).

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
