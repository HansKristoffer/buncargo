# BuncargoBar

A macOS menu bar app that lists the `buncargo dev` runs active on this machine:
every project, every worktree, every app and service, with one click to open the
main app, copy a connection string, open a database in TablePlus, open an Expo
app in that checkout's own iOS simulator, or stop something.

![BuncargoBar showing a running project, its apps and services](../buncargo-topbar.png)

When a run's main app comes up, the app posts a notification naming the project
and branch, with **Open** and **Copy URL** buttons for that app's URL. macOS
asks for notification permission the first time; runs already up when the app
launches stay quiet.

It reads `~/.buncargo/runs.json`, which `buncargo dev` writes and keeps current.
No Docker call, no config load, no git. The app only reads; every action that
changes something runs the CLI that started the run (`stop … --force`,
`expo sim`, `run <task>`), so a worktree on another buncargo version acts with
its own build. Remote sharing runs `connect … --json` through the locally
installed CLI that `bar install` recorded, never one remote metadata names. The exact contract is in
[`docs/internals/run-registry-and-sweep.md`](../docs/internals/run-registry-and-sweep.md).

## Install and update

```bash
bunx buncargo bar install
bunx buncargo bar update
```

`buncargo dev` also offers it once, the first time it runs on a Mac that does
not have it. Answering `n` there means it never asks again; `buncargo bar reset`
undoes that.

The CLI is the only updater. The app has no update checker of its own, so the
two can never race on the same bundle. After every `buncargo dev`, in the
background:

- **The app cannot read this CLI's `runs.json`** (its `BuncargoRegistryVersion`
  is behind) → updated automatically, because its menu is empty until it is.
- **A newer release exists** → one hint line, once per release.

Answers are cached in `~/.buncargo/bar-check.json` for 24 h, and an automatic
update that failed is not tried again for 1 h, so `dev` does not spend GitHub's
anonymous rate limit. `BUNCARGO_BAR=0`
and CI turn the whole thing off.

## Your other machines

When this Mac is on a Tailscale network, the menu also shows the runs on your other machines there, such as a server agents work on, under each machine's name. Nothing to set up: the bar asks every online peer from `tailscale status`, and buncargo on each machine answers on its Tailscale address while it has runs. Open and copy use the peer's Tailscale IP, or the app's own URL when that machine sets `BUNCARGO_URL_HOST`. Apps must listen on more than `127.0.0.1` to be reachable; the Vite plugin does on any machine on a tailnet. Stopping and tasks stay on the machine itself.

## Remote environments

Use the key menu to copy a connection token. Set `BUNCARGO_CONNECT_TOKENS` in the publishing environment, optionally set `BUNCARGO_CONNECT_NAME`, and run `buncargo dev`. See [remote services](../docs/reference.md#remote-services).

Discovery refreshes every 10 seconds and when the menu opens. It groups runs by connection name and project, keeps branches and worktrees apart, and reuses the local environment and service row components. Browser actions open public HTTPS links directly. TCP actions ask the CLI to create a private loopback visitor; PostgreSQL and ClickHouse offer TablePlus. Disconnect closes only the local visitor. Revoke removes this receiver's grant, with existing streams closing within 45 seconds.

The CLI and bar validate addresses independently. Remote metadata never selects an executable or supplies a local port to run a command against.

## Build from source

Needs the Xcode command line tools (Swift 6, macOS 14+).

```bash
bash menubar/scripts/install.sh     # build, install to /Applications, open
bash menubar/scripts/package.sh     # build the .app bundle only
swift test --package-path menubar   # remote store and shared directory contract tests (from repo root)
bash menubar/scripts/launch.sh      # open an installed copy
```

To install from a source checkout with remote discovery, run `bun run build`
followed by `bun src/cli/bin.ts bar install --source`. The CLI installs the app
and saves its standalone discovery command.

## Troubleshooting

```bash
/Applications/BuncargoBar.app/Contents/MacOS/BuncargoBar --status
```

Prints one line per run and exits. If this says `no active runs` while
`buncargo runs` shows some, the two are reading different registries. Check
`HOME`.

| Problem | Fix |
| --- | --- |
| Menu is empty | Run `buncargo runs`. If that is empty too, no run has published itself yet. |
| App will not open from Finder | `bash menubar/scripts/launch.sh` clears the quarantine flag. |
| No start notifications | System Settings → Notifications → BuncargoBar. Only the *first* run of a workspace notifies; restarting it notifies again. |
| No TablePlus button | Only shown when TablePlus is installed, and only for database services. |
| An app shows a named `https://` URL that 404s | The hosts daemon is not serving it; `buncargo hosts status`. |
| Menu says the app is too old | `buncargo bar update`. The registry schema moved past this build; `buncargo bar status` prints both versions. |

## Layout

```
Sources/BuncargoBar/
  App.swift          # MenuBarExtra scene, --status mode
  RunRegistry.swift  # runs.json v2 model, supported version, liveness, grouping
  RunStore.swift     # directory watch + 5s poll, published state
  Views.swift        # rows, hover detail panel, status dots
  TargetViews.swift  # the app and service rows local and remote runs share
  Actions.swift      # open/copy/TablePlus, and the `stop`, `expo sim` and `run` invocations
  StopCoordinator.swift # a running `buncargo stop`, owned by the app rather than a view
  Notifications.swift # "workspace started" notifications, Open/Copy actions
  ConnectionCommand.swift   # which local CLI `connect … --json` runs
  ConnectionDirectory.swift # the `connect status` document and TCP connections
  ConnectionStore.swift     # discovery refresh and connect actions
  RemoteViews.swift  # shared runs from other computers
  TailnetStore.swift # peers from `tailscale status` and the runs they answer with
  TailnetViews.swift # runs on other machines of the tailnet
fixtures/
  runs.v2.json       # schema contract, checked by Swift and TypeScript tests
  runs.v2.lossy.json # entries a reader drops one at a time
scripts/
  package.sh         # build + bundle (VERSION/BUILD_NUMBER from the env)
  install.sh         # package --install --open
  launch.sh          # open, clearing quarantine
  smoke-test.sh      # --status and --selftest against the fixture; runs in CI
```

## Releasing

**A CLI release that bumps `REGISTRY_VERSION` must be preceded by a `bar-v*`
release built from the same commit.** Otherwise every installed app is
unreadable until the app release lands. The CLI refuses to install a release
that still cannot decode its registry, so the failure is a clear message rather
than a broken install, but the menus stay empty in the meantime.

`package.sh` stamps the schema version into `Info.plist` from
`fixtures/runs.v2.json`. Bumping the schema changes `REGISTRY_VERSION` in
`src/core/run-registry-read.ts`, the fixture and `RunRegistry.supportedVersion`;
`src/core/run-registry.fixture-keys.test.ts` fails until the fixture's version
matches the CLI's and the fixture shows every field the CLI's guard accepts, and
the smoke test fails until the Swift decoder reads the fixture.

Releases happen by merging the Release Please PR (`docs/releasing.md`);
a squash-merged PR that touches `menubar/` proposes the next `bar-v<version>`,
bumping `version.txt` and `CHANGELOG.md` here. On merge, `release.yml` tags and
calls `.github/workflows/release-menubar.yml`, which builds a universal bundle,
smoke-tests it, and uploads `BuncargoBar-<version>.zip` plus a `.sha256` to the
release. A schema bump touches both `src/` and `menubar/`, so one release PR
ships both sides. `buncargo bar install` downloads exactly those assets. Signing and
notarization happen only when the Apple secrets are configured; without them the
ad-hoc signed bundle ships and the installer clears the quarantine attribute.
