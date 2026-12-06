# Named hosts

`src/core/hosts/` is named `.localhost` HTTPS: hostname planning, the user-level
`~/.buncargo/routes.json`, mkcert, the loopback proxy daemon, `/etc/hosts` sync, and first-run
onboarding. Hosts reliability is a top priority: the failure mode is silent, a run falling back to
`localhost:port` with no error. `worktree-soak.test.ts` (opt-in) exists to catch it.

## Daemon and client

- `daemon.ts` is the server (what `hostsd.js` bundles); `daemon-client.ts` is the CLI side (health
  readers, `waitForDaemonRoutes`, `ensureHostsDaemonRunning`, and the `reloadAge` stall rule and
  `unservedHostnames` check that `hosts status` and `doctor` share) and `daemon-pid.ts` is the
  pidfile both share. The direction is one-way: the daemon must never import the client,
  which reaches for the service manifest and the container runtimes to name a `:443` squatter.
  That split, plus the `sleep` leaf, keeps `dist/hostsd.js` small; `src/architecture.test.ts`
  enforces it.
- `daemon-bundle.ts` owns the one file the service executes: `dist/hostsd.js`, bundled from
  `src/cli/hostsd.ts` and installed to `/usr/local/libexec/buncargo/hostsd-<version>.js`. The
  service cannot run `dist/cli/bin.js`: it is code-split across sibling chunks, it disappears when
  a project reinstalls dependencies, and macOS denies a root daemon any path under `~/Documents`,
  so launchd cannot even read it. Installing a single root-owned file answers all three and stops
  root executing a user-writable file.
- The daemon runs as root under launchd/systemd, which give it a minimal `PATH` and no `HOME`.
  `privilegedDaemonEnv` injects `HOME` and `SUDO_*` so it reads the installing user's `~/.buncargo`
  and chowns what it writes back to them.
- The daemon counts proxied requests by the route's checkout for detached runs' idle limit
  (`proxy-activity.ts`): a map write per request, a file merge at most once a minute.
- The daemon spawns nothing. `certificates.ts` mints the leaf in the CLI, where `mkcert` resolves
  the way it does interactively; the daemon polls `certificateFingerprint()`, rebinds when the CLI
  reminted underneath it, and reports `describeCertificateGap()` rather than shelling out as root.
- The daemon drops a route whose hostname is not a DNS name (`isDnsHostname`) before it reaches
  the map or `/etc/hosts`, and logs it once. `routes.json` is user-writable and the daemon is
  root, so a newline in a hostname was lines of anyone's choosing in the hosts file.
- `ensureHostsDaemonRunning` never starts a daemon itself. A user-level one could not bind `:443`
  beside the service, and now that the listener sets `SO_REUSEPORT` it would bind *successfully*
  and the two would answer from separate route maps at random. `runHostsDaemon` refuses to start
  when another live pid is already answering, on the foreground path only; under `KeepAlive` an
  exit there would just be respawned.

## Protocol

- One daemon serves every project on the machine, and each project talks to it from the buncargo
  it pins. `protocol.ts` holds the one number they agree on: `HOSTS_PROTOCOL` is what this
  source's daemon reports in its health body and what `hosts install` records in the manifest,
  `MIN_HOSTS_PROTOCOL` the oldest daemon this CLI works with. Stale means below the minimum, never
  "different". Comparing versions and bundle hashes had two projects on two releases each call the
  other's install stale: every interactive run asked for a password, and accepting downgraded the
  daemon under the other project and dropped every proxied websocket on the machine.
- Bump `HOSTS_PROTOCOL` when the daemon gains something the CLI will rely on, and raise
  `MIN_HOSTS_PROTOCOL` to it in the same change only if the CLI cannot work without it. Fields
  within a protocol are additive. A change to the daemon that no CLI depends on needs no bump; a
  machine picks it up on its next `hosts install`.
- `installHostsService` keeps an installed service that is newer (a higher protocol, or the same one
  from a later release) and says so; `hosts install --force` replaces it.
