import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { interpolateCliName } from "../core/runtime-flags";
import { CliError } from "./errors";

/**
 * What an AI agent working in a buncargo checkout should know.
 *
 * `buncargo help agents` prints it, and `buncargo setup --agents` keeps a short
 * block in the project's `AGENTS.md` that points here. It lives in code rather
 * than in `docs/` so the copy an agent reads is always the installed version's.
 *
 * Every line answers something agents got wrong in real sessions: polling with
 * `sleep`, `nohup … & disown`, grepping the compose file for credentials,
 * `docker exec` into another worktree's database, `dev --reset` to "fix" a
 * migration.
 *
 * The core is short on purpose. Agents read it through `| head -60` or a grep,
 * and a 12 KB guide cut that way never showed its "Databases" and "When
 * something fails" sections, so the agents that hit a full port range started
 * Postgres with `docker run`. The rules that must not be missed and the
 * failure recipes come first; the rest is `help agents <topic>`.
 */
const CORE = `# buncargo for agents

This checkout runs its services (databases, caches) and apps (dev servers)
through buncargo, with ports, containers, URLs and a database of its own.
Ask buncargo for them; never reuse another checkout's or hardcode a port.

Never:
- \`docker run\` a database or \`docker exec\` into one by name: other worktrees
  run their own. Use \`bunx buncargo sql\` (\`help agents db\`).
- \`nohup\`, \`&\`, \`disown\` or \`sleep\` loops: \`dev --detach\` and \`wait\` do it.
- \`dev --reset\` (deletes this checkout's database) or \`dev --down --all\`
  (stops every checkout), unless the user asked for exactly that.
- Edit \`.buncargo/\`, \`~/.buncargo/\` or generated files, set
  \`BUNCARGO_PORT_OFFSET\`, or kill processes and containers by name.

Use:
- \`bunx buncargo dev --detach\`: starts the run, returns once apps are up.
- \`bunx buncargo wait --app=<app>\`, \`bunx buncargo status --json\`.
- \`bunx buncargo url <app|service>\`, \`bunx buncargo env --get DATABASE_URL\`.
- \`bunx buncargo exec -- <command>\` runs a command with this checkout's env.
- \`bunx buncargo sql -c "<sql>"\`, \`bunx buncargo logs <app> --errors\`.
- \`bunx buncargo check\`: its last line is exactly \`PASS\` or \`FAIL: <steps>\`.
- \`bunx buncargo stop\` stops this checkout's run. Before you finish a task,
  run it unless the person is still using the app. A run in their own
  terminal is left running (exit 3): leave it.

When something fails:
- The cause and the next command end the output. Add \`; echo $?\`, not \`| tail\`.
- "Could not allocate a free port block": \`dev\` takes back an idle block on
  its own, so this lists holders still in use. Tell the user (\`help agents ports\`).
  \`"unallocated"\` in \`status --json\` means the ports shown are not yours.
- "a stale stack of this checkout": \`bunx buncargo dev --detach --replace-stale\`.
- Infisical session expired (\`bunx buncargo secrets check\` exits 2): ask the
  user to run the \`infisical login --domain=…\` it prints. Never call
  \`infisical\` yourself; no buncargo command prints a secret's value.
- Anything else: \`bunx buncargo doctor\`, then \`help agents fail\`.

More: \`bunx buncargo help agents <topic>\` (or \`all\`), topics:
TOPICS.
Source: https://github.com/HansKristoffer/buncargo (dist/*.js.map map to it).`;

interface Topic {
	name: string;
	/** Other names agents ask for it by (\`help agents sql\`). */
	aliases?: readonly string[];
	body: string;
}

