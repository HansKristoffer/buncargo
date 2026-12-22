# Process supervision

`src/core/process/` holds, by concern:

- **Commands run to completion:** `exec.ts` (`runSync`, `execAsync`) is how a command is run and
  read. Both count toward `--timing`'s subprocesses. A failed launch defaults to exit 1.
  The Git helper asks `runSync` for 127 there because `check-ignore` uses 1 for a valid
  negative answer. The exceptions spawn directly on purpose:
  interactive `stdio: "inherit"` children, streaming children, and leaf modules every config load
  imports (`gitignore.ts`), where `exec.ts`'s graph would cost each load.
- **Starting apps:** `dev-servers.ts` (waves, port preparation, readiness, captures, restarts, late
  starts) drives `app-process.ts` (one spawn: the `$SHELL`, pipes or `pty-app.ts`), with
  `start-order.ts`, `worker-ownership.ts` and `reactive-tasks.ts`.
- **Owning apps:** `app-supervision.ts` applies the lifecycle value of `app-lifecycle.ts`;
  `find-detached-app.ts` and `detached-app.ts` adopt a daemonizing server; `app-watch.ts`,
  `port-drift.ts`.
- **Output:** `run-output.ts` (one feed for stream mode, the TUI and the log files) and the
  scanners (`output-capture.ts`, `milestones.ts`, `stop-again.ts`, `warm-up.ts`).
- **Stopping:** `terminate.ts`, `descendants.ts`, `child-guard.ts`; **ports:** `port-owner.ts` over
  `port-snapshot.ts`, with bind probes and the wait for released ports in `port-probe.ts`;
  **liveness:** `lifecycle.ts`.

`signal-tree.ts` and `find-detached-app.ts` stay apart from `port-owner.ts` and `detached-app.ts`
so `terminate.ts` and `exec.ts` never pull container runtimes into the config-authoring entry
(`src/index.ts`). `port-probe.ts` stays apart for the same reason: `stop`, `status` and the core
checks probe a port without loading `port-owner.ts` and the container runtimes behind it.

## Liveness and adoption

- `isProcessAlive` counts `EPERM` as alive; only `ESRCH` means gone. `EPERM` is the ordinary answer
  when an unelevated CLI asks about the root hosts daemon, and reading it as dead lets a dev run
  break the daemon's registry lock while the daemon holds it and prune every route it owns.
- On a server's exit zero, `find-detached-app.ts` looks in the port snapshot for a listener outside
  the exited group and records its birth identity; supervision adopts it as a `DetachedApp`,
  watched with `kill(pid, 0)`, its identity read again only before it is signalled.
- buncargo's own long-lived tools (frpc, cloudflared) run under `child-guard.ts`, a small parent
  that stops the tool when buncargo's stdin pipe reaches EOF. That is the only cleanup a SIGKILL
  leaves us: a tool spawned detached on its own outlives a hard-killed `dev --expose` with its
  public tunnel still open.

## Ordering

`start-order.ts` splits apps into tunnel phases (`beforeBarrier`, `beforeTunnels`, `afterTunnels`),
each in `startAfter` layers. Within each phase, `dev-servers.ts` (`startPhase`) spawns every ready
root together and each downstream app the moment its own `startAfter` prerequisites become ready,
rather than waiting for unrelated peers in an earlier layer. When `servicesReady` overlaps startup, apps declaring `requiredServices` wait on it
while service-free apps start immediately. A blocking `AfterAppsTask` (`seed.afterApps` with
`beforeApps !== false`) splits the barrier apps and their transitive `startAfter` dependencies into
`beforeBarrier`, which `dev-servers.ts` awaits before running the task and spawning the rest. With
`beforeOtherApps: false` every app joins the normal phases, and the task starts once its
`afterApps` are ready and is joined before `onReady`.

## Output scanners

- `output-capture.ts` matches complete lines only, because a URL cut off mid-chunk is still a valid
  URL. For the same reason it joins rows an app wrapped itself (Ink at a narrow pane) back onto a
  line ending in a URL, holds a trailing `\r` for its `\n`, never takes an incomplete `publicUrl`
  (`looksLikeCompleteUrl`), and lets a URL ending the newest line wait for the row that may
  continue it. A new labelled link such as `Preview URL: https://…` starts its own row,
  even after a cut-off host. Otherwise the label can become part of a false public URL.
  Even a scheme split across two rows contains `:/` or `//`. Chunks with neither
  bypass the wrap check. Otherwise `urlWrapPoint` finds the last word and its frame padding
  once, then looks for the scheme in that word. Searching for a URL from every
  character of a long JSON line can delay `readyWhen` even when the app is already serving.
  Redrawn frames can repeat the same links throughout the tail. Value captures first
  validate the last occurrence, replaying earlier matches if the last URL is cut off.
  Events and patterns that stop advancing use the full match iterator.