- The manifest format is read forward-compatibly: a later format keeps format 2's fields and reads
  as format 2. Read as missing, it sent an older project to "repair" it, which downgraded the newer
  one. A format 1 manifest (from before the protocol) reads as missing, which is how a machine
  upgrading to 16 is told to run `hosts install` once; its daemon's health has no `protocol` and
  reads as `outdated`.
- The daemon binds `:443` and the `:80` redirect only, over TLS only. Tests bind `startLocalProxy`
  on an ephemeral port with the checked-in pair (`test-tls.testing.ts`) and pass that port to the
  client functions, so they exercise the production TLS path; there is no plain-HTTP proxy and no
  port setting to drift.

## Service install

- `service-files.ts` builds the launchd plist / systemd unit (pure); `privileged.ts` is the one
  `sudo` seam, injectable so `service.ts` can be tested without a password prompt; `service.ts`
  installs, removes and validates the service.
- Installs are all-or-nothing: a unit file left behind by a failed load would make
  `isHostsServiceInstalled()` report success and every later run would skip setup. On failure
  `service.ts` removes what it added and puts back what it replaced, reloading a previous unit:
  macOS has booted the old job out by then, and a same-version reinstall writes over the very
  bundle the old service runs, so deleting both left no service at all.
- Activation restarts the unit. `launchctl bootstrap` after `bootout` does on macOS; on Linux
  `enable --now` and `start` are no-ops on an active unit, which left a reinstall (and doctor's
  repair of a wedged daemon) running the old code under a manifest naming the new.
- `hosts-service.json` records what the service was installed with: the program and bundle paths,
  the buncargo version and the protocol. `describeStaleHostsService()` reports a vanished path (a
  Bun that moved) or a protocol below the minimum, instead of silently degrading to
  `localhost:port`.

## Certificates

- `cert-names.ts` remembers which certificate names each repo root wants. The leaf used to be
  minted from the live route registry alone, so a project stopping dropped its names and starting
  it again reminted, and a remint rebinds the listener, dropping every proxied websocket on the
  machine, including other projects' HMR sockets. Entries are retired when their checkout is gone
  from disk, the only signal that separates "not running" from "no longer exists".
- `certificateHostnames` adds `*.<hostname>` and one wildcard per ancestor down to one label above
  the TLD, so a new worktree of a known project needs no remint at all. A wildcard covers exactly
  one label, which is why both directions are needed. Never `*.<tld>`: browsers reject it and it
  would let any project serve any other's name. `certificateCovers` applies the same one-label
  rule, so `certNeedsRenewal` does not report a gap for a name a wildcard already serves.
- Minting and reading the pair both go through `withFileLock` on the cert path, and `mintCert`
  renames the two files in (key first, cert last) instead of letting `mkcert` write them in place.
  Landing a pair is two steps whichever way it is done, so an unlocked daemon can bind a new
  certificate against the previous key and take every named URL down until the next reload.

## Activating a run's hosts

- `cli/dev-hosts.ts` mints for the plan's hostnames *before* publishing them to the registry, via
  `syncCertificateForRoutes({ include })`. Published first, a hostname is one the daemon's next
  poll tries to serve with a certificate that omits it.
- `syncCertificateForRoutes` runs a **second** time in `activateNamedHosts`, after the routes are
  published. The first pass reads the registry before publishing, so a run that minted in that gap
  produced a certificate covering itself and not us. The second pass runs under the same lock, sees
  every concurrent run's routes, and mints nothing when the certificate is already sufficient.
- `activateNamedHosts` returns its warnings rather than printing them: a run that goes on to take
  over another one activates twice, and only the second attempt describes the URLs the banner
  prints. A failed attempt reverts `env.urls` to `localhost:port`, so a retry that fails never
  leaves the first attempt's named URLs beside its warning.