const TOPICS: readonly Topic[] = [
	{
		name: "start",
		body: `## Start and stop

- \`bunx buncargo dev --detach\` starts the run in the background and returns once
  every app is up. Exit 1 names the apps that did not come up; the others keep
  running. Exit 0 also when every app was already running and is reused. Exit
  2: still starting after 10 minutes; the run goes on, so wait with
  \`bunx buncargo wait --app=<app>\`. Do not use \`nohup\`, \`&\` or \`disown\`.
  It returns before a seed that runs after the apps (\`seed.afterApps\`).
  \`dev --detach --wait-seed\` starts and waits for the seed in one command:
  exit 1 when it failed (\`buncargo logs seed\`), as \`wait --seed\` does.
  Add \`--wait-warmed\` to also wait until every configured \`warm\` route
  answers \`< 500\` (exit 1 with the failing route in \`failures\` if any
  answers 5xx).
  On a run already started, \`bunx buncargo wait --seed\` waits for it (at
  once when it is done): exit 0 succeeded or not needed, 1 failed, 2 timed
  out (\`--timeout\`, default 120), 4 the run runs no seed after its apps, 5
  no run or it ended first; \`--json\` gives \`outcome\`, \`exitCode\`, \`seed\`
  (with \`durationMs\`). Test against seeded data only after it. An app with
  \`warm\` (paths a \`nextApp()\` compiles ahead) is requested in the
  background once ready; \`wait --app=<app> --warmed\` returns once every
  path is warmed, also when that was before the call: exit 3 when one failed
  to warm, 4 when the app has no \`warm\` list, 5 when no live run exists.
- To add apps to a live run, use \`bunx buncargo start <app> --wait --json\`.
  It waits even if the app was already starting. Exit 4 means the app failed,
  stopped or the run ended. Exit 5 means the wait timed out. Use \`--warmed\`
  to include the requested apps' warm routes.
- When it fails, the last block of its output names what failed (an app, the
  seed or a step), shows its last 20 lines and the setup checks that warned,
  and says what to run next: \`dev --detach; echo $?\` shows it with the
  exit code. Do not run \`dev\` again to find the cause.
  \`dev --detach --json\` prints the same as one JSON document: \`outcome\`,
  \`apps\` with their \`url\` and \`loopbackUrl\`, \`services\` with their URLs,
  \`portOffset\`, \`profile\`, \`notStarted\`, \`failures\` (with structured
  \`code\`), \`hostsWarnings\` when named
  URLs fell back to \`localhost:port\`, and \`linkWarnings\` for optional
  cross-repo link warnings. Redirect a \`--json\` document to a file of your
  own (\`mktemp\`), not a fixed \`/tmp\` path: two commands writing one file
  each write from its start, and the longer one's end stays after the
  shorter one. Running \`dev --detach\` again with purely additive
  apps or an additive \`--profile\` merges them into the live supervisor
  instead of spawning a second one (conflicting profile env/secrets/integrations
  exit 2). \`dev --detach --timing\` (or \`--timing-json\`)
  prints the startup breakdown without changing when it returns: a run
  whose \`seed.afterApps\` still runs reports it later (with \`--json\`,
  \`startup\` is absent and \`seed.status\` is \`running\`); add
  \`--wait-seed\` to wait for both.
- A profile with \`requireLocalHttps\` needs the local proxy even on Tailscale.
  Run \`bunx buncargo doctor --profile=<name>\` for trust and daemon checks.
- \`bunx buncargo start <app...>\` or \`bunx buncargo start --profile=<name>\`
  (alias \`up\`) adds apps to the live run (lazily starting any missing
  services and migrations in parallel) or starts a fresh detached run if none
  is active; pass \`--wait\`, \`--warmed\`, \`--json\` for \`StartJson\`.
- \`bunx buncargo dev --detach api\` starts only some apps (and the apps
  they require). \`--profile=<name>\` applies a configured profile (apps, env,
  secrets, links, egressGuard, tasks and integrations overrides; \`env\`,
  \`exec\`, \`run\`, \`generate\`, \`ci\`, \`secrets\` and \`links\` take
  \`--profile\` too). A profile's tasks run only under it:
  \`run <task> --profile=<name>\`.
  \`--with-links\` also starts missing linked repos in the background
  (\`required: true\` upstream repos before startup, optional downstream repos
  after this checkout is ready).
  \`bunx buncargo dev --up-only\` starts the services alone and returns once
  they are up (no \`--detach\`). \`dev --seed\` forces seeding, starting and
  gracefully stopping any \`seed.afterApps\` prerequisites (or reusing running
  ones).
- \`bunx buncargo stop\` (the same as \`stop --all\`; \`down\` runs it too;
  \`--json\` returns \`StopJson\`) stops
  this checkout's run, and removes the containers an ended run left waiting
  out its idle hold. A run someone started
  in a terminal (not with \`--detach\`) asks first, and without a terminal needs
  \`--force\`: only stop that one when the user asked.
  Exit 3 means it was left running on purpose; nothing running exits 0, and
  a mistyped flag 1. Exit 1 also means it could not stop it: a container
  runtime that refuses this user or does not answer may still run the
  containers, so \`stop\` and \`dev --down\` exit 1 rather than reporting
  nothing to stop. Once \`docker version\` answers, stop again.
  \`dev --down\` and a script's \`stop()\` keep services another live run
  of the checkout uses; \`stop --all\` stops that run first.
  \`bunx buncargo stop <app>\` stops one app and \`bunx buncargo restart <app>\`
  restarts one; \`restart <app> && wait --app=<app>\` waits for the new process.
  \`restart\` returns once the run answers: 1 when the new process could not
  start (it says why), 2 when no run started the app, 3 when the run refused
  (a script's \`start()\` takes no requests, or the app runs in another
  terminal): nothing was restarted. \`restart <app> --wait\` returns once the
  new process is ready instead (\`--timeout=<seconds>\`, default 120, 0 for
  ever, counted from the request, a queued one included; add \`--warmed\` to
  also wait until every path in the app's \`warm\` list has compiled): 4 when
  it failed, stopped or failed to warm instead, or the run ended first, 5 when
  it was not ready or warmed in time.
  Restarting an \`ephemeralData\` app in \`seed.afterApps\` (Firebase emulators
  with \`persist: false\`) empties it, so the run reruns the seed once it is
  ready (\`restart\` says so); \`--wait\` waits for that seed too, and exits 6
  when the seed failed. Restarting or stopping an app the seed needs
  (\`seed.afterApps\` and what they start after) while a seed runs, the
  run's own seed right after \`dev --detach\` included, never ends the run:
  the run stops that seed, never counts it as failed, and runs it again,
  forced, once those apps are ready (a stopped one once you \`restart\` it;
  one that failed fails the seed); \`restart\` says so and \`--wait\` waits
  for it. On the way \`--wait\` prints each step as it sees
  it, timed from the request: the new process, the steps its output showed
  (the app's \`milestones\`; for Firebase the emulators starting and
  "functions loaded: <count>"), the seed rerun starting; then ready and the
  seed's end with their times. A restart does not rerun Firebase's
  \`functionsBuild\`: the watch keeps the bundle current while the run lives,
  and the emulator reloads it, in a checkout under a hidden folder too.
- An app the running \`dev\` left out (not in its \`--apps\` or profile) is
  started in that run by \`bunx buncargo restart <app>\` (\`r\` on it in the
  TUI), with the \`requiredApps\` and services it has not started; then
  \`wait --app=<app>\` waits for it. It never ends the run if it goes down.
  Exit 3 means the run refused: another run holds the app's lease, its
  port is taken, a service it needs did not come up, or its preflight
  failed or needs a terminal (a login); the message says which. Asked while the
  run is still starting (its seed, a later wave), the run queues it and
  \`restart\` waits until it can start it (it says so); exit 1 when the run
  ended first, or when several runs of the checkout could start it (pick one
  with \`--run=<session>\`).
  An app already running elsewhere (another run, another terminal) is never
  started twice: asking for it is refused, and a required app running
  elsewhere is used there. Asking again while it starts exits 0.
  \`stop <app>\` stops it again. \`status\` lists them first (above).
  \`restart --json\` prints one document: per app its \`outcome\`
  (\`restarted\`, \`started\`, \`failed\`, \`not-found\`, \`refused\`), \`message\`
  and \`hints\`, for \`started\` the \`apps\` it starts, \`queued: true\` when it
  waited for the run's startup, \`reseed\` (the seed command) when the seed
  reruns, and with \`--wait\` a \`wait\` object: \`app\` (\`ready\`, \`failed\`,
  \`stopped\`, \`run-ended\`, \`timed-out\`), \`seed\` for the rerun, \`warmed\`
  when \`--warmed\` was passed, and
  \`steps\` (\`step\`: \`spawned\`, \`milestone\`, \`ready\`, \`seed-started\`,
  \`seed-ended\`, \`warmed\`; \`text\`; \`elapsedMs\` from the request; \`failed\` on a step that went wrong). With \`--json\`
  the steps print to stderr as they happen; stdout stays the one document.
- Stopping usually takes seconds, the Firebase emulators included: they save
  their data first, then get a second SIGTERM that skips the Functions
  emulator's wait for queued calls (\`stopAgain\`). An app may still take its
  \`stopGraceMs\` (a minute for the emulators) when saving is slow. Let it
  finish; killing it loses that data.
- An app already running in another terminal is reused, not started twice.
  One that fails its health check is replaced when its run was started with
  \`--detach\` or is gone; one in someone's terminal needs \`--takeover\`.
- An interactive app (Expo) runs in a terminal of its own when you have none.
  Press its keys with \`bunx buncargo send <app> <keys>\`, e.g.
  \`bunx buncargo send expoApp r\` to reload it. Exit 3 means the app could not
  take them (it says why), 2 that no run started it. Do not wrap it in
  \`script\` or \`tail -f /dev/null\`.
- \`bunx buncargo expo sim\` opens this checkout's Expo app in its own iOS
  simulator. Expo's own \`i\` key opens whichever simulator booted first, which
  may be another worktree's.
- Apps with a \`watch\` config restart themselves when their files change; do
  not run them under \`bun --watch\` as well.
- Reactive tasks (\`tasks.<name>\` with \`onAppReady\` or \`watch\`) run finite
  commands (such as OpenAPI codegen) automatically during \`dev\` without
  killing the session on failure; rerun one on demand with \`buncargo run <task>\`
  (or \`r\` in the TUI), or disable file watchers with \`dev --no-watch\`.

## Readiness

- \`bunx buncargo wait --app=<app>\` blocks until the app is healthy (exit 0),
  failed (1), timed out (2) or was interrupted before it was healthy (130,
  143). With \`--hold\`, a signal after that exits 0; with \`--json\` (without
  \`--hold\`), prints \`WaitAppJson\` (\`--warmed\` and \`--step\` support
  \`--json\` too). Use it instead of
  \`sleep\` or \`curl\` loops.
- \`bunx buncargo wait --app=<app> --step=<regex>\` waits for a step the app
  records from now on (\`--since=30s\` or a timestamp counts earlier ones, the
  last reload before your edit included) instead of health: exit 0 on a match, 3 when a failed step came first, 1
  when the app went down, 2 on \`--timeout\`. It prints each step it sees.
  \`status\` shows each app's last step; \`status --json\` has them all in
  \`runs[].apps[].milestones\` (\`text\`, \`at\`, \`failed\`). After editing a
  Firebase function with \`functionsBuild.watch\`, right after the edit:
  \`bunx buncargo wait --app=firebase --step="functions reloaded"\`
  waits through "functions rebuild started", "functions rebuilt in <s>" and
  "functions reloaded: <n>", the emulator's reload that read the new bundle
  (not "functions loaded", which a reload of a half-written bundle also
  prints); a failed build ("functions rebuild failed …") or
  reload exits 3, and \`buncargo logs firebase\` has the build's output.`,
	},
	{
		name: "runs",
		body: `## Who owns a run and its containers

- A run is one \`buncargo dev\`, or one \`start()\` from a script.
  \`~/.buncargo/runs.json\` records it with its pid. \`bunx buncargo ls\`
  (alias \`ps\`, \`--json\` returns \`LsJson\`) lists
  the runs of every checkout, \`bunx buncargo status --json\` this one's.
- \`dev\` in a terminal: when it ends, its containers wait out an idle hold
  (three minutes, or \`options.autoShutdown\`) for the next run, then the
  watchdog removes them.
- \`dev --detach\`: the run is a background process of its own (its own systemd
  scope on Linux), not a child of your shell, so your session or harness
  ending does not stop it. \`bunx buncargo stop\` does, and so does the
  watchdog: after 2 hours with no request through its named URLs, no open
  connection to its apps' ports and no \`buncargo\` command in the checkout
  (any command, \`status\` included, resets the clock), and once its
  checkout has been deleted. \`dev --detach --keep\` turns the idle limit
  off, for a long job that nothing connects to. With
  \`BUNCARGO_HOSTS=tailscale\` there is no idle limit; \`dev --detach\` says
  which applies. \`bunx buncargo runs\` shows
  the time left (\`idleStopsAt\` in \`runs --json\`); when a run is gone,
  \`stop\` and \`ls\` say whether the watchdog stopped it and why. Start it
  again with \`dev --detach\`.
- A script that calls \`start()\` (a setup script, a test helper) and exits
  keeps its containers for as long as the checkout exists, unless it asked for
  a hold with \`claimRun({ idleTimeoutMs })\`. Its exit does not stop them.
  When it reused containers an ended CLI run was holding, it takes over that
  run's hold, and they go when the hold runs out after it ends.
- A run whose process dies without stopping (a crash, \`kill -9\`) loses its
  containers about 15 seconds after the watchdog notices.
- The watchdog is one background process per machine. Every 30 seconds it
  removes containers that nothing holds any more: a deleted checkout's, a run's
  whose hold ran out, a crashed run's, or a detached stack that outlived
  \`runs.json\` and sat idle for 2 hours. It never touches a live run's
  containers and never removes a volume, so a database survives every stop;
  only \`dev --reset\`, \`buncargo prune\` and \`buncargo gc\` delete data. The one
  exception is a machine that set \`BUNCARGO_PRUNE_DELETED_CHECKOUTS=1\`: there
  it also removes the volumes of a checkout deleted at least 10 minutes ago.
- A warning that names who removed this checkout's containers (a watchdog,
  \`stop\`, \`dev --down\`) explains a refused database connection: the
  stack is gone, not broken. Start the run again; report the remover to the
  user if it was another worktree's or another user's.`,
	},
	{
		name: "env",
		body: `## Reading the environment

- \`bunx buncargo url <app>\` prints the URL to open (\`--json\` returns
  \`UrlJson\`), and \`url <service>\` a
  service's (its connection URL, \`postgres://…\`, when it has no HTTP one).
  When \`BUNCARGO_URL_HOST\` is set, the person is on another machine: hand
  them that URL, not localhost. An app bound to \`127.0.0.1\` (\`nextApp()\`'s
  default, the Firebase Emulator UI) keeps its loopback URL, since nothing
  else answers: the person needs it on \`0.0.0.0\` (and
  \`firebase({ reachable: true })\`) to open it from there. With \`BUNCARGO_HOSTS=tailscale\` it is
  \`https://<machine>.ts.net:<port>\`, served by Tailscale; a warning at
  startup says when an app fell back to its plain URL, and
  \`bunx buncargo doctor\` says why. A plain \`http://\` URL on another host is
  no secure context (\`crypto.randomUUID\`, the clipboard and service workers
  fail there): a browser you drive on this machine gets
  \`bunx buncargo url <app> --local\`.
- Labelled values an integration describes are listed by \`url\` and under
  the apps in \`status\`: with Firebase's \`inspectFunctions\`,
  \`Functions inspector  127.0.0.1:<port>\` is where a debugger attaches to
  the shared functions worker (\`bunx buncargo url "functions inspector"\`).
- \`bunx buncargo env --get DATABASE_URL\` prints any variable the apps get, and
  \`bunx buncargo env --get ports.<name>\` one port.
  \`eval "$(bunx buncargo env --export)"\` loads them all into a shell.
- \`bunx buncargo status\` starts with one line per app (\`name  status  url\`).
  \`status --json\` is app states (\`runs\`, first), ports, containers and URLs
  as one object. A run whose service container stopped under it has
  \`health: "degraded"\` and the service's \`problem\`; \`plannedOffset\` set
  means the next \`dev\` moves the ports, so start the run before testing
  against them. An app whose process crashed or was killed, rather than
  stopped, reads \`failed (exit 1)\` or \`failed (signal SIGKILL)\`, and one
  that exited 0 or on a stop signal no one in the run sent \`exited (…)\`
  (\`exit\` on its row in \`--json\`);
  \`restart <app>\` starts it again. Apps a run left out are listed \`off\`
  with the command that starts each; in \`--json\`, each run's \`startable\`
  (\`apps\` it starts, \`missingServices\`, \`command\`). A seed after the
  apps (\`seed.afterApps\`) can still run while every app reads ready: \`status\` prints a \`seed:\` line
  (running for how long, or succeeded/failed and how long it took), and
  \`--json\` each run's \`seed\` (\`status\`: \`running\`, \`succeeded\`,
  \`failed\`, \`not-needed\`; \`command\`, \`startedAt\`, \`durationMs\`, and
  \`rerunAfter\` for a rerun after a restart, or after the apps that went
  down under a seed and stopped it). Test against seeded data only
  once it is no longer \`running\`.
- \`bunx buncargo env set KEY=VALUE\` overrides a variable for every run, exec,
  task, \`env\` and \`sql\` of this checkout (\`env unset KEY\` drops it). Use it
  for a mode the stack should keep (\`env set HUBSPOT_MODE=simulator\`) or when
  a shared \`.env.local\` points at another checkout's port, instead of
  prefixing every command with the variable.
- Cross-repo links (\`links\` in \`dev.config.ts\`): \`bunx buncargo links --json\`
  shows each linked repo's target checkout, URLs and exported env; \`env --get
  links.<name>.urls.<app>\` reads one value. \`dev --with-links\` starts
  missing linked repos automatically, and apps with \`restartOn: ["links.<name>"]\`
  (or links with \`onChange: "restart"\`) restart automatically when a linked
  repo comes up, goes down, or changes URLs. When several worktrees of a linked
  repo run at once, buncargo refuses to guess: pair this checkout with one via
  \`bunx buncargo links pin <name> <path>\` (\`links unpin <name>\` clears it),
  then \`bunx buncargo restart <app>\` if this checkout is already running.
- \`bunx buncargo exec -- <command>\` runs a command with this checkout's
  environment. \`bunx buncargo run <task>\` runs a configured task;
  \`bunx buncargo help\` lists them. When \`--profile\` is omitted and this
  checkout has an active run, \`exec\`, \`run\` and \`env\` inherit that active
  run's profile, live ports and URLs automatically (\`--profile=<name>\`
  overrides it). A task with \`egressGuard: true\`, or one borrowing a guarded
  app's env (\`app\`), runs behind a guard of its own with the config's
  \`egressGuard\` rules.`,
	},
	{
		name: "db",
		aliases: ["sql", "prisma"],
		body: `## Databases

- \`bunx buncargo sql\` opens the database's own client in this checkout's
  container. \`bunx buncargo sql -c "select …" --json\` runs one query and prints
  the rows as JSON. \`bunx buncargo sql redis -c "GET key"\` works for Redis.
- SQL in a heredoc or a pipe runs as a script and stops at the first error.
  Pass psql flags after \`--\` (\`-- -tA\`, \`-- -v name=value\`);
  \`-- -f file.sql\` reads a file on this machine. \`--json\` prints the rows of
  one SELECT or WITH; anything else runs as plain SQL, with a note on stderr.
- For a throwaway database (a migration check, a test run),
  \`bunx buncargo sql --create-scratch=<name>\` creates an empty
  \`scratch_<name>\` in this checkout's Postgres (recreated each time) and
  prints only its URL. It starts the Postgres service alone when it is down.
  \`bunx buncargo sql --drop-scratch=<name>\` removes it. Do not \`docker run\`
  a Postgres of your own.
- To use one that exists as it is: \`bunx buncargo sql --db=scratch_<name> -c
  "…"\`, and \`--db=scratch_<name> --url\` prints its URL.
- \`bunx buncargo exec --db=scratch_<name> -- <command>\` points every variable
  whose URL names this checkout's database (\`DATABASE_URL\`, direct and pooled
  ones) at that database. Do not rewrite \`DATABASE_URL\` by hand. It exits 1
  when the database does not exist or nothing points at it.
- \`bunx buncargo prisma <args>\` runs Prisma against this checkout's database,
  starting it if needed; its stdout is Prisma's alone, so
  \`bunx buncargo prisma migrate diff --script > migration.sql\` is only SQL.
  \`migrate reset\` and \`db push --force-reset\`/\`--accept-data-loss\` drop data
  and exit 1 without \`--yes\`: do not pass it to fix a migration, ask first.
- The project's installed Prisma decides the commands. Prisma 8 has no
  \`migrate deploy\`, \`db push\`, \`migrate reset\` or \`generate\`: use \`db
  migrate\`, \`db update\`, \`bunx buncargo dev --reset --yes\` (drops data: ask
  first) and \`contract emit\`. Its \`db update --delete\` needs \`--yes\` the
  same way. \`migration new\`, \`migration check\` and \`migrate-check\` below work
  on both.
- New migration: \`bunx buncargo prisma migration new <name>\`. It needs no
  terminal, prints only the new folder's path on stdout, and exits 1 when the
  schema has nothing new. Do not use \`migrate dev --create-only\` or pick a
  timestamp by hand. Before you push, \`bunx buncargo prisma migration check\`
  exits 1 when a migration's timestamp collides or sorts before the newest one
  on the base branch; recreate it with \`migration new\`. On Prisma 8,
  \`migration new\` also emits the contract: commit \`contract.json\`,
  \`contract.d.ts\` and the \`migrations\` folder with it. When Prisma asks what
  a change that loses data means, it exits 2 with the question: ask the user.
- \`bunx buncargo prisma --db=scratch_<name> <args>\` runs Prisma against a
  scratch database (create it with \`sql --create-scratch\`); destructive
  commands need no \`--yes\` there. On Prisma 8 add \`--no-advance-ref\` to \`db
  migrate\` and \`db update\` there: they record the database's state in
  \`refs/db.json\`, which is about the dev database.
- A "points at <host>, not this checkout's database" warning names an
  inherited variable Prisma may read instead: unset it before any write. With
  one set, destructive commands exit 1 even with \`--yes\`.
- A Prisma 8 start that fails with "changes no migration contains" needs
  \`migration new\`. One that names \`prisma db sign\` met a database Prisma 7
  made: run that once, it changes no table.
- Exit 4 from \`buncargo prisma\` on Prisma 7: the database applied migrations this
  checkout no longer has (a squashed chain). Only \`bunx buncargo dev --reset
  --yes\` fixes it, and it drops the data: stop and ask the user.
- Do not \`docker exec\` into a database by name or read credentials from the
  generated compose file: other worktrees run databases of their own.`,
	},
	{
		name: "ports",
		body: `## Ports

- Each checkout keeps its port block (\`bunx buncargo ports\` shows its offset
  and every claim on the machine). \`ci\` and E2E stacks, and every environment
  in CI, give theirs back when torn down. The claim in
  \`~/.buncargo/offsets.json\` is the only record. Do not set
  \`BUNCARGO_PORT_OFFSET\` or edit that file; to move a checkout,
  \`bunx buncargo ports pin <offset>\`.
- A checkout with no block of its own while every block is claimed reads as
  \`portOffsetProvenance: "unallocated"\` (\`status --json\`, \`env\`,
  \`ports\`): the ports shown belong to another checkout. Do not test against
  them, start a database of your own or edit \`offsets.json\`. Run
  \`bunx buncargo dev --detach\`: when the range is full it takes back the
  block of the checkout used least recently that has no run and no
  containers, and says whose. That checkout keeps its containers, volumes and
  project name and gets new ports on its next start.
- If \`dev\` still fails with "Could not allocate a free port block", the
  error lists every holder with its state and age and the offset to pin. Only
  when the user asks, free blocks with
  \`bunx buncargo ports release --idle=7d --yes\` (checkouts unused for a
  week, with no run and no containers) or \`bunx buncargo ports pin <offset>\`.
- A port held by "a stale stack of this checkout" is this checkout's stack from
  before its \`projectPrefix\` changed, still up under the old name. Run
  \`bunx buncargo dev --detach --replace-stale\`; it needs no asking. It removes
  only this checkout's stale stacks that hold the run's ports, keeps their
  volumes, and leaves any stack another checkout or a live run uses.
- A port "held by an unidentified process" is usually a system service (it is
  checked again just before it is reported). Run \`dev\` again: buncargo moves
  the checkout to a free port block. \`stop\` and \`restart\` wait (up to 2 s)
  for the app's ports to be free, so \`dev\` straight after \`stop\` needs no
  sleep.
- \`dev\` refusing because another checkout "already uses" its Compose project:
  the two would share one database. Do not work around it; tell the user, who
  gives one of them its own \`projectPrefix\`, or, when the other checkout's
  claim is from a config it no longer runs, releases it with the
  \`bunx buncargo ports release --root <path>\` the error names. Run that only
  when the user asks: whoever runs under the name next gets its volumes. It
  exits 3 when a run started there meanwhile kept a claim; tell the user.`,
	},
	{
		name: "logs",
		body: `## Logs

- \`bunx buncargo logs <app> --errors\`, \`--since=5m\`, \`--tail=50\` (\`-n 50\`),
  \`--json\`, \`-f\`. App output is kept
  per run, so it is there after the terminal scrolled or the run ended. It
  reads the live run that runs <app>; \`--run=<sessionId>\` picks another
  (\`bunx buncargo runs --json\` lists them). \`-f\` exits 0 when the run ends.
- \`--errors\` keeps the lines that read as errors (a logger's own INFO or WARN
  level wins over a word like "failed"), with the \`{ … }\` block that follows
  one. It can hide a line such as \`MISSING_SECRETS: X\`: when an app will not
  start, read \`bunx buncargo logs <app>\` whole.`,
	},
	{
		name: "check",
		body: `## Checks

- \`bunx buncargo check\` is the read-only check for your change: \`bun fmt --check\`
  (when the config sets \`check.format\`) and Biome on the changed files,
  \`typecheck --changed\`, the project's gates and the tests next to the changed
  files. Pass \`--fix\` (or \`--write\`) to apply formatter, Biome and gate fixes
  in place. \`--staged\` is the pre-commit hook and writes nothing; \`--all\`
  checks everything.
- The last line of its output is the verdict, exactly \`PASS\` or
  \`FAIL: <step names>\`, and the exit code is 0 or 1 to match: read
  \`bunx buncargo check | tail -1\`, never grep for other words. The lines
  above it name each failed step with its exit code and the command that
  reruns it. Any other last line means it never ran (bad arguments, a config
  that does not load).
- It stops at the first step that fails, and the typecheck at the first
  workspace, so a failure is printed when it is known. \`--keep-going\` runs
  every step for the full report.
- A step that passed on this exact working tree in the last 30 minutes is not
  run again: \`✓ <step> reused (passed 14s ago in \`buncargo check\`)\`. So
  a \`check\` after a \`typecheck\`, and the hook's \`check --staged\` after a
  green \`check\`, take about a second; do not skip the hook to save time.
  Any edit, staged or not, runs the step again; \`--no-reuse\` forces it
  (after changing a file git ignores, such as a generated client), and a
  gate with \`reuse: false\` in the config always runs.
- \`bunx buncargo typecheck --changed\` checks the workspaces this branch
  touched and the ones depending on them.
- Typechecks share a few slots across every checkout of this user on the
  machine. One that says it is waiting for a slot is not stuck; let it wait.
  \`status --json\` (\`checkSlots\`) shows who holds them.
- Run test suites as \`bunx buncargo slot -- <command>\` so they take a slot
  too. \`slot\` leaves the environment alone; \`exec --slot\` adds the
  checkout's URLs and secrets; \`ci --slot -- <command>\` runs it against a
  throwaway stack of its own.
- \`bunx buncargo ci --apps=<names> --build -- <command>\` also builds and
  starts those apps and waits until they are healthy before the command (an
  E2E run); exit 1 means a build, a start or a health check failed. A failed
  \`ci --seed\` exits with the seed's code, without running the command. \`ci
  --migrate-check\` exits 2 when the Prisma schema has changes no migration
  contains: create one with \`prisma migration new <name>\`.`,
	},
	{
		name: "files",
		body: `## Gitignored files (.env.local)

- When the config lists \`checkoutFiles\`, buncargo copies those files into this
  checkout from the machine's file store before any command reads them. Do not
  copy them from another worktree by hand.
- \`bunx buncargo files status\` shows each one's state. A file with local
  edits is never overwritten: \`bunx buncargo files save <path>\` shares the
  edit with every checkout, and \`bunx buncargo files pull --force <path>\` takes
  the store's copy. For a \`conflict\` (both changed), run
  \`bunx buncargo files merge <path>\` first when the hint offers it (dotenv
  files): it keeps both sides' changes key by key. Merge exits 1 naming keys
  changed on both sides; rerun it with \`--checkout=KEY,...\` or
  \`--store=KEY,...\`. None of them prints values; \`files diff\` lists
  differing keys.
  Ask the user before saving or forcing a file you did not change on purpose.`,
	},
	{
		name: "share",
		body: `## Sharing beyond this machine

- \`bunx buncargo dev --detach --expose\` (or \`--expose=api\`) also opens a
  public Cloudflare quick tunnel to each \`expose: true\` app or service, for a
  webhook or a phone on another network. Anyone with the URL reaches the app:
  only expose when the user asked. To reach an app yourself, use
  \`bunx buncargo url <app>\`. The public URLs are in
  \`bunx buncargo status --json\` (\`tunnels\`); the tunnels close when the run
  stops. A target without \`expose: true\` makes \`dev\` exit 1 before starting.
- When \`BUNCARGO_CONNECT_TOKENS\` is set (a cloud sandbox), \`dev\` shares
  every selected app and service with the token holders on its own; there is no
  flag, and sharing ends with the run. A sharing failure never stops the run:
  \`bunx buncargo connect status --json\` shows it.
- \`bunx buncargo connect tcp <target-id>\` opens a private local port to a
  shared database another machine runs and prints it as JSON (exit 1 when it
  cannot); \`bunx buncargo connect disconnect <target-id>\` closes it when you
  are done. Target ids come from \`connect status --json\`. \`connect token\`
  prints this machine's recipient token, a secret: never write it into a file.
  \`connect token --rotate\` and \`connect revoke\` cut recipients off; run them
  only when asked.`,
	},
	{
		name: "fail",
		body: `## When something fails

- \`bunx buncargo doctor\` checks Docker (only with services), ports, named
  hosts, leftovers and \`watch.paths\` that name nothing (each relative to
  its owner's \`cwd\`); \`doctor --profile=<name>\` checks that profile's apps,
  integrations and secrets. \`doctor --fix\` starts Docker, force-restarts a Docker Desktop that has run
  for minutes without answering (it stops every checkout's containers; say so
  to the user first), and stops a process of a deleted checkout holding a port.
- A run line "postgres stopped (exit 0)" means a service container went down
  under the run ("keeps restarting" and "is paused" likewise); buncargo does
  not restart it. The line says which buncargo command stopped it, or that
  none did. Restart the run
  (\`bunx buncargo stop\`, then \`bunx buncargo dev --detach\`) and
  tell the user what stopped it.
- No manual install first: in a fresh worktree, or after the lockfile
  (\`bun.lock\`, \`pnpm-lock.yaml\`, \`yarn.lock\`, \`package-lock.json\`) changed,
  buncargo runs the repo's own package manager frozen-lockfile install itself
  (postinstall scripts included) and then your command, with the install's
  output on stderr so \`--json\` stays clean. The same happens before
  \`dev\`, \`run\`, \`exec\` and the other project commands when
  \`node_modules\` lacks the project's buncargo, and an older \`bunx buncargo\`
  then hands over to the version the lockfile pins. If that install fails,
  \`node_modules\` may be partly unlinked: fix what it printed and run the
  install command until it succeeds. When the repo's \`.npmrc\` needs a
  variable that is not set (a registry token), buncargo does not install and
  names it: ask the user to export it, or prefix the command with
  \`BUNCARGO_SKIP_INSTALL=1\` to start on the current, possibly stale,
  \`node_modules\`.
- \`bunx buncargo secrets check --json\` before tests or a run that needs
  secrets: exit 0 when every Infisical scope is readable, 2 when the session is
  missing or expired (the user runs the \`infisical login --domain=…\` it
  prints, or configures a Machine Identity), 3 when a scope cannot be read:
  Infisical unreachable, or a 403 (set \`secrets.organizationId\`); \`error\` says
  which. \`dev\`, \`run\` and \`exec\` fail fast with \`INFISICAL_AUTH_EXPIRED\`
  (including in headless/CI shells) instead of hanging, and only warn when
  Infisical is unreachable.
- A browser page of another checkout failing with \`ERR_NETWORK_CHANGED\`
  while a run starts or stops: Docker creating or removing a stack's network
  makes Chrome drop its requests. It is a known buncargo issue, not the app;
  reload the page, and do not share one network between projects to avoid it.
- Outbound HTTP/HTTPS failing with \`403 Blocked by buncargo egressGuard\`:
  the checkout's local egress proxy blocked an unallowlisted external host.
  Check \`bunx buncargo logs egress\` for the blocked host and add it to
  \`egressGuard.allow\` in \`dev.config.ts\` (or ask the user before widening it).
  A line saying "harmless" needs nothing. The guard works through proxy
  variables only: a client that opens its own connections (its own undici
  \`Pool\`, as \`@elastic/transport\` does) goes around it, so keep such
  credentials out of guarded runs (an Infisical scope's \`exclude\`).
- \`bunx buncargo setup --yes\` runs the fix of every failing check (missing
  dependencies, generated files).
- After upgrading buncargo, \`node_modules/buncargo/CHANGELOG.md\` lists what
  changed in each version and \`node_modules/buncargo/docs/migration.md\` what
  a project has to change for a major one.
- Docker out of disk, or hanging: \`bunx buncargo gc --dry-run\` previews
  orphaned stacks, deleted checkouts' volumes and temp folders and stale port claims
  (\`buncargo gc --yes\` cleans them in scripts/cron); \`bunx buncargo prune --dry-run\`
  lists the volumes of deleted checkouts on the machine (\`--older-than=7d\` for
  those deleted a week ago or longer), and \`bunx buncargo prune --project --dry-run\`
  this project's leftover \`ci\` stacks and deleted worktrees' stacks.
  Removing volumes deletes their data: ask the user first before running
  without \`--dry-run\`. Neither touches an existing checkout's dev database.
  \`doctor\` says how many such volumes there are.`,
	},
	{
		name: "config",
		body: `## Changing dev.config.ts

- Housekeeping that needs the database before any app starts (unlocking stale
  jobs, resetting a queue) goes in \`hooks.afterContainersReady\`: it runs on
  every start, after migrations and before the apps. \`preflight\` runs before
  the containers start, so the database is not up yet there.
- Tools that change behaviour in an agent's shell can be kept from seeing it with
  \`unsetEnv: ["VAR", …]\`, which removes those variables from every process
  buncargo starts, except the Prisma CLI: Prisma reads them to guard its
  destructive actions.
- Processes running on the wrong Node (\`doctor\` warns against \`.nvmrc\`, or the
  Functions emulator's "requested node version" warning): \`node: "project"\`
  runs the apps, tasks, \`exec\` and the seed on a matching install from nvm, fnm,
  Volta, mise or asdf; ask the user before adding it. \`doctor\` names the Node
  it chose, or the install command when none matches.
- Running in a repo without a committed \`dev.config.ts\`: pass \`--config <path>\`
  or set \`BUNCARGO_CONFIG=<path>\`, or place a repo-matched config under
  \`~/.buncargo/configs/github.com/<owner>/<repo>/dev.config.ts\` (an in-repo
  \`dev.config.ts\` always wins over \`~/.buncargo/configs/\`). External configs
  store per-checkout state under \`~/.buncargo/external/<hash>/\` so the target
  checkout stays completely clean, support \`defineDevConfig((ctx) => ({ ... }))\`
  with \`{ root, configDir }\`, and can set \`seed.cwd\` and \`app.overlay\` for
  external seeders and dev-only HTML route scripts.`,
	},
];

