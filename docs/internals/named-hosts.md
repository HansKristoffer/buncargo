# Named hosts

`src/core/hosts/` is named `.localhost` HTTPS: hostname planning, the user-level
`~/.buncargo/routes.json`, mkcert, the loopback proxy daemon, `/etc/hosts` sync, and first-run
onboarding. Hosts reliability is a top priority because the failure is silent: a run falls back to
`localhost:port` with no error. `worktree-soak.test.ts` (opt-in) exists to catch it.

## Daemon and client

- `daemon.ts` is the server (what `hostsd.js` bundles); `daemon-client.ts` is the CLI side; they
  share only `daemon-pid.ts` and `protocol.ts`, so a run never loads the proxy. The import
  direction is one-way: the daemon must never import the client, which reaches for the service
  manifest and the container runtimes. That split keeps `dist/hostsd.js` small;
  `src/architecture.test.ts` enforces it.
- The service executes one root-owned file, `/usr/local/libexec/buncargo/hostsd-<version>.js`
  (`daemon-bundle.ts`), never `dist/cli/bin.js`: that is code-split across sibling chunks, vanishes
  when a project reinstalls dependencies, and macOS denies a root daemon any path under
  `~/Documents`. A root-owned copy also stops root executing a user-writable file.
- The daemon runs as root under launchd/systemd with a minimal `PATH` and no `HOME`;
  `privilegedDaemonEnv` injects `HOME` and `SUDO_*` so it reads the installing user's `~/.buncargo`
  and chowns what it writes back to them.
- The daemon spawns nothing. The CLI mints the leaf (`certificates.ts`), where `mkcert` resolves as
  it does interactively; the daemon notices a new fingerprint, rebinds, and reports the certificate
  gap instead of shelling out as root.
- `routes.json` is user-writable and the daemon is root, so a hostname that is not a DNS name
  (`isDnsHostname`) is dropped before it reaches the route map or `/etc/hosts`; otherwise a newline
  writes lines of anyone's choosing into the hosts file.
- `ensureHostsDaemonRunning` never starts a daemon itself: under `SO_REUSEPORT` a user-level one
  binds `:443` *successfully* beside the service and the two answer from separate route maps at
  random. The foreground `hosts daemon` refuses to start while one answers on `:443`; the
  service path does not (under `KeepAlive` an exit is just respawned).
- The daemon counts proxied requests per checkout for detached runs' idle limit
  (`proxy-activity.ts`): a map write per request, a file merge at most once a minute.

## Protocol and manifest

- One daemon serves every project on the machine, and each project talks to it from the buncargo it
  pins. `protocol.ts` holds the health exchange and the one number they agree on: `HOSTS_PROTOCOL`
  (what this daemon reports and `hosts install` records) and `MIN_HOSTS_PROTOCOL` (the oldest daemon
  this CLI works with). Stale means *below the minimum*, never "different": comparing versions or
  bundle hashes has two projects on two releases each call the other's install stale, prompt for a
  password on every run, and downgrade the daemon under each other, dropping every proxied
  websocket.
- Bump `HOSTS_PROTOCOL` when the daemon gains something a CLI will rely on, and raise
  `MIN_HOSTS_PROTOCOL` in the same change only if the CLI cannot work without it. Fields within a
  protocol are additive. A daemon change no CLI depends on needs no bump.
- `installHostsService` keeps an installed service that is newer (higher protocol, or the same one
  from a later release); `hosts install --force` replaces it.
- The manifest (`hosts-service.json`) is read forward-compatibly: a later format keeps format 2's
  fields and reads as format 2. Reading it as missing would send an older project to "repair" it,
  downgrading the newer one. A format 1 manifest reads as missing, so such a machine is told to run
  `hosts install` once. `describeStaleHostsService()` reports a vanished program path or a protocol
  below the minimum instead of silently degrading to `localhost:port`.
- The daemon binds `:443` and the `:80` redirect only, over TLS only. Tests bind `startLocalProxy`
  on an ephemeral port with the checked-in pair (`test-tls.testing.ts`), so they exercise the
  production TLS path; there is no plain-HTTP proxy and no port setting to drift.

