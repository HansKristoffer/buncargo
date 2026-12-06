# buncargo playground

A runnable mini project inside the buncargo repository: a Bun API, a Vite frontend and Postgres, all described by `dev.config.ts`. Use it to check the CLI, Compose generation, env injection and dev servers by hand.

## Prerequisites

- [Bun](https://bun.sh) (the version in the root `package.json` `packageManager`)
- Docker (for Postgres)

## Run this checkout's source

`dev.config.ts` imports `../../src`, so the CLI runs straight from this checkout's TypeScript with no build. Install once, then run everything from this directory, so `dev.config.ts` and the workspace root resolve:

```bash
cd example/playground
bun install
bun ../../src/cli/bin.ts dev
```

Every other command works the same way (`bun ../../src/cli/bin.ts status --json`, `wait --app=api`, `stop`). The [`verify-buncargo`](../../.agents/skills/verify-buncargo/SKILL.md) skill is the agent version of this loop.

Expected behavior:

- Docker Compose is generated under `.buncargo/docker-compose.generated.yml` (relative to this folder; this directory is the workspace root because `package.json` declares `workspaces`).
- Postgres is on host port 5433 by default, moved by the checkout's offset, so the demo can run next to another Postgres on 5432.
- `api` serves `GET /health` and `GET /api/hello` on the computed `API_PORT` (3010 without a worktree offset).
- `web` serves the Vite app on `WEB_PORT` (5199 without an offset) and calls the API through `VITE_API_URL` from `envVars`. Vite is bound to `127.0.0.1` so IPv4 health checks and `curl http://127.0.0.1:…` work reliably on macOS.

Stop with `Ctrl+C`, or `bun ../../src/cli/bin.ts stop` from another terminal.

## Run the built package

The `bun run dev`, `dev:up` (containers only) and `dev:down` scripts use `bunx buncargo`, the `buncargo` dependency declared as `file:../..`: the built `dist/`, as a consumer would get it. Run `bun run build` from the repository root first, and `bun install` here again after every rebuild: Bun snapshots the `file:` package, and its hashed `dist/` chunks go stale otherwise (`Cannot find module '../index-….js'`).

A copy outside this repository imports `buncargo` instead of `../../src`:

```ts
import { defineDevConfig, service } from "buncargo";
```

## Public tunnels (optional)

The `api` app sets `expose: true`, so you can try Cloudflare Quick Tunnels.

```bash
bun ../../src/cli/bin.ts dev --expose       # tunnel all expose:true targets (here: api)
bun ../../src/cli/bin.ts dev --expose=api   # tunnel only api
```

On first use, `cloudflared` is downloaded unless it is already cached.

See [`example/README.md`](../README.md) for conventions.