/**
 * The topic built from the command specs (`formatExitCodeTable`), which the
 * caller passes in: this module loads no command.
 */
const EXITS_TOPIC = "exits";

/** The core, naming its topics. */
const AGENTS_GUIDE = CORE.replace(
	"TOPICS",
	[...TOPICS.map((topic) => topic.name), EXITS_TOPIC].join(", "),
);

export const AGENTS_GUIDE_TOPICS: readonly string[] = TOPICS.map(
	(topic) => topic.name,
);

/**
 * `help agents [topic]`: the core, one topic, or `all` of it. `exitCodes` is
 * the `exits` topic, needed for it and for `all`.
 */
export function agentsGuide(topic?: string, exitCodes?: string): string {
	if (topic === undefined) return interpolateCliName(AGENTS_GUIDE);

	if (topic === "all") {
		return interpolateCliName(
			[
				AGENTS_GUIDE,
				...TOPICS.map((entry) => entry.body),
				...(exitCodes ? [exitCodes] : []),
			].join("\n\n"),
		);
	}

	if (topic === EXITS_TOPIC && exitCodes) return interpolateCliName(exitCodes);

	const found = TOPICS.find(
		(entry) => entry.name === topic || entry.aliases?.includes(topic),
	);
	if (!found) {
		throw new CliError(`No agents guide topic named "${topic}".`, [
			`Topics: ${[...AGENTS_GUIDE_TOPICS, EXITS_TOPIC, "all"].join(", ")}.`,
		]);
	}

	return interpolateCliName(found.body);
}

