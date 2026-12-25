# Connect

What users see is [Remote services](../reference.md#remote-services).

## Client

- `src/core/connect/` owns frp sharing. `cli/dev-connect.ts` registers per-run recipient intent
  only when `BUNCARGO_CONNECT_TOKENS` is configured; the run registry remains the lifecycle
  authority. The coordinator supervises one publisher per run and private receiver visitors, with
  guarded children and 45-second leases. Tokens never reach child app environments (see
  `child-env.ts` in [shared core](./core.md)).
- A run writes its intent before it calls the launcher. `coordinator-state.ts` owns the intents
  directory and the intent's shape (`readIntents`, guarded); the coordinator skips a file that is
  not one. An idle coordinator decides to exit under the `connect-launch` lock, after one more look
  for intents, and first writes `ready: false`; the launcher adopts only a ready coordinator and
  otherwise starts a new one. Exiting outside that lock leaves a run that registered in the last
  refresh interval unshared for its whole lifetime.
- `buncargo connect status|tcp|disconnect` write no intent, so the coordinator they adopt can
  still leave before the request lands: `requestCoordinator` ensures it again and resends once,
  only when the connection was refused or reset, never for an error the coordinator answered.
- A run ensures its coordinator again every 10 seconds (`keepCoordinator` in `cli/dev-connect.ts`),
  because a killed or crashed coordinator would otherwise leave the run's targets unshared until the
  run restarts. One ensure launches at most three coordinators that go away before they report,
  then fails; the run warns once per outage.
- `connect/publisher.ts` gates loopback targets against process birth identity and lease expiry.
  frp owns HTTP/SSE/WebSocket and STCP transport. Browser actions open validated public URLs; TCP
  actions receive local visitor addresses. Shared local and remote menu rows stay in Swift's
  existing target components.

## Relay

`server/connect/` is the encrypted SQLite directory and the mandatory frps authorization plugin;
`server/deploy/` owns the pinned release artifact and the Hetzner deployment. Credentials and
deploy secrets: [releasing](../releasing.md#credentials-and-state).

- The production stack runs on Hetzner at `178.104.193.175`: Caddy on HTTPS 443, frps on TLS TCP
  7000, private HTTP routing on 8080, the directory API on loopback 8081 and authorization hooks on
  loopback 8082. The apex and wildcard DNS-only A records point at it; no record or certificate is
  created per worktree.
- Before first activation, provision `/etc/buncargo-connect/cloudflare.token`, root-owned mode 600,
  with Zone DNS Edit and Zone Read scoped to `hanskristoffer.dk`. Caddy's pinned Cloudflare DNS
  module obtains and renews the apex and wildcard certificates; a systemd timer copies renewed apex
  certificates to frps and restarts it when needed. Clients verify the relay's certificate against
  their CA bundle.
- `server/deploy/build.sh <artifact-directory>` runs on Linux x64 and builds the directory
  executable, Caddy with its DNS module, and verified frps, with checksums and a commit id. It keeps a
  `caddy` already in that directory, which is how CI skips the compile. Deploy it
  under `/opt/buncargo-connect/releases/<commit>` and run its `activate.sh` as root. The current
  symlink changes atomically and a failed activation rolls back to the previous healthy artifact;
  a first activation with no previous artifact fails closed.
- The installer creates a persistent storage encryption key in `/etc/buncargo-connect/server.env`,
  which only the directory unit loads. Back it up together with the SQLite database: without the key
  the database is unreadable. The daily `buncargo-backup.timer` uses SQLite's backup API, checks
  integrity and keeps seven days under root-only `/var/backups/buncargo-connect`; `systemctl start
  buncargo-backup` takes one now. Copy snapshots off the server for disaster recovery, and limit
  backup access to the operator.
- Restore the key and the database together; startup invalidates publication leases, so restored
  runs revalidate. To restore: stop `buncargo-directory`, replace `server.env` and
  `directory.sqlite` with a matching snapshot, remove the stopped database's `-wal`/`-shm` files,
  restore ownership to `buncargo-connect` and mode 600, start the directory and run the
  authenticated smoke test.
- Logs: `journalctl -u buncargo-directory -u buncargo-frps -u buncargo-caddy`. Never enable
  credential-bearing debug logging. Directory bodies are bounded, identities and publications are
  quota-limited, the API rate-limits requests, and credentials and database metadata are encrypted
  at rest. Keep the admin and hook ports closed externally; restrict SSH with the host firewall and
  allow public TCP 443 and 7000 in both the host and the Hetzner firewall.
- The server is a single point of failure with no alternate transport. When it fails, local
  development continues and sharing leases expire; deployments and certificate renewals can
  reconnect clients.

## Verification

- `bun run test:integration-frp` starts real pinned frps and frpc with local TLS certificates and
  exercises authorization, hostname routing, streaming, WebSockets, private TCP and gate closure.
  It needs OpenSSL but no production secrets. The ordinary suite covers directory credentials,
  grants, expiry and process guards; Swift fixtures validate the wire contract and action URLs.
- `bun scripts/verify-connect-compression.ts <caddy-binary>` tests the production Caddy handlers on
  loopback: gzip/zstd negotiation, exact decoded source bytes, identity, binary and already encoded
  responses, and immediate uncompressed SSE. CI runs it against the built deployment binary, and
  the release smoke repeats the compression and streaming checks through public HTTPS.
- Release publication waits for the server deployment gate ([releasing](../releasing.md)).