- Scanners read the raw text, not `AppScreen`'s lines, because `AppScreen` holds a redrawn footer
  back until the app exits, which is where Shopify CLI prints its tunnel URL.
  `createStrippedLineFeed` is their one feed: an escape still open at a chunk's end waits for the
  next chunk, so a colour code cut in two is still stripped. `line-splitter.ts` decodes as a stream,
  scans each new chunk once for line breaks and caps lines at 65,536 UTF-16 code units. A split
  at the cap keeps a surrogate pair together, even on a line delivered in one chunk.
- `readyWhen` and `milestones` get a scanner per spawn, not `captures`, whose scanner reports only a
  changed value and would never see the line again after a restart. Milestones report every match,
  a repeated line included. Each spawn calls its listeners (captures, `readyWhen`, milestones,
  `stopAgain`) from one list, in that order.
- A milestone goes to `onMilestone` with the pid of the process that printed it: the supervisor's
  once it knows the process (an adopted server included), the spawned child's before, since output
  can arrive before `register`. A milestone marked `failed` keeps the mark.
- An integration reports what output does not show through `step` (in the tools `appReady` hands
  `onAppReady`); `reportStep` puts it on the app's pane and log, `buncargo.log` and stream mode, and
  records it as a milestone of the app's current pid. `AppConfig.warm` reports the same way: it
  runs on `ready`, off the startup path (readiness, phases and `dev --detach` never wait), defers
  initial warm-up until startup seeding settles when an overlapping or post-app seed is active
  unless `warmTiming: "immediate"` or per-route `{ path, timing: "immediate" }` is set, optionally gates across worktrees in the separate `warm-slots` pool with `warmSlot`
  (`withCheckSlot`), stops silently once the app's generation moves on, and a failed request is a
  `failed` step, never the app's failure.

## One lifecycle per app

`app-lifecycle.ts` is an app's life as a value (`AppLife`: phase, standing, generation, pid, how it
ended) and a pure `transition(life, event)`. `AppSupervision` is the one owner of each app's spec,
process and life, and reports every step once through `onPhase`: the rows and the run registry
must read the same value, or one exit can be `failed` in the registry and `stopped` on its row.

- An exit's verdict is decided by `transition` at the exit: `failed` for an app gone before its
  readiness check passed (unless the run is ending), else by the exit code; a spared (`optional`,
  `parked`) worker exiting 0 is only stopped. An app with no check (a worker, `healthEndpoint: false`
  without `readyWhen`) is read by its code, so a one-shot that exits 0 has stopped.
- Errors that end a run over one app are `AppFailure { app, kind }`, which `run-failure.ts` reads
  instead of searching the message.
- The supervisor registers no signal handlers: it follows the `AbortSignal` it is given, and
  `startDevServers` turns SIGINT, SIGTERM and SIGHUP into one.
- `AppSupervision.retire` replaces a child for `restartOn` without its exit counting as a crash; a
  retired child's exit is handled once.

## Failure and non-essential apps

- `keepOthersOnFailure` (on in `dev` unless `onAppFailure: "stop-run"`) waits for each app of a wave
  on its own, then stops and parks the ones that never came up. Until ready, each essential app of
  the wave is on probation, so its exit leaves the decision to the wave. The attached app is never
  on probation: quitting it ends the run.
- Each process has one readiness wait (`processReady`: `readyWhen`, then its health check), shared
  by the wave and side checks, and the app is marked ready the moment it resolves. Otherwise
  `buncargo wait --app=api` waits out the slowest app of the wave.
- What a wave waits for is the app (`appReady`): one restarted while it boots (a `restartOn` value
  that arrives early, `buncargo restart`) is waited for through its replacement, not failed for
  the process that restart stopped.
- Probation ends when the wave's waits settle, not at a deadline: a worker with no check is spared
  only while its wave comes up, and its crash after that ends the run. A boot window is out on
  purpose: either every wave with a worker waits it out, or a crash inside it needs a verdict after
  the wave moved on.
- `AppSupervision.fail` is the one path for an app that did not come up or could not be restarted.
  It decides with `runVerdict` (a later app `startAfter`s it, an `AfterAppsTask` requires it, or
  nothing else is left) before anything is parked, so a run about to fail never says the rest
  keeps going. A parked app is spared until a ready process makes it essential again.