## Service install

- `privileged.ts` is the one `sudo` seam; it is injectable so `service.ts` is tested without a
  password prompt. `service-files.ts` builds the plist/unit as a pure function.
- Installs are all-or-nothing. A unit file left by a failed load makes `isHostsServiceInstalled()`
  report success and every later run skips setup. On failure `service.ts` removes what it added and
  restores and reloads what it replaced: macOS has already booted the old job out, and a
  same-version reinstall writes over the very bundle the old service runs.
- Activation must restart the unit. On Linux `enable --now` and `start` are no-ops on an active
  unit, which would leave a reinstall (or doctor's repair) running old code under a manifest naming
  the new.

## Certificates

- `cert-names.ts` remembers which names each repo root wants, so a project stopping does not drop
  its names from the leaf. A remint rebinds the listener, which drops every proxied websocket on the
  machine, other projects' HMR included. Entries retire only when their checkout is gone from disk,
  the one signal that separates "not running" from "no longer exists".
- `certificateHostnames` adds `*.<hostname>` and one wildcard per ancestor down to one label above
  the TLD, so a new worktree of a known project needs no remint. A wildcard covers exactly one
  label, hence both directions. Never `*.<tld>`: browsers reject it, and it would let any project
  serve another's name. `certificateCovers` applies the same one-label rule.
- Minting and reading the pair both hold `withFileLock` on the cert path, and `mintCert` renames
  the two files in (key first, cert last) rather than letting `mkcert` write in place. Landing a
  pair is two steps either way; unlocked, the daemon can bind a new certificate against the old key
  and take every named URL down until the next reload.

## Activating a run's hosts (`cli/dev-hosts.ts`)

- `requireLocalHttps` is resolved per environment. It overrides Tailscale defaults without
  changing the shell, respects disabled hosts, and makes activation withdraw and fail on even
  one conflict. Ordinary activation still allows partial success. Live readers use owned Serve
  entries before loopback routes (service routes can outlive a run). A required local profile
  only considers loopback. Browser NSS probes run in diagnostics only.
- **Mint before publish.** The plan's hostnames are minted (`syncCertificateForRoutes({ include })`)
  before they reach the registry; published first, the daemon's next poll serves them with a
  certificate that omits them. A second `syncCertificateForRoutes` after publishing, under the same
  lock, runs only when the first pass minted or the pair's `certificateFingerprint` changed in the
  gap, covering a concurrent run that minted while skipping redundant lock/parse work on steady
  starts.
- `activateNamedHosts` returns warnings rather than printing them (a takeover activates twice, and
  only the second describes the banner's URLs). Every way it ends on `localhost:port` reverts
  `env.urls` and withdraws what the checkout registered (`withdrawHostRoutes`), unless another live
  run of the checkout holds routes there; left registered, they read as live named URLs to everyone
  but the run itself.
- Liveness is per plan entry, never for the plan as a whole: a hostname held elsewhere is skipped
  with a conflict naming the owner, and the rest are served. A takeover that ends takes one app's
  route; all-or-nothing would turn every other app's config to `localhost:port`.
- A second `dev` in the same checkout on the same port gets `keep`, not a conflict: it reuses the
  first run's servers, and the first run stays the owner because the route must vanish when the
  servers' run exits. A takeover passes its taken-over apps as `takeover`, moving those routes to
  its pid, because the old run outlives its killed server and would delete them on exit. The old run
  can outlive the new one too, so an app restarting in a run that serves named hosts reclaims its
  route (`reclaimAppRoute`, called from `runDevFlow`'s `onAppPhase` on entering `restarting`) before
  the new process spawns: its config reads its URL from the registry as it loads.
- `liveNamedHosts` (`registry.ts`) is the one answer to which of a checkout's named URLs are live;
  `getEnvVar`, `env`, `status`, `url` and `open` ask it through `readLiveNamedUrls`
  (`core/checkout-view.ts`) and name nothing from the plan alone. They do not also ask the daemon:
  one unserved hostname or a daemon restart would print localhost for every app. A route is live
  when registered for the checkout at the plan's port by an owner still running. `getEnvVar` runs
  inside users' configs, synchronously and many times per start, so it judges owners by process
  identity read once per pid per process (`readProcessIdentitiesCached`; a `ps` on macOS).
- App routes record the run's process identity, because a pid survives a reboot and a reused one
  holds a dead run's hostname. CLI writers judge owners by identity (`identityRouteOwners`), asking
  only about routes in the way; the daemon judges by pid, since it forks nothing.
- Writers read `routes.json` strictly: it holds every project's routes, and a lenient read turns a
  corrupt file into `[]` that the writer replaces with its own routes alone.
- `hosts prune` drops a static (pid-less) route whose `root` no longer exists; nothing else retires
  one.
- `syncHostsFile`, and the privileged runner's `writeFile`, write through a temp file and rename:
  every name resolution on the machine reads `/etc/hosts`, including the system's own `localhost`
  entry, and truncating in place (as `writeFileSync` or `sudo cp` do) opens a window with none.
- Named hosts read `options.primaryApp` and never infer it: inferring an owner for the bare
  `myapp.localhost` silently moves a name people have bookmarked.

## Reloading

- Only a reminted certificate rebinds the listener. Lookups read the live route map, and a restart
  per route change would drop every proxied websocket whenever an app registers or expires. This
  rule lives in `createHostsReloader`, tested with injected edges.
- A `reload()` throw must never escape `runHostsDaemon`: `KeepAlive` would respawn it forever.
  Failures go to `/var/log/buncargo-hosts.log`, throttled to one line a minute, and retry on the next
  1s poll (a reload is a file read; backing off delays every project over one project's problem).
- A rebind binds the replacement **before** stopping the old listener, under `SO_REUSEPORT`, so no
  window exists where `:443` refuses and a CLI health probe reports the daemon down. A failed bind
  leaves the previous listener serving and the next reload retries.
- Health lists the names the *bound* leaf serves (covered and unexpired), not the route map, and
  carries `bindError` while a rebind fails; otherwise a run whose remint never bound would pass
  `waitForDaemonRoutes` and advertise URLs that fail TLS. A leaf that cannot be read lists the route
  map instead (and logs it), because listing nothing puts every run on `localhost:port`.
- The certificate gap is rechecked at least hourly, since expiry arrives with no route change and
  the daemon cannot renew. The next `buncargo dev` remints a leaf within 30 days of expiry.
- `GET` health with `?refresh` reloads before answering, with a reload that starts after the
  request (one already running may predate the CLI's write). `waitForDaemonRoutes` uses it, so
  attaching is one round trip. The 1s poll stays for what nobody asks about (routes whose owner
  died).

## Health

- A run that finds an installed, current unit not answering polls health for 2s before falling
  back: the daemon is briefly down after its own stall exit, another project's reinstall, and at
  login, and a run cannot attach later because its apps' environments are fixed at spawn.
- `readProxyHealth` validates the health body over HTTPS, not just the status: an early return on
  any 200 would hand the flow to whatever else listens on `:443`. Never gate it on `routes > 0`;
  the daemon binds before any route exists.
- Listener and reload loop fail independently, so a 200 proves nothing about routing.
  `lastReloadAt` advances on every *finished* reload, failed or not (advancing on success alone
  makes an unreadable registry look like a stall). The proxy notices a stale map from the request
  path (a timer watchdog dies with the timers it watches) and reloads in-band
  (`createStallHandler`); only after `STALLED_EXIT_MS` with no finished reload does it exit for
  `KeepAlive`, because an exit drops every proxied websocket and is the only way past a hung reload.
- `waitForDaemonRoutes` stands between the registry and the banner: a route is a file until the
  daemon picks it up. It retries unanswered probes (the rebind window) and still tells apart "never
  answered" (needs a restart) from "answered without the hostname" (registry not picked up). A
  daemon below `MIN_HOSTS_PROTOCOL` is reported as outdated with `buncargo hosts install` as the fix,
  and the run falls back rather than advertise URLs nothing can confirm.

## Proxy

- `proxy.ts` repeats the client's `sec-websocket-protocol` both ways. Vite adopts an upgrade only
  when its protocol is `vite-hmr`; otherwise the socket stays in Vite's HTTP server with no `error`
  listener and the next reset kills the dev server with `ECONNRESET`. For the same reason `stop()`
  closes bridged upstreams before the forced stop, and an upgrade Bun refuses gets a 400 rather than
  a `fetch` that cannot finish a handshake.
- The `:80` redirect listener is optional: a busy `:80` must not fail the bind after `:443` is up.
  https serves without it and the daemon logs `redirectError` once per cause.
- The HTTPS listener sets `idleTimeout: 0`. Bun's 10s default counts a quiet streamed response as
  idle and resets SSE, oRPC Event Iterators and idle HMR sockets mid-body
  (`ERR_INCOMPLETE_CHUNKED_ENCODING` on a 200); anything that keep-alives less often than 10s dies
  before its first ping. Never answer this by shortening the app's keep-alive. Only elapsed time
  proves it, so its test is the opt-in `test:integration-proxy-idle`. The redirect-only `:80`
  listener keeps a 10s timeout.
- `overlay.ts` implements per-route HTML script overlays (`app.overlay`, `HOSTS_PROTOCOL` 3 while
  keeping `MIN_HOSTS_PROTOCOL` 2 so apps without overlays never force a daemon upgrade). Matching
  `GET` requests with `Accept: text/html` strip `Accept-Encoding`, `If-None-Match` and
  `If-Modified-Since` upstream, inject `<script src="/__buncargo/overlay.js" defer></script>`
  before `</body>` on uncompressed `text/html` responses (dropping `Transfer-Encoding` and `ETag`
  and setting the exact `Content-Length`), and serve the script file straight from disk per request
  with `Cache-Control: no-store`. Because `routes.json` is user-writable while `hostsd` runs as
  root, `serveOverlayScript` opens with `O_NONBLOCK`, requires an absolute regular file within a
  5 MiB cap, and verifies ownership by the invoking user when `uid === 0`. Non-matching paths,
  non-HTML responses and WebSocket upgrades pass through untouched.

## Tailscale mode

`BUNCARGO_HOSTS=tailscale` serves the plan's apps through Tailscale Serve instead of the daemon
(`tailscale-serve.ts`; `tailscale-cli.ts` runs the binary), for remote machines where
`*.localhost` resolves to the viewer. Only `buncargo dev` activates it; `start()` stays on plain
URLs.

- Each app gets its own HTTPS port, `port + 20000` for `port <= 45535` and bijectively wrapped into
  `1024..21023` for `45536..65535`: Serve cannot share the app's port (the app holds `*:<port>`). It
  is a pure bijective function of the app port (with zero fixed points across `1024..65535`) so the
  allocator claims it with the block (`companionPorts`) without overflowing at high offsets. It must
  not be probed: Tailscale's own listener fails the bind probe like a stranger and would move the
  whole block.
- `tailscale serve status` lists entries whose listener failed to bind, so readiness is a TLS
  handshake for the MagicDNS name on the HTTPS port (only Tailscale holds that certificate). It
  connects to the Tailscale IP, since a server with `--accept-dns=false` cannot resolve its own
  name, and allows 15s for the first certificate fetch. Readers advertise `servedAt`, which an
  adopted entry of an ended run loses until this run's probe answers.
- Serve writes the whole config under an etag, so concurrent changes fail ("etag mismatch") rather
  than merge. Changes run one at a time under the record's lock and retry on that error, and the
  config is read under the lock, so a run never plans from a port another just freed.
- The machine may have Serve config of its own. An entry is recorded before its command runs and
  removed only while the live config is exactly what was recorded; a port with unrecorded config is
  never written. A refused change stays recorded, because one that timed out may have applied.
  `--bg` entries survive reboots, so the watchdog, `ls`, `doctor` and `hosts prune` remove entries
  whose run has ended, judging the run by process identity, not pid.
- The hostname is `Self.DNSName`, never `BUNCARGO_URL_HOST`: the certificate covers that name only.
