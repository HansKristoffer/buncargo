# Ports

A checkout's ports are the config's base ports plus its offset. Startup cost is paid on every run
in every worktree, so the questions below are answered from one snapshot per phase, not one process
per port.

## Allocation and claims

`src/core/port-allocation.ts` hashes a project offset, probes conflicts and claims the block
(`allocatePortBlock`; the pure `chooseBlock` picks the free candidate). The claim in
`~/.buncargo/offsets.json` (`offset-claims.ts`) is the **only** record of a checkout's block.

- The read (`readPortPlan`) probes nothing. `getEnvVar` answers a `vite.config.ts` with the ports
  the environment is *using*, and it cannot resolve a runtime without importing the backends that
  import it back, so probing there would read this project's own service container as foreign and
  shift the block onto a port nothing listens on. A matching held claim needs only its own
  checkout's presence check. Searching or reusing a reclaimed block checks competing claims.
  Both slab and offset searches produce candidates on demand and wrap once.
- Allocation takes the resolved runtime: asking Docker about a port an Apple container published
  reports the `container` forwarder, which would shift the offset, change the generated model and
  Apple's `buncargo.service-hash`, and make every run recreate its containers on alternating ports.
  A container of ours on the *other* backend must still shift: that port really is taken.
- `buncargo prisma` and `env.prisma` (`ensureDatabase`) start the database outside `start()`, so
  they allocate with `prepareStartAsync` too, unless this environment already allocated (probing
  again would move a live run's block under it). Claims are per user, so only the container listing
  keeps users sharing one daemon apart. An app-only allocation never probes the database's port.
- `prepareStartAsync` fast-paths allocation on local runtimes by bind-probing this checkout's own
  claimed/hashed candidate ports first (~1 ms); when every candidate port binds cleanly and no
  other checkout claims the block in `offsets.json`, it skips the full `docker ps` + `/proc`/`lsof`
  snapshot (falling back to the full snapshot whenever any port is busy, a custom Docker binary or
  remote `DOCKER_HOST` is configured, or the runtime cannot host-probe ports).
- Every probing allocation skips a block another existing checkout claims by its offset **or any
  of its ports** (offsets alone miss collisions between configs: api 3000 at offset 1100 and admin
  4000 at offset 100 are both 4100). `ports` and `usedAt` are required; a claim without them reads as
  no claim. `doctor` and `ports` use the allocator's offset and port groups to skip disjoint
  blocks, then report each overlapping pair once in claim order with all its shared ports.
- A suffixed environment claims under `offsetClaimKey(root, suffix)`, with `root` and `suffix`
  stored (the key is never parsed), so it never replaces the dev claim, and parallel CI jobs whose
  checkouts share a directory name (and so a hash) never take the same block.
- A claiming allocation holds `offsets.json`'s lock from reading to writing (`withFileLockSync`,
  because the allocator is synchronous), or two checkouts starting together pick the same block. A
  claim is honoured by its offset alone, applied to the config's current ports, so an added service
  keeps the block; a run that moves off its claimed offset says why.