- A reused app (another process serves its port) that fails its check is reported failed and left
  running: this run can neither stop nor restart it.
- An `essential: false` app's exit never ends the run, and its readiness never gates a wave (it is
  checked on the side, also after every restart). A readiness wait belongs to one process
  generation: `ready(name, generation)` promotes only that generation, so a late check cannot
  report a dead or replaced app ready. An exit's row is shown after the app's last screen flushes
  and dropped once a newer generation exists.
- `AppSupervision.register` reports the exit of a child already gone (which never emits `exit`), or
  a crash at boot fails the whole start, the one thing `essential: false` promises not to do. A
  non-essential worker that dies while its ownership claim is written is handed over anyway
  (`allowEarlyExit`), its group stopped first, since what it spawned would otherwise run unowned.

`port-drift.ts` fails an app at once whose process tree listens on another port while its own is
held by something else. It connects to the assigned port and never binds it: a probe that bound it
could push the booting app off. A port the snapshot does not list but that answers is read again
before it counts as an unidentified holder, because an app that binds its port after its others
(the Firebase emulator UI) can do so while a slow `lsof` runs.

## Restarts and stops of one app

- Restarts of one app run one after another, and `stopApp` shares that chain (`serialize`): two at
  once would both retire the same child and the second replacement fails on the port.
- `stopApp` parks the app without ending the run, and refuses an essential app still gating an
  initial wave, so `startAfter` dependents are never bypassed. Automatic restarts (`watch`,
  `restartOn`, reactive links) skip an intentionally stopped app so file edits do not resurrect it;
  manual ones (`r`, `s`, `buncargo restart`) start it again.
- In the registry a new pid is a new process generation, the one update allowed to take a
  `stopped`/`failed` app back to `starting`.
- A restart that retired the old process but cannot spawn the replacement fails the app
  (`kind: "restart"`): a retired process's exit is never reported, so nothing else moves the row off
  `restarting`. The session keeps the last pid, so `stop()` still finds it. A row only says
  `starting` once a restart has begun, so a restart asked for after the run ended changes nothing.
- A restart that retires a launcher while its exit is still looking for the server it detached
  waits for that lookup and stops the server, which would otherwise be adopted beside the
  replacement.

## Apps started after startup

`SessionControls.start(apps)` adds apps the run left out (`AppSupervision.add`, as `optional`,
since the run went on without them). Their secrets load before any is added. They spawn one
`startAfter` layer at a time; one that does not come up is parked and every app after it is failed
with no process (generation 0), naming it. A restart of such an app is its first spawn, one at a
time per app, so fixing the prerequisite and pressing `r` brings it up once. A start asked for
before the run binds `RunOutput.startApp` waits for it (`whenStartAppBound`) rather than being
refused.

- `pipeline.ts`'s `LateStart` is refused once the session is ending (its entry is being released,
  and a claim would publish it again). It takes leases and rows first (one more `claimApps`, which
  lists the reused apps again, or the entry would drop them), then the egress proxy if needed, then
  the session. A refusal or throw gives the leases back and republishes without the rows, or `wait`
  and `ls` read them as starting for good.
- `cli/dev-late-start.ts` handles one request at a time (`bindLateStarts`), so a second `r` during a
  first start's claim answers that the app is already starting. All late apps are `essential: false`
  (a held lease skips rather than throws). A service the app needs and the run did not start comes
  up first (`prepareServices`). It refuses an app whose service will not start, and one whose
  `preflight` fails without a terminal (a login cannot be asked for over the TUI).
- Late apps' ports are classified first, like startup's (`servedElsewhere`): `prepareAppPort` kills
  a holder under the checkout, so without it a late start kills the same app running in another run
  of the checkout. The app itself answering elsewhere is refused; a required app answering
  elsewhere is used there; a port held by something else refuses the start.
- Reactive tasks are selected at startup and the link watcher is armed at startup only: a late
  app's reactive links restart it only when a startup app already armed them.

## Stop grace

- An app gets its `stopGraceMs` between SIGTERM and SIGKILL on every path, because an app that saves
  data on exit (the Firebase export) loses it to the first path that kills it early. Group stops
  (`terminate.ts`) SIGKILL what still runs once the grace passes, after reading its identity again.
  Port stops (`killPortOwner`) are done as soon as the port binds, and SIGKILL only a listener that
  still holds it at the timeout and is still the process signalled.
- `runs.json` records the grace, so `buncargo stop <app>` waits as long, and stopping a whole run
  waits the longest plus 10 s (`runStopGraceMs`) before killing the `dev` process, which is still
  stopping its apps.
