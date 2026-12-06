# Process supervision

`src/core/process/` holds, by concern:

- **Commands run to completion:** `exec.ts`, the one way to run a command and read what it
  printed: `runSync` (argv, never throws) and `execAsync` (argv or a shell string, cancellable,
  `throwOnError: false` for probes). Both count toward `--timing`'s subprocesses. The production build
  (`buildCommand`s, `environment/pipeline.ts`) runs through it.
- **Starting apps:** `dev-servers.ts` (waves, port preparation, readiness, captures, restarts,
  late starts), the single-app spawn it drives (`app-process.ts`: the `$SHELL`, pipes or a
  pseudo-terminal (`pty-app.ts`), the attached app's terminal, prebuild), `start-order.ts`
  (`startAfter` layers), `worker-ownership.ts` (one checkout per worker) and `reactive-tasks.ts`.
- **Owning apps:** `app-supervision.ts` (processes, restarts, adoption, exit verdicts), the
  lifecycle value it applies (`app-lifecycle.ts`), adoption of a daemonizing server
  (`find-detached-app.ts`, `detached-app.ts`), `app-watch.ts`, `port-drift.ts`.
- **Output:** `run-output.ts` (one feed for stream mode, the TUI and the log files),
  `app-screen.ts`, `app-logs.ts`, `line-splitter.ts`, and the scanners: `output-capture.ts`,
  `milestones.ts`, `stop-again.ts`, `warm-up.ts`, `capture-restarts.ts`.
- **Stopping:** `terminate.ts` (group signals, identity checks, grace), `descendants.ts`,
  `signal-tree.ts`, `process-walk.ts`, `process-table.ts`, `child-guard.ts`, `user-scope.ts`.
- **Ports:** `port-owner.ts` (who holds a port, the reuse/kill/fail classification,
  `killPortOwner`) over `port-snapshot.ts` (one reading of every listener).
- **Liveness:** `lifecycle.ts` (`isProcessAlive`).

`process/index.ts` re-exports the names other directories share.

## Liveness

`isProcessAlive` counts `EPERM` as alive. It is the ordinary answer when an unelevated CLI asks
about the root hosts daemon, and only `ESRCH` means gone. Reading `EPERM` as dead had a dev run
break the daemon's registry lock the moment it held one (the exact race the lock exists to
prevent) and prune every route the daemon owned.

On a server's exit zero, `find-detached-app.ts` reads the shared port snapshot for a listener
outside the exited group and records its birth identity; supervision adopts it as a
`DetachedApp` (`detached-app.ts`, watched with `kill(pid, 0)`), republishes its pid and cleans it
up with the session. Astro foreground markers default beneath app overrides.

buncargo's own long-lived tools (frpc, cloudflared) run under `child-guard.ts`: a small parent
that stops the tool when the stdin buncargo holds reaches EOF. That is the only cleanup a SIGKILL
leaves us, and a cloudflared spawned detached on its own outlived a hard-killed `dev --expose`
with its public tunnel still open.

## Ordering and output capture

`start-order.ts` turns `startAfter` into layers inside the tunnel phases (without `startAfter`
a phase is one layer, the old wave). When a blocking `AfterAppsTask` (such as `seed.afterApps`
with `beforeApps !== false`) is supplied, `planSpawnOrder` separates the barrier apps and their
transitive `startAfter` dependencies into `beforeBarrier` waves so `dev-servers.ts` can await them,
run the task, and only then spawn `beforeTunnels` and `afterTunnels`. When `beforeOtherApps` is
`false`, all apps follow normal waves while the task starts as soon as its `afterApps` report ready
and is joined before `onReady`.