const BLOCK_START = "<!-- buncargo:start -->";
const BLOCK_END = "<!-- buncargo:end -->";

/** The block `setup --agents` keeps in AGENTS.md: the rules agents missed, and the guide. */
export const AGENTS_BLOCK = `${BLOCK_START}
## Dev environment (buncargo)

Services and dev servers run through buncargo, with ports, containers, URLs
and a database of their own per worktree. \`bunx buncargo help agents\` is the
guide (40 lines; \`help agents <topic>\` for more). The rules:

- Never \`docker run\` a database of your own: use \`bunx buncargo sql\`, and for a
  throwaway one \`bunx buncargo sql --create-scratch=<name>\`.
- Start: \`bunx buncargo dev --detach\`. Stop: \`bunx buncargo stop\`, before
  you finish a task too, unless the person is still using the app.
- "Could not allocate a free port block": \`dev\` takes back an idle block on
  its own, so the holders the error lists are in use. Tell the user; do not
  work around it.
- Values: \`bunx buncargo env --get DATABASE_URL\`, \`bunx buncargo url <app>\`,
  \`bunx buncargo status --json\`. Wait: \`bunx buncargo wait --app=<app>\`.
- Never \`dev --reset\` or \`dev --down --all\` unless asked.
${BLOCK_END}`;

/** `content` with the buncargo block replaced, or appended when it has none. */
export function upsertAgentsBlock(content: string): string {
	const start = content.indexOf(BLOCK_START);
	const end = content.indexOf(BLOCK_END);

	if (start !== -1 && end > start) {
		const before = content.slice(0, start);
		const after = content.slice(end + BLOCK_END.length);
		return `${before}${AGENTS_BLOCK}${after}`;
	}

	if (!content.trim()) return `${AGENTS_BLOCK}\n`;

	return `${content.trimEnd()}\n\n${AGENTS_BLOCK}\n`;
}

/** Write the block into `<root>/AGENTS.md`. Returns whether the file changed. */
export function writeAgentsBlock(root: string): {
	path: string;
	changed: boolean;
} {
	const path = join(root, "AGENTS.md");
	const current = existsSync(path) ? readFileSync(path, "utf8") : "";
	const next = upsertAgentsBlock(current);
	if (next !== current) writeFileSync(path, next);
	return { path, changed: next !== current };
}