- Once an app's process is down, `terminate` waits up to 2 s for its port and `extraPorts` to bind
  (stop, restart, retire, before a respawn, before `dev` exits), so `buncargo stop` returns with the
  ports free. A port still held is left to the next start, which stops a holder of this checkout and
  names any other.
- `stopAgain` is keyed to the output, not to who sent the first signal, because the process that
  spawned the app reads its output until the pipe closes on every path (`stop`, `stop <app>`,
  `restart`, Ctrl-C, the idle stop, `--takeover`). It cannot reach a process nobody reads (an
  adopted server, a leftover whose run is gone); those wait out `stopGraceMs`. firebase-tools
  ignores a signal within 100 ms of the last, so `afterMs` must stay above that.

## Descendants and leftovers

- Signals reach the app's process group. A CLI that spawns servers `detached` (the Firebase JVMs)
  puts them in groups of their own that outlive it on their ports, and once their parent is gone
  nothing links them to the app. `stopDescendants` records the tree (pid and birth identity) before
  the first signal and every 250 ms while it stops, then stops what still runs (2 s grace, then up
  to 1 s for killed ones to release ports). A pid whose identity changed is never signalled. It is
  opt-in because a build tool's daemon (Nx, Gradle) is meant to outlive the app.
- An app that exits on its own with `stopDescendants` is cleared by `clearAfterExit`, after the exit's
  verdict (a failing run never waits on it): what is left of its group, and only this checkout's
  process on its port and each `extraPorts`. Both get 2 s, not `stopGraceMs`: what saved data is
  gone. The retire and `stop()` wait for that clearing, so a restart never spawns beside it. It stays
  quiet after SIGTERM/SIGINT: that is a stop someone asked for, racing `buncargo stop` to the same
  descendants.
- What a run that died outright left behind is cleared before the next spawn: `clearExtraPorts`
  treats a process of this checkout on an `extraPorts` port like a leftover on its port, reusing the
  wave-1 snapshot (which includes `allocatedExtraPorts`) on the first spawn and taking a fresh
  snapshot on restarts. A start whose snapshot names a foreign holder reads the port again for up to
  a second before refusing it: the holder may have exited since.
- Late-starting an app in a live supervisor (`dev-late-start.ts`, driven by `buncargo start` /
  `restart` / TUI `r`) lazily prepares any `missingServices` (containers + migrations + scoped
  `beforeApp` / `beforeServers` hooks, preserving the live run's idle-hold claim and already-ready
  services) before spawning the app, rather than refusing apps whose services were not in the
  initial profile.
- The row's `exit` ("exit 1", "signal SIGKILL") is dropped on a new pid and when the row was already
  `stopped`, and `stop <app>` clears it, since its signal reached the run as an unasked exit.

## Watching files and reactive tasks

- `app-watch.ts` starts after the waves, so a save mid-start cannot race readiness, and only for
  apps this run spawned; it restarts through `restartApp`, which already retires, waits and
  serializes. Paths resolve from the owner's directory (an app's `cwd`, a task's `cwd` else its
  app's, `functionsBuild.cwd`, each else the root), kept as is for existing configs.
- A watch path that names nothing is a setup check (`missingWatchPaths` in `watch-paths.ts`, a leaf
  both `core-checks.ts` and Firebase's checks import), not just a warning as the watcher starts,
  which nobody reads.
- `ReactiveTaskRunner` runs `onAppReady`/`watch` tasks single-flight with at most one coalesced
  follow-up, non-fatal on failure (the session never ends over one), triggered by readiness and
  every restart, by watched changes (not under `--no-watch`) and manually. `cancel(name)` drops a
  queued follow-up and leaves the task `stopped`, not failed.

## Exclusive leases

- `core/leases.ts` keeps exclusive leases in `~/.buncargo/leases.json`, held by the `dev` process
  and free once it is gone. Acquisition and `transferLease` share a per-key gate, and transfer
  checks the holder before stopping and again before writing. The registry lock is never held
  during the stop, so the old run can release its leases.
- `cli/dev-leases.ts` takes over through `stopTarget`, requiring a successful stop and refusing a
  starting app without a pid. Declined, it skips an `essential: false` app (repeated into the TUI's
  Overview, which hides the scrollback) and refuses an essential one. Every refusal names the
  holder's checkout and `--takeover`: a run that quietly starts without the app is the bug.
- A library `start()` takes the same leases (`environment/app-leases.ts`) but can neither prompt nor
  take over: it skips an `essential: false` app with a warning and throws for an essential one. A
  start that fails gives back only the leases it took, since an earlier `start()` of the same
  environment may still hold another.