- Every way `activateNamedHosts` ends on `localhost:port`, including before it registers anything,
  withdraws what the checkout has registered (`withdrawHostRoutes`): its own routes, and service
  routes an earlier run left, unless another live run of the checkout holds routes there. Left
  registered, they read as live named URLs to everything but the run itself.
- A hostname a live owner elsewhere holds is skipped, not fatal: `upsertHostRoutes` registers the
  rest and returns the conflicts, each naming the owner's checkout, and the run serves the other
  hostnames. One conflict used to drop the whole plan.
- `liveNamedHosts` (`registry.ts`) is the one answer to which of a checkout's named URLs are live:
  `getEnvVar`, `env`, `status`, `url` and `open` all ask it through `readLiveNamedUrls`
  (`core/checkout-view.ts`), entry by entry, and name nothing from the plan alone. They do not
  also ask the daemon: all or nothing, one unserved hostname or a daemon restart printed
  localhost for every app while the run's apps held https URLs. A route is live when it is registered for the checkout at
  the plan's port by an owner still running. `getEnvVar` asks it from inside users' configs, synchronously, and judges owners by
  process identity (`readLiveNamedHostsSync`), reading each pid's identity once per process
  (`readProcessIdentitiesCached`): on macOS a read is a `ps`, and a config is loaded several times
  per start and on every reload.
- `upsertHostRoutes` answers a second `buncargo dev` in the same checkout, pointing at the same
  port, with `keep` rather than a conflict: it is reusing the servers the first run started, not
  competing for the hostname. The live owner stays the owner, because `releaseNamedHosts` filters
  by pid and the route has to disappear when the run owning the servers exits. Refusing instead
  left that run printing `localhost:port` while the named URLs worked. A takeover is the reverse
  case: it passes the apps it took over as `takeover`, and those routes move to its pid, because
  the old `buncargo dev` outlives its killed server and would delete them on exit. The old run
  can outlive the new one too (the app was `essential: false`, so it only parked): an app that
  restarts in a run serving named hosts claims its route again (`reclaimAppRoute`), or its named
  URL 404s once the run that took it over has exited. It does so in `onAppRestarting`, which the
  restart awaits before it spawns: the app's config reads its URL from the registry as it loads.
- That answer is per plan entry, never for the plan as a whole. A takeover that ends takes one
  app's route with it, and when one missing route turned the whole plan to `localhost:port`, every
  other app of the run, still served on its named URL, read `localhost:port` from its own config.
- App routes record the run's process identity: a pid alone survives a reboot, and a reused one kept
  a dead run's route holding its hostname against the next run of the checkout. The CLI's writers
  (`upsertHostRoutes`, `hosts prune`) judge owners by identity (`identityRouteOwners`), asking only
  about routes in the way so a run with none forks nothing; the daemon judges by pid, since it
  forks nothing and identity costs a `ps` on macOS.
- Writers read `routes.json` strictly. Every project's routes are in it, and a lenient read turned
  a corrupt file into `[]` that the writer replaced with its own routes alone. `hosts uninstall`
  clears it anyway, keeping a recovery copy.
- `prune` drops a static (pid-less) route whose `root` no longer exists. Nothing else retires one,
  so a deleted worktree kept its hostnames in the registry, and in `/etc/hosts`, forever.
- `syncHostsFile` writes through a temp file and a rename. `writeFileSync` truncates in place, and
  every name resolution on the machine reads this file, including the `localhost` entry the
  system itself depends on. The privileged runner's `writeFile` (`hosts uninstall` through `sudo`)
  does the same: `sudo cp` onto the file truncated it too.
- `primary-app.ts`: named hosts use `configuredPrimaryApp`, which never infers, because inferring
  an owner for the bare `myapp.localhost` would silently move a name people have bookmarked.

## Reloading

- Only a reminted certificate rebinds the listener. `lookup` reads the live route map, so a route
  change needs no restart, and restarting on one would drop every proxied websocket each time an
  app registers or expires. That rule lives in `createHostsReloader`, which takes every edge
  (routes, fingerprint, proxy, `/etc/hosts`, clock, exit) as an injected dependency so it can be
  tested without binding a port; `runHostsDaemon` is only the composition that supplies the real
  ones.
