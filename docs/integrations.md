# Writing an integration

An integration packages what one kind of project needs, so the project's `dev.config.ts` stays short. `buncargo/shopify`, `buncargo/expo`, `buncargo/supabase` and `buncargo/firebase` are the reference implementations ([`src/shopify`](https://github.com/HansKristoffer/buncargo/tree/main/src/shopify), [`src/expo`](https://github.com/HansKristoffer/buncargo/tree/main/src/expo), [`src/supabase`](https://github.com/HansKristoffer/buncargo/tree/main/src/supabase), [`src/firebase`](https://github.com/HansKristoffer/buncargo/tree/main/src/firebase)); what each does for a project is in the [reference](./reference.md#integrations). The Shopify integration is almost entirely the existing options below.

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
| `beforeApp(app, ctx, { respawn })` | right before one app spawns, on every start and restart | Setup that app needs (Firebase's functions build). It holds up that app only |
| `onAppReady(ctx)` | after one app passes readiness, before downstream waves | Post-readiness initialization against a live app (Firebase's `pubsubTopics`). `ctx.signal` ends with that process; `ctx.watch` is false under `dev --no-watch` |
| `secretScopes(ctx)` | prefetch, `secrets ls` and `secrets check` | Extra Infisical scopes fetched outside individual apps (Firebase's `functionsEnv.secrets`) |
| `exportEnv(ctx)` | publishing the run | Non-secret variables for linked checkouts; return only what the selected apps and services serve |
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