- The hash spreads checkouts over 100 to 9000 and must stay there: widening it moves every
  unclaimed checkout. The free-block search climbs from the hash to `maxPortOffset` (keeping the
  highest port below 32768, Linux's ephemeral range; never below 9000), then wraps to 100, so a
  checkout that hashed high still sees the whole range. Each search indexes the other claims
  once, including when it checks a previous claim or suggests a free pin above a full range.
  An actual `ports pin` reads claims again under the lock before writing.
- `options.portMode: "slab"` (`BUNCARGO_PORT_MODE=slab`) switches layout from sparse `base + offset`
  to contiguous 32-port slabs (`SLAB_PORT_MIN = 10000`, `SLAB_STRIDE_BASE = 32`, growing in
  multiples of 32 for stacks with more than 32 ports). Services, secondary ports, apps, and each
  app's `extraPorts` (including Firebase emulators via `emulatorPortsInSlab`) are packed directly
  after slot 0 (`claim.offset === slabBase`), recording optional `claim.mode` in `offsets.json` v1
  (`isSlabClaim` reads `claim.mode` and falls back to `claim.ports.includes(claim.offset)` for
  legacy entries without a schema bump); mixed offset/slab checkouts avoid port collisions through
  `indexOffsetClaims`. Switching a checkout between `offset` and `slab` refuses while a live run or
  container still holds ports in the old block and warns explicitly when transitioning cleanly.
- A read (`claim: false`) never throws on a full range: an unclaimed checkout gets the hashed block
  with provenance `unallocated`, because `status`, `env`, `url` and `ports` are what an agent reaches
  for in exactly that state. Those ports may be another checkout's, so `exec` refuses on an
  unallocated plan.

### Claim lifetime

A developer's dev claim lives as long as its directory; that is what tells "stopped" from
"deleted" and keeps a stopped worktree's URLs. Claims are never dropped by age on a timer.

- A claim is also the record of which checkout a Compose project belongs to (`prune`, the orphan
  report, the sweep's `isKnownStack`). So giving up a block **marks** the claim
  (`markOffsetClaimsReclaimed`) and keeps it; deleting it would make an idle checkout's database an
  orphan to `prune`, free its project name for another checkout, and make its containers foreign to
  the sweep. A marked claim holds no block (`heldOffsetClaims`, which allocation, `pin`, `ports`
  and `doctor`'s overlaps read) until the checkout's next claiming run rewrites it.
- A throwaway environment's claim (suffixed, or any in CI) gives up its block when a full `stop()`
  took its stack down (`captureThrowawayClaim` reads the claim before the teardown, so a job
  allocating during it keeps its block), unless another run of the environment is on record.
  Self-hosted runners keep their directories between jobs, and without this their claims fill the
  range. A suffixed stack the sweep or `stop` removes gives up its block the same way
  (`releaseSuffixedClaimsOf`); `stop` releases nothing when it removed nothing or another entry of
  the project still holds containers.
- A throwaway run killed before its teardown records `throwaway: true`, and the sweep frees it once
  the run left nothing (`abandonedThrowawayClaims`). A throwaway claim holding no block is retired
  once nothing of its project is left (`spentThrowawayClaims`), because each `ci` run claims under a
  new suffix.
- Every release decided from an earlier read is compare-and-set (`markOffsetClaimsReclaimed`,
  `retireOffsetClaimsIfUnchanged` compare offset, name, `updatedAt` and `usedAt`; not
  `deletedSeenAt`, which the sweep stamps on its own). A teardown releases only claims last used
  before its run started, because a new job allocates before it publishes its run. With no run on
  record, a claim used within `RECLAIM_MIN_IDLE_MS` is kept. That is why `claimOffset` rewrites
  `usedAt` on every claiming run.
- A full range: a claiming allocation throws `PortBlockExhaustedError`, and `prepareStartAsync`
  (`allocateReclaiming`: `dev`, `start()`, `ci`, the prisma path) first auto-GCs stale deleted
  checkout claims that have no remaining run, container, or volume (`gcDeletedOffsetClaims`),
  retrying allocation immediately if any were dropped, before reclaiming the highest-priority idle
  block (`chooseReclaim`: deleted checkouts carrying `deletedSeenAt`, then abandoned throwaway
  claims, then claims idle past `RECLAIM_IDLE_TTL_MS` = 7 days, then live idle checkouts least
  recently used), logging whose, and allocating again (up to 5 reclaim attempts). Idle means no live
  run and no finished run with services on record, no running container of the claim's project (a
  runtime that fails to list makes every claim unreadable, not idle), and not used in the last hour
  (a start allocates before it records its run). A block a process holds is never reclaimed. The
  synchronous `prepareStart` does not reclaim: it has no liveness to read. All of this is paid only
  on a full range. The report reads each holder's last use once for both sorting and display.
  Reclamation checks activity independently.
- `ports release --idle` marks the same idle claims on request; `ports release --root` deletes
  (freeing the name is its purpose), confirming first and refusing while that checkout has a live
  run or held containers. None touches a deleted checkout's claim, a container or a volume.
  Allocation ignores a deleted checkout's claim, and the sweep drops it once its volumes are settled
  ([run registry](./run-registry-and-sweep.md#volumes)).

### One project name, one checkout

A claim records the checkout's Compose project name, and a claiming run (and `ports pin`) refuses,
under the claims lock and before writing anything, when another existing checkout's claim carries
that name. Offsets keep checkouts apart only on ports; one name is one stack, so two checkouts on
one name share a database and one's teardown deletes the other's volume.

- It happens with CI runners whose checkouts share a directory name, and with a `dev.config.ts`
  below a worktree's top level (`example/playground`), which `getWorktreeName` does not see as a
  worktree. Deriving the name from the enclosing worktree would rename every such stack and detach
  its volume, so the refusal is the guarantee and the fix is a per-checkout `projectPrefix`.
- Not refused: the same checkout through another path, a deleted checkout's claim,
  `BUNCARGO_PORT_OFFSET`, and `worktreeIsolation: false`. A claim can outlive the config that wrote
  it; the refusal names `ports release --root <path>` with the holder's root.

## Who holds a port

- `process/port-snapshot.ts` reads TCP listeners (`/proc/net/tcp{,6}` on Linux with zero
  subprocesses; `lsof -Fpcn` on macOS), and `createPortOwnerSnapshot` (`port-owner.ts`) answers for
  many ports from one read. On Linux a listening socket with the current uid proves occupancy
  for app classification. The foreign-container check uses the container listing. Asking for an
  owner, ignoring pids or checking another uid still resolves the socket inodes to processes.
  The host read is skipped when the caller's container listing covers
  every port, or a local bind probe proves every port free (privileged `EACCES` ports such as `:443`
  stay in the lookup so squatters are caught). Snapshots live for one phase: `classifyCliApps` hands
  its snapshot to wave 1 only when nothing intervened, and later layers, `killPortOwner` and
  takeovers take a fresh `getPortOwner` reading.
- `withBindProbe` wraps the allocator's lookup: a port the lookup calls free that will not bind on
  `127.0.0.1`, `0.0.0.0` or `::` is held by something `lsof` cannot show this user (a root macOS
  service). Every address is tried because they do not block each other; only ports nobody was
  seen on are bound, so ours are never touched.
- A port held by the other backend is invisible to the selected one. `getPortOwner`'s
  `fallbackRuntimes` asks the others only after the selected one comes back empty, and only from the
  two places that report the failure (`assertServicePortsClaimable`, `doctor`); `killPortOwner`
  polls ten times a second and must not pay for it. Adapters are passed in, because resolving them
  in `core/` would make `core/process` import the runtimes that import it.
- `PortContainerOwner.runtime` keeps a cross-runtime container of this project from being
  classified `reuse`: this run cannot exec into or tear it down. `formatPortOwner` names the backend
  after the noun, since `containerRuntimeDisplayName` is a product name.
- Tailscale mode's HTTPS ports (`companionPorts`, [named hosts](./named-hosts.md#tailscale-mode))
  are claimed but never probed: Tailscale binds them on the tailnet address, which fails the bind
  probe for the checkout's own entry.
- `appDialAuthority` (`ports.ts`) turns a specific `host` bind (`127.0.0.1`) into the authority for
  URLs, readiness and port-reuse probes and `--expose` tunnels; a wildcard keeps `localhost`. A
  loopback bind (`isLoopbackBind`) also overrides `BUNCARGO_URL_HOST` and the LAN address. It reads
  the declared `host`, never a socket. Validation limits `host` to `127.0.0.1` and the wildcards
  because the named-host proxy (`hosts/upstream.ts`) and Tailscale Serve forward to IPv4 loopback.
- `extraPorts` (`extraPortMap`) are claimed and probed under `<app>#<n>`, so only a selection naming
  the app probes them. They are not in the port map and never reach the env.

## Stale stacks

A stack is **stale** when its `buncargo.root` label is this checkout and its project name does not
start with `<projectPrefix>-<directory>` (`staleStackProject`): renaming `projectPrefix` leaves the
old stack publishing the new name's ports. Every name the checkout runs under (dev, `ci`, suffixes)
starts with that base, so a suffixed stack is never stale. The rule assumes one config per checkout
root. Compose's `working_dir` label is not read: an integration's or the user's own Compose stack
carries it too.

- `formatPortOwner` names a stale stack for callers that pass the checkout (allocator conflict,
  service preflight, `doctor`), with `manualComposeDownCommand` on Docker and `dev --replace-stale`
  alone on Apple, whose CLI removes by container id.
- `dev --replace-stale` (`replaceStaleStacks`) runs before allocation, or the allocator would move
  the block off the stale ports. It downs (volumes kept) only stale stacks holding a port of the
  block, and under the project lock first checks that every container carries this root and no live
  run from any checkout uses the name: `down` acts on the name alone, and `worktreeIsolation: false`
  shares one name across checkouts.
- An integration stack's containers are recognized by their Compose project label; see
  [integrations](./integrations.md#stacks).
