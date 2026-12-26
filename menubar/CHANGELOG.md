# Changelog

## [15.6.2](https://github.com/HansKristoffer/buncargo/compare/bar-v15.6.1...bar-v15.6.2) (2026-12-26)


### Bug Fixes

* repair seven bugs and cut 14,000 lines of duplicate code and tests ([#237](https://github.com/HansKristoffer/buncargo/issues/237)) ([cf55c35](https://github.com/HansKristoffer/buncargo/commit/cf55c358677ed5759fa47be0e2c80ca206e191c7))

## [15.6.1](https://github.com/HansKristoffer/buncargo/compare/bar-v15.6.0...bar-v15.6.1) (2026-12-14)


### Performance Improvements

* **cli:** speed up dev boot, checks, cleanup and bar polling ([#216](https://github.com/HansKristoffer/buncargo/issues/216)) ([9bfdfd5](https://github.com/HansKristoffer/buncargo/commit/9bfdfd5e1790647484eacd6d4e65e3e6c01ffec8))

## [15.6.0](https://github.com/HansKristoffer/buncargo/compare/bar-v15.5.0...bar-v15.6.0) (2026-11-30)


### Features

* **cli:** dev --detach --wait-seed, wait --warmed, and quieter egress guard output ([#174](https://github.com/HansKristoffer/buncargo/issues/174)) ([a09d255](https://github.com/HansKristoffer/buncargo/commit/a09d255191310f0608264733288e2158ed58e9c0))

## [15.5.0](https://github.com/HansKristoffer/buncargo/compare/bar-v15.4.0...bar-v15.5.0) (2026-11-30)


### Features

* **next:** warm pages once ready, Next telemetry off, and wait --seed ([#173](https://github.com/HansKristoffer/buncargo/issues/173)) ([2b5d068](https://github.com/HansKristoffer/buncargo/commit/2b5d068a47456dae5f1a83cafb4aefc96cbc33b0))

## [15.4.0](https://github.com/HansKristoffer/buncargo/compare/bar-v15.3.0...bar-v15.4.0) (2026-11-30)


### Features

* **config:** add node project to run the checkout on the Node its nvmrc asks for ([57a35a0](https://github.com/HansKristoffer/buncargo/commit/57a35a033c6097b352edff3d089bcefafc2849d9))
* **firebase:** add inspectFunctions to run every function in one shared worker with a debugger port of the checkout's own ([57a35a0](https://github.com/HansKristoffer/buncargo/commit/57a35a033c6097b352edff3d089bcefafc2849d9))
* **firebase:** add reachable to open the emulators to other machines at BUNCARGO_URL_HOST ([57a35a0](https://github.com/HansKristoffer/buncargo/commit/57a35a033c6097b352edff3d089bcefafc2849d9))
* **firebase:** reload rebuilt functions in checkouts under hidden folders and record each rebuild as a step buncargo wait can wait for ([57a35a0](https://github.com/HansKristoffer/buncargo/commit/57a35a033c6097b352edff3d089bcefafc2849d9))
* **firebase:** stop the emulators in seconds by sending SIGTERM again once they start shutting down, after any export ([57a35a0](https://github.com/HansKristoffer/buncargo/commit/57a35a033c6097b352edff3d089bcefafc2849d9))


### Bug Fixes

* **cli:** keep apps bound to loopback on loopback URLs whatever BUNCARGO_URL_HOST says, so set host 0.0.0.0 on an app you open from another machine ([57a35a0](https://github.com/HansKristoffer/buncargo/commit/57a35a033c6097b352edff3d089bcefafc2849d9))
* **cli:** print the startup breakdown from dev --detach --timing and sum repeated egress blocks into one line ([57a35a0](https://github.com/HansKristoffer/buncargo/commit/57a35a033c6097b352edff3d089bcefafc2849d9))
* **doctor:** leave Docker out of doctor, setup and the printed status when the config has no services, and add doctor --profile ([57a35a0](https://github.com/HansKristoffer/buncargo/commit/57a35a033c6097b352edff3d089bcefafc2849d9))

## [15.3.0](https://github.com/HansKristoffer/buncargo/compare/bar-v15.2.0...bar-v15.3.0) (2026-11-30)


### Features

* **cli:** guard installs, free ports on stop, report restart steps ([#163](https://github.com/HansKristoffer/buncargo/issues/163)) ([8409dd7](https://github.com/HansKristoffer/buncargo/commit/8409dd7366db63f81b889f4a178a37c5bbe646e8))

## [15.2.0](https://github.com/HansKristoffer/buncargo/compare/bar-v15.1.0...bar-v15.2.0) (2026-11-29)


### Features

* **cli:** guard function discovery, add profile tasks, restart --wait ([#161](https://github.com/HansKristoffer/buncargo/issues/161)) ([8b937c6](https://github.com/HansKristoffer/buncargo/commit/8b937c6276c886525b005b3ced300390032a1a99))

## [15.1.0](https://github.com/HansKristoffer/buncargo/compare/bar-v15.0.0...bar-v15.1.0) (2026-11-26)


### Features

* **cli:** add cross-repo links, reactive tasks and profile overrides ([#152](https://github.com/HansKristoffer/buncargo/issues/152)) ([4ac8351](https://github.com/HansKristoffer/buncargo/commit/4ac835163b38e71a4439bc56bbdc424561583689))

## [15.0.0](https://github.com/HansKristoffer/buncargo/compare/bar-v14.3.0...bar-v15.0.0) (2026-11-14)


### ⚠ BREAKING CHANGES

* **cli:** Update projects to import runtime APIs from `buncargo/api`, bind services to `127.0.0.1` by default, and adopt the new config, integration, run registry and named-host contracts. Stop existing runs before upgrading; follow the migration guide.
* **cli:** DockerUnavailableError now extends ContainerRuntimeUnavailableError, its runtime is "docker" and the Docker flavour moved to dockerRuntime. Custom ContainerRuntimeAdapter implementations must add availability(), and projectServiceStates and dockerProjectServiceStates throw when the runtime cannot answer instead of returning an empty list. ServiceRuntimeState requires state. isContainerUp counts paused, restarting, stopping and unknown containers as up. getEnvVar, env, status and url return localhost unless a run of the checkout serves the named URLs. docs/migration.md lists each change and what to do.

### Features

* **cli:** unify run, config and command contracts ([#145](https://github.com/HansKristoffer/buncargo/issues/145)) ([425b23d](https://github.com/HansKristoffer/buncargo/commit/425b23d31fa24c35a5e3b2a052e7082009adb312))


### Bug Fixes

* **cli:** fix bugs in buncargo's implicit state machines ([#144](https://github.com/HansKristoffer/buncargo/issues/144)) ([3fbff7d](https://github.com/HansKristoffer/buncargo/commit/3fbff7d659b62078e8bcff2459c22be9fe341c93))

## [14.3.0](https://github.com/HansKristoffer/buncargo/compare/bar-v14.2.1...bar-v14.3.0) (2026-11-03)


### Features

* **cli:** recover from a full port range and other agent dead ends ([#140](https://github.com/HansKristoffer/buncargo/issues/140)) ([68e0a31](https://github.com/HansKristoffer/buncargo/commit/68e0a31d40141b169f7e8103972c4fc841ac143e))

## [14.2.1](https://github.com/HansKristoffer/buncargo/compare/bar-v6.1.0...bar-v14.2.1) (2026-10-21)


### Miscellaneous Chores

* release 14.2.1 ([#122](https://github.com/HansKristoffer/buncargo/issues/122)) ([b72338d](https://github.com/HansKristoffer/buncargo/commit/b72338d04ec4554aa40de0a064c9b500cd478b07))

## [6.1.0](https://github.com/HansKristoffer/buncargo/compare/bar-v6.0.0...bar-v6.1.0) (2026-10-20)


### Features

* **cli:** add buncargo/firebase, buncargo/next and per-app stopGraceMs ([#115](https://github.com/HansKristoffer/buncargo/issues/115)) ([398486d](https://github.com/HansKristoffer/buncargo/commit/398486d40c6c888683d2ff7e97e4e4df45a7d0cd))
* **cli:** watch a run's service containers, and trace who stopped them ([#117](https://github.com/HansKristoffer/buncargo/issues/117)) ([75e35ab](https://github.com/HansKristoffer/buncargo/commit/75e35abb25e573b4b21de00aa4759247579678e3))

## [6.0.0](https://github.com/HansKristoffer/buncargo/compare/bar-v5.1.0...bar-v6.0.0) (2026-10-17)


### ⚠ BREAKING CHANGES

* **cli:** the sweep removes only stacks your own ~/.buncargo names, stop with removeVolumes throws when it keeps the volumes, a library start() takes exclusive leases and is listed in runs.json, buncargo send has new exit codes, buncargo sim and several exports are removed, a run refuses a Compose project name another checkout uses, and a pre-12 hosts daemon is no longer used. See docs/migration.md for what to change.

### Features

* **cli:** make the sweep safe and library start() a full run ([#109](https://github.com/HansKristoffer/buncargo/issues/109)) ([f5c3794](https://github.com/HansKristoffer/buncargo/commit/f5c37947b1e2163be9572005918b4c2f02f4b435))

## [5.1.0](https://github.com/HansKristoffer/buncargo/compare/bar-v5.0.0...bar-v5.1.0) (2026-10-15)


### Features

* **cli:** show runs from your other tailnet machines in BuncargoBar ([#101](https://github.com/HansKristoffer/buncargo/issues/101)) ([32d1171](https://github.com/HansKristoffer/buncargo/commit/32d1171f7eb11eb24cd02e242588ea00df8ecdb6))

## [5.0.0](https://github.com/HansKristoffer/buncargo/compare/bar-v4.0.1...bar-v5.0.0) (2026-10-03)


### ⚠ BREAKING CHANGES

* **cli:** add a terminal UI and optional app supervision ([#70](https://github.com/HansKristoffer/buncargo/issues/70))

### Features

* **cli:** add a terminal UI and optional app supervision ([#70](https://github.com/HansKristoffer/buncargo/issues/70)) ([2c9996d](https://github.com/HansKristoffer/buncargo/commit/2c9996d5c69f959f7f5c3bf1fa7f90811b5e058c))

## [4.0.1](https://github.com/HansKristoffer/buncargo/compare/bar-v4.0.0...bar-v4.0.1) (2026-10-01)


### Bug Fixes

* **release:** finish relay TLS checks and validate release PRs ([#65](https://github.com/HansKristoffer/buncargo/issues/65)) ([1639270](https://github.com/HansKristoffer/buncargo/commit/16392703bf9bc827b3c676880b3893e5539bc8ed))

## [4.0.0](https://github.com/HansKristoffer/buncargo/compare/bar-v3.0.0...bar-v4.0.0) (2026-09-28)


### ⚠ BREAKING CHANGES

* **integrations:** Infisical defaults to the EU cloud (set secrets.siteUrl for the US cloud) and needs a CLI with "infisical user get token". A config-level secrets scope now also applies to migrations, the seed, exec and prisma; opt out per call with secrets false. See docs/migration.md.
* **docker:** harden container cleanup and run ownership ([#55](https://github.com/HansKristoffer/buncargo/issues/55))
* **container-runtime:** sweep unowned containers from one run registry ([#54](https://github.com/HansKristoffer/buncargo/issues/54))

### Features

* **bar:** stop services without a confirmation dialog ([#51](https://github.com/HansKristoffer/buncargo/issues/51)) ([ae461be](https://github.com/HansKristoffer/buncargo/commit/ae461be467548d26c3ad65b3e8fc2f9b10ecf707))
* **container-runtime:** sweep unowned containers from one run registry ([#54](https://github.com/HansKristoffer/buncargo/issues/54)) ([e2356c2](https://github.com/HansKristoffer/buncargo/commit/e2356c2e69a146ed4300f770521f52dcc00045f5))
* **docker:** harden container cleanup and run ownership ([#55](https://github.com/HansKristoffer/buncargo/issues/55)) ([6c8ec8e](https://github.com/HansKristoffer/buncargo/commit/6c8ec8e5416b36b783ed39f9bd05ef8a313f1432))
* **integrations:** add buncargo/shopify and the integration API ([#56](https://github.com/HansKristoffer/buncargo/issues/56)) ([a9134b9](https://github.com/HansKristoffer/buncargo/commit/a9134b9b74ec23e5837d9dc593371f3371271b5d))

## [3.0.0](https://github.com/HansKristoffer/buncargo/compare/bar-v2.2.0...bar-v3.0.0) (2026-09-10)


### ⚠ BREAKING CHANGES

* remove `buncargo tailnet` and TS_AUTHKEY-based remote discovery. Remote sharing now uses recipient tokens and frp. Release-please owns the CLI and bar version bumps.

### Features

* replace remote sharing with frp ([#40](https://github.com/HansKristoffer/buncargo/issues/40)) ([bd1fcb9](https://github.com/HansKristoffer/buncargo/commit/bd1fcb92c83ec8c9bc50d89128b6ae92b26aca42))

## [2.2.0](https://github.com/HansKristoffer/buncargo/compare/bar-v2.1.1...bar-v2.2.0) (2026-09-09)


### Features

* replace cloud connect with Tailscale sharing ([6a83fe7](https://github.com/HansKristoffer/buncargo/commit/6a83fe7fcb6eeeac714b54c2b051c74cf9a69ffb))

## [2.1.1](https://github.com/HansKristoffer/buncargo/compare/bar-v2.1.0...bar-v2.1.1) (2026-09-08)


### Bug Fixes

* use the Buncargo relay and unify remote service rows ([#25](https://github.com/HansKristoffer/buncargo/issues/25)) ([6e55792](https://github.com/HansKristoffer/buncargo/commit/6e557926ded6c702dc4c2beb50afa9dbc6544f4f))

## [2.1.0](https://github.com/HansKristoffer/buncargo/compare/bar-v2.0.0...bar-v2.1.0) (2026-09-08)


### Features

* share remote worktree services with Tailcat ([#24](https://github.com/HansKristoffer/buncargo/issues/24)) ([aff9bae](https://github.com/HansKristoffer/buncargo/commit/aff9baeb79d61045cc57a9dcd6b1c73534f414d4))


### Bug Fixes

* **bar:** shrink the menu window when its content shrinks ([#22](https://github.com/HansKristoffer/buncargo/issues/22)) ([d4f5ea0](https://github.com/HansKristoffer/buncargo/commit/d4f5ea038695b70601b9f7b60f1564bae649e677))

## [2.0.0](https://github.com/HansKristoffer/buncargo/compare/bar-v1.1.0...bar-v2.0.0) (2026-09-08)


### ⚠ BREAKING CHANGES

* removes the unused Tailscale CLI, configuration and exported integration. Private sharing now uses `BUNCARGO_CONNECT_TOKENS` and `expose: true`.

### Features

* replace Tailscale with token-based remote connections ([#19](https://github.com/HansKristoffer/buncargo/issues/19)) ([cf29f05](https://github.com/HansKristoffer/buncargo/commit/cf29f05300557246be1e877ae32892be1a4404e2))

## [1.1.0](https://github.com/HansKristoffer/buncargo/compare/bar-v1.0.6...bar-v1.1.0) (2026-09-08)


### Features

* release on merge ([2b891ee](https://github.com/HansKristoffer/buncargo/commit/2b891ee1c064540b71dc52c48e4cc914cc05a9c9))
