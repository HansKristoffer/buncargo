# Example `dev.config.ts` files

Copy the closest file into your repo root as `dev.config.ts` and change `projectPrefix` and the
service and app names. [docs/reference.md](../docs/reference.md) is the full reference.

- [`minimal.dev.config.ts`](minimal.dev.config.ts): one Postgres service and its shared env
  outputs such as `DATABASE_URL`.
- [`platform.dev.config.ts`](platform.dev.config.ts): API + Vite + Expo (`interactive`,
  `needsPublicUrls`, `expo()`).
- [`custom-services.dev.config.ts`](custom-services.dev.config.ts): `service.custom(...)` for
  services without a preset.
- [`supabase.dev.config.ts`](supabase.dev.config.ts),
  [`firebase.dev.config.ts`](firebase.dev.config.ts): the readme's Supabase and Next.js + Firebase
  recipes; an app can name the services and apps an integration adds.
- [`library-sessions/`](library-sessions/): `createDevEnvironment()` sessions from code.
- [`shopify-plugin/`](shopify-plugin/): the Shopify integration.
- [`playground/`](playground/): a runnable workspace (Postgres + Bun API + Vite UI) for testing the
  CLI end to end; see its [README](playground/README.md).

Conventions:

- The examples import from `../src` so types match the branch; a real project imports `buncargo`.
- Use the presets (`service.postgres()`, `redis()`, `clickhouse()`, `mailpit()`, `typesense()`,
  `minio()`) and `service.custom(...)` for anything else. Never publish a fixed host port: a
  service's `port` is moved by each checkout's offset, and a fixed one collides across worktrees.
- Shared env (`WEB_URL`, `VITE_*`) goes on top-level `env`; app-only values on
  `apps.<name>.envVars` (computed) or `staticEnv` (constant).
- Set `healthEndpoint` on HTTP apps and `healthEndpoint: false` on workers and Metro.
- Use `requiredApps` / `requiredServices` so `--apps=web` starts only what `web` needs.