- `runHostsDaemon` never lets a `reload()` throw escape: `KeepAlive` would respawn it forever.
  Failures go to `/var/log/buncargo-hosts.log` and retry on a widening backoff.
- A rebind binds the replacement **before** stopping the old listener, under `SO_REUSEPORT`.
  Stopping first left a window where nothing answered `:443`, and a CLI health probe landing in it
  reported the daemon as down, which the remint for a new worktree's hostnames makes likely. A
  failed bind therefore leaves the previous listener serving and `lastCertKey` unadvanced, so the
  next reload retries.
- Health lists the hostnames the *bound* leaf serves (`certificateServes`: covered and unexpired),
  not the route map, and carries `bindError` while a rebind fails. Listing the map let a run whose
  remint never bound pass `waitForDaemonRoutes` and advertise https URLs that failed TLS. A leaf
  whose names or expiry cannot be read lists the route map instead, and says so in the daemon log:
  `Bun.serve` accepted it, and listing nothing put every run on the machine on `localhost:port`.
- The certificate gap is reported on a route change, a remint, and at least hourly
  (`CERTIFICATE_RECHECK_MS`): expiry arrives with neither, and the daemon cannot renew. The next
  `buncargo dev` remints a leaf within 30 days of expiry.
- A health request with `?refresh` reloads before it answers (`reloader.refresh()`: a reload that
  starts after the request, since one already running may have read the registry before the CLI's
  write). `waitForDaemonRoutes` asks it on every probe, so attaching is one round trip instead of
  0-1000ms waiting for the poll. It replaced a filesystem watcher, its debounce and the loop's
  wakeup. The 1s poll stays for what nobody asks about (routes whose owner died), and
  `MAX_RELOAD_BACKOFF_MS` is 5s, because a reload is a file read and a longer ceiling delayed every
  other project's routes over one project's problem.

## Health

- A run that finds an installed, current unit not answering polls health for
  `DAEMON_RESTART_GRACE_MS` (2s) before falling back. The daemon is briefly down after its own
  stall exit, during another project's reinstall, and at login, and a run cannot attach later:
  its apps' environments are fixed at spawn.
- `readProxyHealth` probes over HTTPS and validates the health body, not just the status.
  `ensureHostsDaemonRunning` returns early when health passes and never reaches the squatter
  check, so accepting any 200 on `:443` would hand the whole flow to whatever else is listening. Do **not** gate it on `routes > 0`: the daemon binds
  before any route exists, and a fresh machine would report itself down and fall through to the
  squatter path.
- The listener and the reload loop fail independently, so health alone proves nothing about
  routing: a loop that stops leaves `Bun.serve` answering 200 while every named URL 404s against a
  frozen map. `lastReloadAt` travels in the health body and advances on every reload that
  finishes, failed or not: it says the loop runs. Advanced on success alone, a registry the
  daemon could not read (corrupt, or written by a newer CLI) read as a stall, and recovery exited
  a daemon that a restart could not help. The proxy notices a stale map **from the request path** (a timer-based watchdog would die with the timers it watches), and the daemon
  reloads in-band (`createStallHandler`). Only once no reload has finished for `STALLED_EXIT_MS`
  (twice the stall window) does it `process.exit(1)` for `KeepAlive` to restart: an exit drops every
  proxied websocket on the machine, and any reload that finishes resets the age, so a stall a
  reload repaired never adds up to one. The exit is what gets past a reload that hangs, since
  every caller joins the one in flight.
- On the CLI side `waitForDaemonRoutes` is what stands between the registry and the banner: a route
  is a file until the daemon picks it up, and advertising it earlier is how https URLs come to
  point at our own 404. It retries a probe that does not answer rather than failing on it (the
  rebind window above), and still distinguishes the two outcomes: a daemon that never answered
  needs a restart; one that answered without the hostname has a registry it is not picking up. A
  daemon below `MIN_HOSTS_PROTOCOL` is reported as outdated, with `buncargo hosts install` as the
  fix: the run falls back to `localhost:port` rather than advertising URLs nothing can confirm.