`output-capture.ts` matches complete lines only, because a URL cut off mid-chunk is still a valid
URL. For the same reason it joins rows an app wrapped itself (Ink at a narrow pane's width) back
onto a line ending in a URL (`joinWrappedUrls`), holds a trailing `\r` for its `\n`, never takes
an incomplete `publicUrl` (`looksLikeCompleteUrl`: a dotted host with a TLD, not stopping inside
`trycloudflare.com`), and lets a URL ending the newest line wait for the row that may continue
it. An app's piped bytes become the lines `RunOutput` shows and logs through `line-splitter.ts`: a
streaming decoder (a character cut at a chunk boundary used to become U+FFFD) and a 64 KiB cap per
line. The scanners read the raw text instead, because `AppScreen` holds a redrawn footer back until
the app exits, which is where Shopify CLI prints its tunnel URL. They turn it into stripped,
complete lines through one feed, `createStrippedLineFeed` in `output-capture.ts`: an escape still
open at a chunk's end and a trailing `\r` wait for the next chunk, so a colour code cut in two is
still stripped.
`milestones.ts` is the simpler scanner beside it for `AppConfig.milestones`: one per process
(`watchForMilestones` in `spawnOnce`), complete lines only, every match reported, including a line
printed again, which `captures` would drop as unchanged. Each spawn calls its listeners (captures,
`readyWhen`, milestones, `stopAgain`) from one list, in that order. Each goes to `onMilestone` with the pid of
the process that printed it: the supervisor's once it knows the process (an adopted detached
server included), the spawned child's before, since output can arrive before `register`. The
run's `appRowEvents` records it on the app's row (`RunPatch.milestones`), in stream mode and the
TUI alike, since both spawn through here. A milestone marked `failed` keeps the mark. An
integration reports a step the output does not show through the `step` in the `AppReadyTools`
`appReady` hands `onAppReady` (with `restart`, `autoRestartApp` for that app): `reportStep`
announces it on the app (its pane, its log as `[buncargo] …`, a stream-mode line), adds it to
`buncargo.log` as `<app>: <text>`, and sends it to `onMilestone` under the app's current pid.
`AppConfig.warm` reports through the same `reportStep`: each time a process of the run becomes
`ready` (the supervisor's `onPhase`, so every restart too), `warm` in `dev-servers.ts` hands
`warmUp` (`warm-up.ts`) the loopback origin and the paths. It requests them one at a time, off
the startup path (readiness, waves and `dev --detach` never wait), and stops silently once the
app's `generation` moved on or the run ends. A 5xx, a timeout or a refused connection is a
`failed` step, never the app's failure. The row records the list (`warm`), which `wait --warmed`
matches against those steps.
`AppSupervision.retire` replaces a child for `restartOn` without its exit counting as a crash: a
retired child is in `replaced`, and its exit is handled once.

## One lifecycle per app

`app-lifecycle.ts` is an app's life as a value (`AppLife`: phase `starting | ready | restarting |
reused | down`, a standing `essential | optional | probation | parked`, a generation, the pid, and
how it ended) and a pure `transition(life, event)`. `AppSupervision` is the one owner of each app's
spec, process and life, applies every step and reports it once through `onPhase`
(`onAppPhase` outside): the rows (`RunOutput` feeds stream mode, the TUI and the log files) and
the run registry (`appRowEvents`) read the same value. Before this, an essential app on probation
that exited 0 was `failed` in the registry and `stopped (exit 0)` on its row, judged by two formulas
at two times. An exit's verdict is decided by `transition` at the exit: `failed` for an app gone
before its readiness check passed (unless the run is ending), else by the exit code, with a spared
(`optional`, `parked`) worker exiting 0 only stopped. An app with no check (a worker,
`healthEndpoint: false` without `readyWhen`) is read by its code, so a one-shot that exits 0 has
stopped. `afterExit` says what the exit does to the run, and `runVerdict` whether going on without
the failed essential apps ends it. Errors that end a run over one app are `AppFailure { app, kind }`,
which `run-failure.ts` reads instead of searching the message. The supervisor registers no signal
handlers: it follows the `AbortSignal` it is given, and `startDevServers` turns SIGINT, SIGTERM and
SIGHUP into one.

## Failure and non-essential apps

`keepOthersOnFailure` (on in `dev` unless `options.onAppFailure: "stop-run"`) waits for each app of
a wave on its own, then stops and parks the ones that never came up, crashed at boot included:
until it is ready, each essential app of the wave is on probation, so its exit leaves the decision
to the wave instead of ending the run. The attached app is never on probation: quitting it ends the
run. Every process has one readiness wait (`appReady`: `readyWhen`, then the caller's
`waitForHealth` for that one app), shared by the wave, the sparing of the others and the side
checks, and the app is marked ready the moment it resolves: before, the sparing pass reported
nothing until the slowest app of the wave settled, so `buncargo wait --app=api` waited out `web`'s
whole timeout. Probation ends when the wave's waits settle, not at a deadline: a worker or
`healthEndpoint: false` app without `readyWhen` is ready once the rest of its wave is, so it is
spared only while the wave comes up, and its crash after that ends the run. A boot window was left
out on purpose: either every wave with a worker waits it out, or a crash inside it needs a verdict
after the wave moved on. `AppSupervision.fail` is the one path for an app that did not come up or
could not be restarted, at start, after a side check and after a restart: it decides with
`runVerdict` (a later app `startAfter`s a failed one, an `AfterAppsTask` requires it via
`RequiredByTask`, or nothing else is left) before anything is
parked, so a row on probation offers no restart until then, and a run about to fail never says the
rest keeps going. A parked app is spared like an `essential: false` one until a ready process makes
it essential again: from then its crash ends the run. A reused app (another process serves its
port) that fails its check is reported failed and left running, since this run can neither stop
nor restart it.

`port-drift.ts` watches every wave (one watcher per wave, or per side check, over whichever of its
apps are still coming up, one listener snapshot a second): an app whose process tree listens on
another port while its own is held by something else fails at once. It connects to the assigned
port and never binds it, because a probe that bound it could push the booting app off. A port the
snapshot does not list but that answers is read again before it counts as an unidentified holder:
an app that binds its port after its other ones (the Firebase emulator UI, after the emulators)
can do so while a slow `lsof` runs, and the connect then reached the app itself, failing a healthy
start with "held by an unidentified process (… often a system service)".

An `essential: false` app's exit never ends the run; `AppSupervision.wait()` keeps waiting while
a spared app is down, and its readiness never gates a wave (it is checked on the side, also after
every restart). Each readiness wait belongs to one process generation: exit or replacement aborts
it, and `ready(name, generation)` only promotes that generation while it is coming up, so a late
check cannot report a dead or replaced app ready. A side check that fails goes through
`AppSupervision.fail`, so no row stays `starting`. The same holds for what an exit shows: an exit's
row is shown after the app's last screen flushes, read from the app's life then (parking may have
said more), and dropped once a newer generation exists.

`AppSupervision.restart` runs restarts of one app one after another (a request before the first
has begun joins it): two at once would both retire the same child and the second replacement fails
on the port. `AppSupervision.stopApp` is serialized on the same per-app chain (`serialize`): it aborts the app's
`process` signal with `AppStopped`, retires its child, and applies `{ type: "stopped" }` to park
the app without ending the run (refusing an essential app still gating an initial startup wave so
`startAfter` dependents are never bypassed). Automatic restarts (`watch`, `restartOn`, reactive
links) skip an intentionally stopped app so file edits do not resurrect it; manual restarts (`r`,
`s`, `buncargo restart`) still start it again. In the run registry a new pid is a new process generation, the one update allowed to
take a `stopped`/`failed` app back to `starting`. A restart that retires the old process and cannot
spawn its replacement fails the app (`kind: "restart"`): a retired process's exit is never
reported, so nothing else would move the app's row and registry entry off `restarting`. It is
parked when the run spares it, otherwise the end of the run, which would else wait on an app that
is gone. The session keeps the app's last pid, so `stop()` still finds it. A row only says `starting` once a restart has begun, so a restart asked for after the run
ended changes nothing. A restart that retires a launcher while its exit is still looking for the
server it detached waits for that lookup and stops the server, which would otherwise be adopted
beside the replacement. An adopted server is watched with `kill(pid, 0)`; its identity is read only
before it is signalled.

A non-essential worker that dies while its ownership is being claimed (before or while the claim
is written) is handed to the supervisor anyway (`spawnOwnedWorker`'s `allowEarlyExit`), with no
claim left behind and its process group stopped first, since what it spawned would otherwise run
unowned. `AppSupervision.register` reports the exit of a child that is already gone, which never
emits `exit` to it: otherwise a crash at boot failed the whole start, the one thing
`essential: false` promises not to do.

## Apps started after startup

A session's controls (`SessionControls`, handed to `onReadyWatch` once the waves settle) include
`start(apps)`: apps the run left out at startup join it. `AppSupervision.add` supervises them, as
`optional`, since the run went on without them; their secrets load before any is added, so a
missing one takes on none. Each row reads `starting` from the moment it is added, before it
spawns. They spawn in the background, one `startAfter` layer at a time, each layer ready before
the next; the last is checked on the side like a restart. One that does not come up is parked,
and every app still to spawn after it is failed with no process (generation 0), naming it; an
error nothing expected (a watcher the OS refuses is only announced) fails the late apps, never
the run. A restart of such an app is its first spawn (`restartApp` sees generation 0 and
`down`), one at a time per app (`firstSpawns`), so fixing the prerequisite and pressing `r`
brings it up once.

A start asked for before then (`r`, `buncargo restart` while an overlapping seed or a later wave
still runs) waits for the run to bind `RunOutput.startApp` (`whenStartAppBound`) rather than
being refused; closing the output ends that wait with nothing started.

`pipeline.ts` wraps it as `LateStart` (`onLateStart`), refused once the session is ending (its
entry is being released, and a claim would publish it again): the apps' leases and rows first (one more
`claimApps`, which lists the reused apps again, or the entry would drop them), the egress proxy if
the run had none and one of them is guarded, then the session. A lease refusal, or a start that
throws, gives the leases back and publishes the entry again without the rows, or `wait` and `ls`
read them as starting for good. `cli/dev-late-start.ts` decides what a request means, one request
at a time (`bindLateStarts`), so a second `r` during a first start's claim finds the app part of
the run and answers that it is already starting: the app with its `requiredApps` the run has not
started, all `essential: false` (so a held lease skips rather than throws), refused when it needs
a service the run did not start, since adding containers to a running stack is a new start, or
when a `preflight` step of theirs the start did not run fails without a terminal
(`runLatePreflight`: a login cannot be asked for over the TUI). Their ports are classified first,
as startup's are (`servedElsewhere`, `classifyCliApps`): spawning skips straight to
`prepareAppPort`, which kills a holder under the checkout, so without it a late start killed the
same app running in another run of the checkout. The app itself answering elsewhere is refused; a
required app answering elsewhere is used there; a port held by something else refuses it.
Reactive tasks are selected at startup and do not grow with it, and the link watcher is armed at
startup only: a late app's reactive links restart it only when a startup app already armed it.

## Stop grace

An app gets its `stopGraceMs` (`AppSupervision.graceFor`, default the session's
`shutdownGraceMs`) between SIGTERM and SIGKILL on every path, because an app that saves data on
exit (the Firebase emulators' export) loses it to the first path that kills it early. There are
two kinds of path. One stops a process by its group (`terminate.ts`: stop, restart, retire, the
detached-adoption path, `buncargo stop <app>`): SIGKILL follows once the grace passes with
anything of the group still running, after its identity is read again. The other stops whatever
holds a port (`killPortOwner`: the takeover, a leftover app that fails its health check, `stop` of
a reused app, a leftover under the checkout at start), with the grace as its timeout: it is done
as soon as the port binds, and SIGKILL goes only to a listener still holding it at the timeout
that is still the process it signalled. `runs.json` records the grace, so `buncargo stop <app>` waits as long, and stopping a
whole run waits the longest one plus 10 s (`runStopGraceMs`: 5 s of its own teardown, 3 s for
`stopDescendants` survivors, 2 s for ports) before killing the `dev` process, which is still
stopping its apps.

Once an app's process is down, `AppSupervision.terminate` waits up to 2 s
(`waitForPortsReleased`) for its port and `extraPorts` to bind: on stop, restart and retire,
before a respawn and before the `dev` process exits, so `buncargo stop` (which waits for that exit)
returns with the ports free. A free port costs one bind probe. A port still held at the deadline
is left to the next start, which stops a holder of this checkout and names any other;
`buncargo stop <app>`, which signals the app itself, waits on its recorded port and `extraPorts`
(on its `runs.json` row) the same way, and warns about one still held.

`stopAgain` (`stop-again.ts`) is a listener per spawn beside `milestones`, on the same line feed:
the first complete line matching its pattern arms one unref'd timer, which sends the app's group
SIGTERM again `afterMs` later if the leader still runs. It is keyed to the output, not to who sent
the first signal, because the process that spawned the app reads that output until the pipe
closes, in stream mode and the TUI, during a retire and a run's teardown alike: so it holds for
`stop` (the run stops its apps), `stop <app>` (signalled from outside, read here), `restart`,
Ctrl-C, the idle stop and `--takeover` of another run (which stops that run). It cannot reach a
process nobody reads: an adopted detached server (`DetachedApp`), or a leftover a takeover kills
by port whose run is gone; those wait out `stopGraceMs`. firebase-tools ignores a signal within
100 ms of the last, so `afterMs` must stay above that.

Signals reach the app's process group. A CLI that spawns its servers `detached` (the Firebase
emulators' JVMs) puts them in groups of their own, which outlive it on their ports, and once their
parent is gone nothing links them to the app. An app with `stopDescendants` is stopped through
`terminateOwnedProcess(…, { descendants: true })`: `Descendants` records its process tree (pid and
birth identity) before the first signal and again every 250 ms while it stops, and once the group
is down sends what still runs as itself SIGTERM, then SIGKILL after 2 s, and waits up to 1 s for
the killed ones to be gone, since they hold their ports until then. A pid whose identity
changed is never signalled. It is opt-in because a build tool's daemon (Nx, Gradle) is meant to
outlive the app. `buncargo stop <app>` records the tree the same way when its row says `stopDescendants`
(`terminateProcessGroup(…, { descendants: true })`). An app's process that exits on its own
(`AppEnd.unasked`: not retired, the run not ending) is cleared by `AppSupervision.clearAfterExit`
when it sets `stopDescendants`, after the exit's verdict (a failing run never waits on it): what
is left of its group goes, and `clearLeftovers` reads the port and `extraPorts` at once and stops
only the process of this checkout it found on each, if it still holds it, leaving anyone else's
and a newer start's (a crashed CLI's JVMs are the init process's by then, so only their ports
name them). Both get 2 s, not `stopGraceMs`: what saved data is gone. It says what it stopped
("exited with 1; stopped what it left on port …") unless the exit was SIGTERM or SIGINT: that is a
stop someone asked for (`buncargo stop firebase` stops the same descendants itself and races this
clearing to them), so finishing it is no news. The exit's handling waits for
it, and `retire` and `stop()` wait for that, so a restart never spawns beside them. The run's row records `exit` ("exit 1",
"signal SIGKILL"), which `status` prints after the row's status: `failed (…)` for what the exit's
verdict counts as a failure (a crash, SIGKILL), `exited (…)` for a `stopped` row (exit 0, a stop
signal from outside); `nextAppRow` drops it on a new pid and
when the row was already `stopped`, and `stop <app>` clears it, since its signal reached the run as
an unasked exit. What a run that died outright left behind is cleared before the next spawn
instead: `clearExtraPorts` treats a process of this checkout on one
of the app's `extraPorts` like a leftover on its port, with a fresh snapshot of those ports (the
wave's covers only the apps' own), on the first spawn (`prepareAppPort`) and in the spawner every
restart calls. Both prepare ports from one `PortScope` (the checkout, project, runtime) built per
run and the app's `AppPorts`. A start whose wave snapshot names a foreign holder reads the port
again for up to a second (`currentPortOwner`) before refusing it: the holder may have exited since
the snapshot.

## Watching files and ready-by-output

`app-watch.ts` is the `watch` config: one recursive `fs.watch` (FSEvents) per path, debounced,
restarting through `restartApp`, which already retires, waits and serializes. Watchers start after
the waves, so a save mid-start cannot race readiness, and only for apps this run spawned. Paths
resolve from the owner's directory, which differs by owner and is kept as it is for existing
configs: an app's `cwd`, a task's `cwd` (else its app's), `functionsBuild.cwd`, each else the
root. A path that names nothing gets one warning as the watcher starts, which nobody read in
Kanpla (a task's `paths` repeated its `cwd`), so `watch-paths.ts` (`missingWatchPaths`, a leaf
both `core-checks.ts` and firebase's checks import) is a fast setup check: `doctor` and every
start name the resolved path and the base it came from.

`reactive-tasks.ts` (`ReactiveTaskRunner`, built by `createReactiveTasks` for `startDevServers`
and for a session with no apps that stays open) drives finite one-shot tasks configured with
`onAppReady` or `watch`: single-flight with at most one coalesced follow-up run, non-fatal on
failure (reporting `detail: "exit <n>"` and `rerunCommand: "buncargo run <name>"` into `RunOutput`
and `.buncargo/logs/<run>/<name>.log` without ending the dev session), triggered on initial app
readiness and every restart via `AppSupervision`'s `onPhase`, on watched file changes via `watchApp`
(skipped under `--no-watch`), and manually via `output.controls.restart(taskName)` (TUI `r`).
`ReactiveTaskRunner.cancel(name)` (wired to `output.controls.stop` / TUI `s`) aborts a running task's
per-run controller, drops any queued follow-up run, and transitions it to `stopped` without failing
or ending the session.
`signal-tree.ts` and `find-detached-app.ts` stay separated from `port-owner.ts` and
`detached-app.ts` so `terminate.ts` and `exec.ts` never pull container runtimes into the
config-authoring entry (`src/index.ts`).

`readyWhen` is matched by a scanner created per spawn (`watchForReady`), not through `captures`,
whose scanner reports a value only when it changes and would never see the line again after a
restart; `waitForDevServers` skips those apps and `waitForPrinted` runs before the wave's health
wait.

## Exclusive leases

`core/leases.ts`: exclusive leases in `~/.buncargo/leases.json`, held by the `dev` process and free
once it is gone. Acquisition and `transferLease` share a per-key gate; transfer checks the observed
holder before stopping and again before writing. The registry lock is never held during stop, so
the old run can release its leases. `cli/dev-leases.ts` takes over via `stop.ts`'s `stopTarget`,
requiring a successful stop and refusing a starting app without a pid. Declined, it skips an
`essential: false` app (returned, dropped from the spawn set before the summary and banner, and
repeated into the TUI's Overview as events, because the TUI hides the scrollback) and refuses an
essential one. Every refusal names the holder's checkout path and `--takeover`: a run that quietly
started without the Shopify CLI was the bug.

A library `start()` takes the same leases through `environment/app-leases.ts`, for its session,
and can neither prompt nor take over: it skips an `essential: false` app with a warning and throws
for an essential one. `core/app-leases.ts` holds what both say about a holder. A start that fails
after taking leases gives back only the ones it took (`releaseLeases` with `keys`), since an
earlier `start()` of the same environment may still run an app holding another; `stop()` gives
back the rest.