## Proxy

- `proxy.ts` repeats the client's `sec-websocket-protocol` to the upstream and back. Vite only
  adopts an upgrade whose protocol is `vite-hmr`; strip it and the socket stays in Vite's HTTP
  server with no `error` listener, so the next reset kills the dev server with an unhandled
  `ECONNRESET`. For the same reason `stop()` closes bridged upstreams before the forced server stop,
  and an upgrade Bun refuses gets a 400 rather than being forwarded over `fetch`, which cannot
  finish a handshake.
- The `:80` redirect listener is optional. A busy `:80` used to fail the whole bind after the
  `:443` listeners were up, leaking a reuse-port pair on every retry while health listed nothing;
  now https serves without it and the daemon logs `redirectError` once per cause.
- Both `Bun.serve` calls in `startLocalProxy` set `idleTimeout: 0`. A proxy has no say in how often
  its upstream speaks, and Bun's 10s default counts a quiet streamed response as idle, so it resets
  SSE, oRPC Event Iterators and idle HMR sockets mid-body; the browser reports that as
  `ERR_INCOMPLETE_CHUNKED_ENCODING` on a request that already returned 200. Anything that
  keep-alives less often than 10s (oRPC defaults to 15s, tuned for hosted proxies) dies before its
  first ping. Do not answer this by shortening the app's keep-alive; the proxy is what is wrong.
  Only elapsed time proves it, so its test is the opt-in `test:integration-proxy-idle`.

## Tailscale mode

`BUNCARGO_HOSTS=tailscale` serves the plan's apps through Tailscale Serve instead of the daemon
(`tailscale-serve.ts`; `tailscale-cli.ts` runs the binary), for remote machines where
`*.localhost` resolves to the viewer. Like loopback hosts, only `buncargo dev` activates it;
`start()` stays on plain URLs.

- Each app gets its own HTTPS port, `port + 20000`. Serve cannot share the app's port: the app
  holds `*:<port>`, and Tailscale binds the tailnet address on the HTTPS port. A pure function of
  the app port, so the allocator claims it with the block (`companionPorts`) before any run
  serves it. It must not probe it: Tailscale's listener on a checkout's own entry fails the bind
  probe like a stranger and would move the whole block.
- `tailscale serve status` lists an entry whose listener failed to bind (another process on
  `0.0.0.0:<port>`), so it proves nothing. Readiness is a TLS handshake for the MagicDNS name on
  the HTTPS port: only Tailscale holds that certificate. It connects to the Tailscale IP rather
  than the name, because a server with `--accept-dns=false` cannot resolve its own name, and
  allows 15s for the first handshake, which waits on Tailscale fetching the certificate.
  `servedAt` in the record is what readers (`getEnvVar`, `env`, `status`) advertise, and an
  adopted entry of an ended run loses it until this run's probe answers.
- Serve changes write the whole config under an etag, so concurrent `tailscale serve` calls fail
  ("etag mismatch") rather than merge. Changes run one at a time under the record's lock (30s
  timeout, since the holder forks once per app) and retry on that error. The Serve config is
  read under the lock too, so a run never plans from a port another run just freed.
- The machine may have Serve config of its own. An entry is recorded before its command runs,
  and removed only while the live config is exactly what was recorded; a port with config
  buncargo did not record is never written. A refused change stays recorded, because one that
  timed out may have applied. `--bg` entries survive reboots, so the watchdog, `ls`, `doctor` and
  `hosts prune` take out entries whose run has ended, without taking the lock when there are none.
  An entry records its run's process identity as well as its pid: after a reboot the pid belongs
  to someone else, and by pid alone the entry stayed, and readers advertised its URL.
- The hostname is `Self.DNSName`, never `BUNCARGO_URL_HOST`: the certificate covers that name
  only.
