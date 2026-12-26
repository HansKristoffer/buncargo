# Changelog

## [17.17.1](https://github.com/HansKristoffer/buncargo/compare/v17.17.0...v17.17.1) (2026-12-26)


### Bug Fixes

* repair seven bugs and cut 14,000 lines of duplicate code and tests ([#237](https://github.com/HansKristoffer/buncargo/issues/237)) ([cf55c35](https://github.com/HansKristoffer/buncargo/commit/cf55c358677ed5759fa47be0e2c80ca206e191c7))


### Performance Improvements

* **docker:** slow preset healthchecks down once a container is up ([#233](https://github.com/HansKristoffer/buncargo/issues/233)) ([b010236](https://github.com/HansKristoffer/buncargo/commit/b0102362e175243bc8b561eab6a365ae603a26bd))

## [17.17.0](https://github.com/HansKristoffer/buncargo/compare/v17.16.2...v17.17.0) (2026-12-23)


### Features

* **prisma:** support Prisma 8 beside Prisma 7 ([#225](https://github.com/HansKristoffer/buncargo/issues/225)) ([f9431fa](https://github.com/HansKristoffer/buncargo/commit/f9431fa585c53e3152dca88aa70d9a5707426a62))

## [17.16.2](https://github.com/HansKristoffer/buncargo/compare/v17.16.1...v17.16.2) (2026-12-23)


### Bug Fixes

* **tui:** copy text by dragging in every app pane ([#223](https://github.com/HansKristoffer/buncargo/issues/223)) ([383c51f](https://github.com/HansKristoffer/buncargo/commit/383c51f49a31e8c606c6c6803ba581ff07d2cd69))

## [17.16.1](https://github.com/HansKristoffer/buncargo/compare/v17.16.0...v17.16.1) (2026-12-22)


### Performance Improvements

* **cli:** start dev faster and simplify the codebase ([#221](https://github.com/HansKristoffer/buncargo/issues/221)) ([387f04c](https://github.com/HansKristoffer/buncargo/commit/387f04cf22ea3f0ff7f552562d8d328578c20bd6))

## [17.16.0](https://github.com/HansKristoffer/buncargo/compare/v17.15.0...v17.16.0) (2026-12-21)


### Features

* **hosts:** let profiles require local HTTPS ([#219](https://github.com/HansKristoffer/buncargo/issues/219)) ([aeb59a4](https://github.com/HansKristoffer/buncargo/commit/aeb59a4854088a572dc88c2bd7bfdc46b0e6c2a4))

## [17.15.0](https://github.com/HansKristoffer/buncargo/compare/v17.14.1...v17.15.0) (2026-12-14)


### Features

* **next:** add Next dev caches, adapter, MCP hints, and overlap migrations ([#215](https://github.com/HansKristoffer/buncargo/issues/215)) ([5504de1](https://github.com/HansKristoffer/buncargo/commit/5504de18f1553f4e5ed31e5175f9bc6f120dd64e))


### Bug Fixes

* **process:** deduplicate unchanged file events in app watcher ([#217](https://github.com/HansKristoffer/buncargo/issues/217)) ([0e9926f](https://github.com/HansKristoffer/buncargo/commit/0e9926f1f3245a0ac27fd4d87fb3a2fa9292323d))


### Performance Improvements

* **cli:** speed up checks, startup and log handling ([#213](https://github.com/HansKristoffer/buncargo/issues/213)) ([b519bf4](https://github.com/HansKristoffer/buncargo/commit/b519bf49787178f6b9506e6c48284932c83c84f5))
* **cli:** speed up dev boot, checks, cleanup and bar polling ([#216](https://github.com/HansKristoffer/buncargo/issues/216)) ([9bfdfd5](https://github.com/HansKristoffer/buncargo/commit/9bfdfd5e1790647484eacd6d4e65e3e6c01ffec8))

## [17.14.1](https://github.com/HansKristoffer/buncargo/compare/v17.14.0...v17.14.1) (2026-12-13)


### Bug Fixes

* **cli:** handle local URLs, stopped apps and parallel starts ([#211](https://github.com/HansKristoffer/buncargo/issues/211)) ([39f66fb](https://github.com/HansKristoffer/buncargo/commit/39f66fbd4f117381d79f02af5b895e6da91a7c68))

## [17.14.0](https://github.com/HansKristoffer/buncargo/compare/v17.13.1...v17.14.0) (2026-12-13)


### Features

* **firebase:** let external configs pin the emulator CLI ([#209](https://github.com/HansKristoffer/buncargo/issues/209)) ([484c8bc](https://github.com/HansKristoffer/buncargo/commit/484c8bcf1621b7f23d3d4714cc6d92162e15531b))

## [17.13.1](https://github.com/HansKristoffer/buncargo/compare/v17.13.0...v17.13.1) (2026-12-12)


### Bug Fixes

* **cli:** ignore the previous seed when waiting for a restart ([#208](https://github.com/HansKristoffer/buncargo/issues/208)) ([8ce8b41](https://github.com/HansKristoffer/buncargo/commit/8ce8b41dc5266b2bbe0efb5d6c50b28172bf4767))
* **cli:** wait for live apps and speed up concurrent starts ([#206](https://github.com/HansKristoffer/buncargo/issues/206)) ([d809966](https://github.com/HansKristoffer/buncargo/commit/d809966c1d708ae6601130cbedeb6b0ff39c0ed8))

## [17.13.0](https://github.com/HansKristoffer/buncargo/compare/v17.12.0...v17.13.0) (2026-12-11)


### Features

* **cli:** rule under the TUI header, copy URLs o cannot open ([#204](https://github.com/HansKristoffer/buncargo/issues/204)) ([087f84f](https://github.com/HansKristoffer/buncargo/commit/087f84f246cc6e371cb994b75aa45a3d1ade2d62))

## [17.12.0](https://github.com/HansKristoffer/buncargo/compare/v17.11.0...v17.12.0) (2026-12-11)


### Features

* **engine-checks:** add import-graph and AST engine check helpers ([#179](https://github.com/HansKristoffer/buncargo/issues/179)) ([9bfce0d](https://github.com/HansKristoffer/buncargo/commit/9bfce0d4b657f289167f7d5dc86de3b51198b243))


### Bug Fixes

* **cli:** connect dev TUI to a run that ran its after-apps seed ([#203](https://github.com/HansKristoffer/buncargo/issues/203)) ([b36fcb1](https://github.com/HansKristoffer/buncargo/commit/b36fcb10b2594fa98262dc9d95fff23bf92be9d7))
* **cli:** prune detached run logs on every dev start ([#200](https://github.com/HansKristoffer/buncargo/issues/200)) ([00d918e](https://github.com/HansKristoffer/buncargo/commit/00d918e1062a406671a87ae90789295ac10d3e67))
* **status:** report the container name Docker and Apple container use ([#202](https://github.com/HansKristoffer/buncargo/issues/202)) ([6160fcd](https://github.com/HansKristoffer/buncargo/commit/6160fcd851b6bebc78fa1a0ef5e33780726c4323))

## [17.11.0](https://github.com/HansKristoffer/buncargo/compare/v17.10.0...v17.11.0) (2026-12-11)


### Features

* **cli:** connect dev TUI to a running instance instead of prompting ([#198](https://github.com/HansKristoffer/buncargo/issues/198)) ([ce934f5](https://github.com/HansKristoffer/buncargo/commit/ce934f520b3fd6576dd6a6506003cc8ae591670d))


### Performance Improvements

* **cli:** start every command about 20 ms faster and drop picocolors ([#196](https://github.com/HansKristoffer/buncargo/issues/196)) ([6bd9867](https://github.com/HansKristoffer/buncargo/commit/6bd9867335643075c7c69caa8f652627a4bd18eb))

## [17.10.0](https://github.com/HansKristoffer/buncargo/compare/v17.9.0...v17.10.0) (2026-12-11)


### Features

* **cli:** live additive start, pure --json outputs, and --wait-warmed ([#193](https://github.com/HansKristoffer/buncargo/issues/193)) ([7146b89](https://github.com/HansKristoffer/buncargo/commit/7146b8925e17842bb090e010be98de999aa2663e))


### Bug Fixes

* **secrets:** preflight Infisical before Docker and deduplicate 401 retries ([#192](https://github.com/HansKristoffer/buncargo/issues/192)) ([8040bb2](https://github.com/HansKristoffer/buncargo/commit/8040bb2ee170a224188a10bf050548e9f7bfc3ef))


### Performance Improvements

* **firebase:** faster emulator boot, function load checks, and HookContext env ([#191](https://github.com/HansKristoffer/buncargo/issues/191)) ([395ce2e](https://github.com/HansKristoffer/buncargo/commit/395ce2e274e834b942f3f6fa6a13b820377b59fd))
* **process:** unblock Firebase container overlap and host-side DB probes ([#190](https://github.com/HansKristoffer/buncargo/issues/190)) ([eba084b](https://github.com/HansKristoffer/buncargo/commit/eba084bae354f0b1ea446de4ad4371045411d905))

## [17.9.0](https://github.com/HansKristoffer/buncargo/compare/v17.8.0...v17.9.0) (2026-12-11)


### Features

* **cli:** logs --tail, uniform --json, task secrets, and CLI hints ([#188](https://github.com/HansKristoffer/buncargo/issues/188)) ([a128943](https://github.com/HansKristoffer/buncargo/commit/a128943cff8136c08be081ece4b3362a26dc4e58))
* **cli:** print app URL on buncargo restart ([#183](https://github.com/HansKristoffer/buncargo/issues/183)) ([5def76b](https://github.com/HansKristoffer/buncargo/commit/5def76b771029e3f8111c1c61a3f7804d71b6477))
* **ports:** compact port slabs, prioritized reclaim, and hosts fixes ([#187](https://github.com/HansKristoffer/buncargo/issues/187)) ([18f5fee](https://github.com/HansKristoffer/buncargo/commit/18f5fee7f09ccbdebcc377d11bacb057e0de737b))


### Performance Improvements

* **firebase:** per-emulator JVM heap caps and fast-boot flags ([#186](https://github.com/HansKristoffer/buncargo/issues/186)) ([01b9bf4](https://github.com/HansKristoffer/buncargo/commit/01b9bf476ce5a90bfd291ddfd0c74966a4d52bd7))
* **process:** defer warm-up, DAG start ordering, and fast helpers ([#185](https://github.com/HansKristoffer/buncargo/issues/185)) ([36c3b65](https://github.com/HansKristoffer/buncargo/commit/36c3b653199324901a3d79152951a05db17dbf15))

## [17.8.0](https://github.com/HansKristoffer/buncargo/compare/v17.7.1...v17.8.0) (2026-12-10)


### Features

* **cli:** add external configs, seed.cwd, and hostsd route overlays ([#180](https://github.com/HansKristoffer/buncargo/issues/180)) ([f486c3d](https://github.com/HansKristoffer/buncargo/commit/f486c3d4a0431960ea7c201c49915ae81c2677bb))

## [17.7.1](https://github.com/HansKristoffer/buncargo/compare/v17.7.0...v17.7.1) (2026-12-06)


### Bug Fixes

* **cli:** simplify the codebase onto one owner per shared rule ([#177](https://github.com/HansKristoffer/buncargo/issues/177)) ([581af84](https://github.com/HansKristoffer/buncargo/commit/581af8406aeb1d01932252be35c0e48d38843c0f))

## [17.7.0](https://github.com/HansKristoffer/buncargo/compare/v17.6.0...v17.7.0) (2026-11-30)


### Features

* **cli:** dev --detach --wait-seed, wait --warmed, and quieter egress guard output ([#174](https://github.com/HansKristoffer/buncargo/issues/174)) ([a09d255](https://github.com/HansKristoffer/buncargo/commit/a09d255191310f0608264733288e2158ed58e9c0))

## [17.6.0](https://github.com/HansKristoffer/buncargo/compare/v17.5.1...v17.6.0) (2026-11-30)


### Features

* **next:** warm pages once ready, Next telemetry off, and wait --seed ([#173](https://github.com/HansKristoffer/buncargo/issues/173)) ([2b5d068](https://github.com/HansKristoffer/buncargo/commit/2b5d068a47456dae5f1a83cafb4aefc96cbc33b0))


### Bug Fixes

* **seed:** rerun a seed an app restart interrupts instead of ending the run ([#171](https://github.com/HansKristoffer/buncargo/issues/171)) ([25cc03d](https://github.com/HansKristoffer/buncargo/commit/25cc03db7cc4e1305140f59df88b3d393c10d17f))

## [17.5.1](https://github.com/HansKristoffer/buncargo/compare/v17.5.0...v17.5.1) (2026-11-30)


### Tests

* **doctor:** count doctor's docker calls in a home of its own ([#168](https://github.com/HansKristoffer/buncargo/issues/168)) ([7276735](https://github.com/HansKristoffer/buncargo/commit/727673541965192a770c2bcba0a4d8d1353e1003))

## [17.5.0](https://github.com/HansKristoffer/buncargo/compare/v17.4.0...v17.5.0) (2026-11-30)


### Features

* **config:** add node project to run the checkout on the Node its nvmrc asks for ([57a35a0](https://github.com/HansKristoffer/buncargo/commit/57a35a033c6097b352edff3d089bcefafc2849d9))
* **doctor:** warn when the Functions emulator piles up workers and point at inspectFunctions ([e7abf74](https://github.com/HansKristoffer/buncargo/commit/e7abf74c8035eccb7bdf2951764d05c169bbf788))
* **firebase:** add inspectFunctions to run every function in one shared worker with a debugger port of the checkout's own ([57a35a0](https://github.com/HansKristoffer/buncargo/commit/57a35a033c6097b352edff3d089bcefafc2849d9))
* **firebase:** add reachable to open the emulators to other machines at BUNCARGO_URL_HOST ([57a35a0](https://github.com/HansKristoffer/buncargo/commit/57a35a033c6097b352edff3d089bcefafc2849d9))
* **firebase:** reload rebuilt functions in checkouts under hidden folders and record each rebuild as a step buncargo wait can wait for ([57a35a0](https://github.com/HansKristoffer/buncargo/commit/57a35a033c6097b352edff3d089bcefafc2849d9))
* **firebase:** stop the emulators in seconds by sending SIGTERM again once they start shutting down, after any export ([57a35a0](https://github.com/HansKristoffer/buncargo/commit/57a35a033c6097b352edff3d089bcefafc2849d9))
* **gc:** remove the temp folders an integration kept for a deleted checkout, such as the Firebase emulator folder ([e7abf74](https://github.com/HansKristoffer/buncargo/commit/e7abf74c8035eccb7bdf2951764d05c169bbf788))


### Bug Fixes

* **cli:** keep apps bound to loopback on loopback URLs whatever BUNCARGO_URL_HOST says, so set host 0.0.0.0 on an app you open from another machine ([57a35a0](https://github.com/HansKristoffer/buncargo/commit/57a35a033c6097b352edff3d089bcefafc2849d9))
* **cli:** print the startup breakdown from dev --detach --timing and sum repeated egress blocks into one line ([57a35a0](https://github.com/HansKristoffer/buncargo/commit/57a35a033c6097b352edff3d089bcefafc2849d9))
* **doctor:** check lts pins in nvmrc and match runs to the checkout through symlinks ([e7abf74](https://github.com/HansKristoffer/buncargo/commit/e7abf74c8035eccb7bdf2951764d05c169bbf788))
* **doctor:** leave Docker out of doctor, setup and the printed status when the config has no services, and add doctor --profile ([57a35a0](https://github.com/HansKristoffer/buncargo/commit/57a35a033c6097b352edff3d089bcefafc2849d9))


### Performance Improvements

* **cli:** wake wait, restart --wait and dev --detach when runs.json changes instead of polling ([e7abf74](https://github.com/HansKristoffer/buncargo/commit/e7abf74c8035eccb7bdf2951764d05c169bbf788))
* **doctor:** list each container runtime once and read the run registry once per run ([e7abf74](https://github.com/HansKristoffer/buncargo/commit/e7abf74c8035eccb7bdf2951764d05c169bbf788))

## [17.4.0](https://github.com/HansKristoffer/buncargo/compare/v17.3.0...v17.4.0) (2026-11-30)


### Features

* **cli:** guard installs, free ports on stop, report restart steps ([#163](https://github.com/HansKristoffer/buncargo/issues/163)) ([8409dd7](https://github.com/HansKristoffer/buncargo/commit/8409dd7366db63f81b889f4a178a37c5bbe646e8))

## [17.3.0](https://github.com/HansKristoffer/buncargo/compare/v17.2.1...v17.3.0) (2026-11-29)


### Features

* **cli:** guard function discovery, add profile tasks, restart --wait ([#161](https://github.com/HansKristoffer/buncargo/issues/161)) ([8b937c6](https://github.com/HansKristoffer/buncargo/commit/8b937c6276c886525b005b3ced300390032a1a99))

## [17.2.1](https://github.com/HansKristoffer/buncargo/compare/v17.2.0...v17.2.1) (2026-11-29)


### Bug Fixes

* **deps:** depend on hanzio ^5.0.0 so projects share one copy ([#159](https://github.com/HansKristoffer/buncargo/issues/159)) ([c365873](https://github.com/HansKristoffer/buncargo/commit/c365873ca402cd6b2e38f75b35a359b986254887))

## [17.2.0](https://github.com/HansKristoffer/buncargo/compare/v17.1.0...v17.2.0) (2026-11-27)


### Features

* **cli:** start an app the run left out without restarting dev ([#156](https://github.com/HansKristoffer/buncargo/issues/156)) ([961cc07](https://github.com/HansKristoffer/buncargo/commit/961cc079d8667ac71accabe7f16eb30fe02cd56a))
* **cli:** upgrade interactive TUI, supervision, and startup speed ([#158](https://github.com/HansKristoffer/buncargo/issues/158)) ([a76b004](https://github.com/HansKristoffer/buncargo/commit/a76b0042830504fbcbfe71dde5449d80b2f1e1c7))

## [17.1.0](https://github.com/HansKristoffer/buncargo/compare/v17.0.0...v17.1.0) (2026-11-26)


### Features

* **cli:** remove the workarounds in Kanpla's buncargo setup ([#153](https://github.com/HansKristoffer/buncargo/issues/153)) ([941f2cc](https://github.com/HansKristoffer/buncargo/commit/941f2cc207cbc7619807380734b5621630fa8489))

## [17.0.0](https://github.com/HansKristoffer/buncargo/compare/v16.1.0...v17.0.0) (2026-11-26)


### ⚠ BREAKING CHANGES

* **cli:** `buncargo check` is now read-only by default; pass `--fix` or `--write` to auto-format or run gate fixers. Expired Infisical CLI sessions now fail fast with `INFISICAL_AUTH_EXPIRED` in CI and non-TTY environments instead of skipping or waiting on interactive login; authenticate with a Machine Identity or `INFISICAL_TOKEN` in CI.

### Features

* **cli:** add cross-repo links, reactive tasks and profile overrides ([#152](https://github.com/HansKristoffer/buncargo/issues/152)) ([4ac8351](https://github.com/HansKristoffer/buncargo/commit/4ac835163b38e71a4439bc56bbdc424561583689))
* **cli:** add gc, read-only check, headless Infisical fail-fast ([#150](https://github.com/HansKristoffer/buncargo/issues/150)) ([90fd86f](https://github.com/HansKristoffer/buncargo/commit/90fd86f1dc31e6ea1e08ce0b006fc3f99b29ae2f))

## [16.1.0](https://github.com/HansKristoffer/buncargo/compare/v16.0.0...v16.1.0) (2026-11-22)


### Features

* **cli:** speed up startup and add MinIO bucket setup ([#148](https://github.com/HansKristoffer/buncargo/issues/148)) ([ed9d119](https://github.com/HansKristoffer/buncargo/commit/ed9d11968115c8c93651dd5b478ff857431598bb))

## [16.0.0](https://github.com/HansKristoffer/buncargo/compare/v15.1.0...v16.0.0) (2026-11-14)


### ⚠ BREAKING CHANGES

* **cli:** `buncargo check` stops at the first failing step (pass `--keep-going` for every failure), its last line is exactly `PASS` or `FAIL` and the step names, with the detail lines moved above it and `PASS, 1 test file not run` now `PASS`, and `check` and `typecheck` skip what passed on the same working tree in the last 30 minutes outside CI (`--no-reuse`, or `reuse: false` on a gate that reads more than the tree).
* **cli:** Update projects to import runtime APIs from `buncargo/api`, bind services to `127.0.0.1` by default, and adopt the new config, integration, run registry and named-host contracts. Stop existing runs before upgrading; follow the migration guide.
* **cli:** DockerUnavailableError now extends ContainerRuntimeUnavailableError, its runtime is "docker" and the Docker flavour moved to dockerRuntime. Custom ContainerRuntimeAdapter implementations must add availability(), and projectServiceStates and dockerProjectServiceStates throw when the runtime cannot answer instead of returning an empty list. ServiceRuntimeState requires state. isContainerUp counts paused, restarting, stopping and unknown containers as up. getEnvVar, env, status and url return localhost unless a run of the checkout serves the named URLs. docs/migration.md lists each change and what to do.

### Features

* **cli:** reuse a passed check so the pre-commit hook takes a second ([#146](https://github.com/HansKristoffer/buncargo/issues/146)) ([a15cf96](https://github.com/HansKristoffer/buncargo/commit/a15cf964f81d09b3fc8374749c302f653e71e90a))
* **cli:** unify run, config and command contracts ([#145](https://github.com/HansKristoffer/buncargo/issues/145)) ([425b23d](https://github.com/HansKristoffer/buncargo/commit/425b23d31fa24c35a5e3b2a052e7082009adb312))


### Bug Fixes

* **cli:** fix bugs in buncargo's implicit state machines ([#144](https://github.com/HansKristoffer/buncargo/issues/144)) ([3fbff7d](https://github.com/HansKristoffer/buncargo/commit/3fbff7d659b62078e8bcff2459c22be9fe341c93))
* **deps:** depend on hanzio ^3.4.0 so projects share one copy ([#142](https://github.com/HansKristoffer/buncargo/issues/142)) ([2687b28](https://github.com/HansKristoffer/buncargo/commit/2687b28002b113c5e4a1883c253931dc90d484d8))

## [15.1.0](https://github.com/HansKristoffer/buncargo/compare/v15.0.0...v15.1.0) (2026-11-03)


### Features

* **cli:** recover from a full port range and other agent dead ends ([#140](https://github.com/HansKristoffer/buncargo/issues/140)) ([68e0a31](https://github.com/HansKristoffer/buncargo/commit/68e0a31d40141b169f7e8103972c4fc841ac143e))

## [15.0.0](https://github.com/HansKristoffer/buncargo/compare/v14.4.0...v15.0.0) (2026-10-22)


### ⚠ BREAKING CHANGES

* **cli:** buncargo now requires Bun 1.4.4 or newer. Upgrade Bun and any pinned Bun version before updating buncargo.

### Features

* **cli:** require Bun 1.4.4 and move to bun check and bun fmt ([#138](https://github.com/HansKristoffer/buncargo/issues/138)) ([df931d8](https://github.com/HansKristoffer/buncargo/commit/df931d8ed304689683b847751f3e84d08c0d68fc))

## [14.4.0](https://github.com/HansKristoffer/buncargo/compare/v14.3.3...v14.4.0) (2026-10-22)


### Features

* **check:** format with bun fmt through check.format ([#136](https://github.com/HansKristoffer/buncargo/issues/136)) ([eed315c](https://github.com/HansKristoffer/buncargo/commit/eed315c4d5e55c4769063730442ad3283e26f02f))

## [14.3.3](https://github.com/HansKristoffer/buncargo/compare/v14.3.2...v14.3.3) (2026-10-21)


### Bug Fixes

* **ports:** free throwaway environments' port blocks when they are torn down ([#132](https://github.com/HansKristoffer/buncargo/issues/132)) ([ff8ad73](https://github.com/HansKristoffer/buncargo/commit/ff8ad73a8c917ce55c5f62ed2228a696be1963ce))

## [14.3.2](https://github.com/HansKristoffer/buncargo/compare/v14.3.1...v14.3.2) (2026-10-21)


### Bug Fixes

* **test:** stop the readiness-after-exit test hanging on macOS ([#128](https://github.com/HansKristoffer/buncargo/issues/128)) ([f3ea469](https://github.com/HansKristoffer/buncargo/commit/f3ea469ef5f5d36e79ad98d3c46dcaf2c1fe18f2))

## [14.3.1](https://github.com/HansKristoffer/buncargo/compare/v14.3.0...v14.3.1) (2026-10-21)


### Performance Improvements

* **cli:** bump hanzio to 3.3.0 and stop runs queueing on the registry lock ([#126](https://github.com/HansKristoffer/buncargo/issues/126)) ([69eff57](https://github.com/HansKristoffer/buncargo/commit/69eff57a3f39a71160a31a9c950772cfdd48e46c))

## [14.3.0](https://github.com/HansKristoffer/buncargo/compare/v14.2.1...v14.3.0) (2026-10-21)


### Features

* **cli:** check.docs.paths, predeploy.seed as a command, env concurrency over config ([#123](https://github.com/HansKristoffer/buncargo/issues/123)) ([c2dd48e](https://github.com/HansKristoffer/buncargo/commit/c2dd48ec1be01a0a7cdeb1f1d7765eb7e9c559e6))

## [14.2.1](https://github.com/HansKristoffer/buncargo/compare/v14.2.0...v14.2.1) (2026-10-21)


### Miscellaneous Chores

* release 14.2.1 ([#122](https://github.com/HansKristoffer/buncargo/issues/122)) ([b72338d](https://github.com/HansKristoffer/buncargo/commit/b72338d04ec4554aa40de0a064c9b500cd478b07))

## [14.2.0](https://github.com/HansKristoffer/buncargo/compare/v14.1.0...v14.2.0) (2026-10-20)


### Features

* **cli:** add buncargo check and buncargo predeploy ([#119](https://github.com/HansKristoffer/buncargo/issues/119)) ([30ce895](https://github.com/HansKristoffer/buncargo/commit/30ce8958e4c4d0ea5895978b541f0b277e47f5cc))

## [14.1.0](https://github.com/HansKristoffer/buncargo/compare/v14.0.0...v14.1.0) (2026-10-20)


### Features

* **cli:** add buncargo/firebase, buncargo/next and per-app stopGraceMs ([#115](https://github.com/HansKristoffer/buncargo/issues/115)) ([398486d](https://github.com/HansKristoffer/buncargo/commit/398486d40c6c888683d2ff7e97e4e4df45a7d0cd))
* **cli:** watch a run's service containers, and trace who stopped them ([#117](https://github.com/HansKristoffer/buncargo/issues/117)) ([75e35ab](https://github.com/HansKristoffer/buncargo/commit/75e35abb25e573b4b21de00aa4759247579678e3))
* **hosts:** serve app URLs over Tailscale with BUNCARGO_HOSTS=tailscale ([#112](https://github.com/HansKristoffer/buncargo/issues/112)) ([b2ee50c](https://github.com/HansKristoffer/buncargo/commit/b2ee50cd3e2ed430cfa1041b23b52b482ae0727c))


### Bug Fixes

* **cli:** stop a fast-exiting terminal app freezing the run on macOS ([#118](https://github.com/HansKristoffer/buncargo/issues/118)) ([7557e46](https://github.com/HansKristoffer/buncargo/commit/7557e4617be7e51b6ddba278131a9ae69a639f62))
* **ports:** allocate the port block before buncargo prisma starts Postgres ([#114](https://github.com/HansKristoffer/buncargo/issues/114)) ([4f1ef13](https://github.com/HansKristoffer/buncargo/commit/4f1ef137b83d1fa56f06ec3d6841ea27caf6e079))
* **watchdog:** report orphaned volumes, and clear a killed ci run's leftovers ([#116](https://github.com/HansKristoffer/buncargo/issues/116)) ([29dfd45](https://github.com/HansKristoffer/buncargo/commit/29dfd45f6197ebb6052cba4d4bb658668b0aab1b))

## [14.0.0](https://github.com/HansKristoffer/buncargo/compare/v13.0.0...v14.0.0) (2026-10-17)


### ⚠ BREAKING CHANGES

* **cli:** the sweep removes only stacks your own ~/.buncargo names, stop with removeVolumes throws when it keeps the volumes, a library start() takes exclusive leases and is listed in runs.json, buncargo send has new exit codes, buncargo sim and several exports are removed, a run refuses a Compose project name another checkout uses, and a pre-12 hosts daemon is no longer used. See docs/migration.md for what to change.

### Features

* **cli:** make the sweep safe and library start() a full run ([#109](https://github.com/HansKristoffer/buncargo/issues/109)) ([f5c3794](https://github.com/HansKristoffer/buncargo/commit/f5c37947b1e2163be9572005918b4c2f02f4b435))


### Bug Fixes

* **sweep:** never remove another user's stacks or an unreadable checkout's ([#110](https://github.com/HansKristoffer/buncargo/issues/110)) ([ed66ef7](https://github.com/HansKristoffer/buncargo/commit/ed66ef7346ab8b2c0d4a2b7bbd9dbed19d7991e4))

## [13.0.0](https://github.com/HansKristoffer/buncargo/compare/v12.7.0...v13.0.0) (2026-10-17)


### ⚠ BREAKING CHANGES

* **cli:** `buncargo dev` opens the terminal UI by default in a terminal, and an app with `interactive: true` only owns the real terminal with `--no-tui`. Pass `--no-tui` to keep the old output.

### Features

* **cli:** open the terminal UI by default in a terminal ([#107](https://github.com/HansKristoffer/buncargo/issues/107)) ([c3d2a00](https://github.com/HansKristoffer/buncargo/commit/c3d2a00ca37be3d7fac7e4f6a44a6c8b5ec644e1))


### Bug Fixes

* **cli:** offer files merge first for checkout file conflicts ([#106](https://github.com/HansKristoffer/buncargo/issues/106)) ([38ed1d1](https://github.com/HansKristoffer/buncargo/commit/38ed1d1350c537622bf8da7168cb73ddc5b2b7a7))

## [12.7.0](https://github.com/HansKristoffer/buncargo/compare/v12.6.0...v12.7.0) (2026-10-16)


### Features

* **cli:** run the project's own buncargo and merge checkout files by key ([#104](https://github.com/HansKristoffer/buncargo/issues/104)) ([d16092c](https://github.com/HansKristoffer/buncargo/commit/d16092cb67544feac26bb9872ae7f42fd0133c37))

## [12.6.0](https://github.com/HansKristoffer/buncargo/compare/v12.5.0...v12.6.0) (2026-10-15)


### Features

* **cli:** show runs from your other tailnet machines in BuncargoBar ([#101](https://github.com/HansKristoffer/buncargo/issues/101)) ([32d1171](https://github.com/HansKristoffer/buncargo/commit/32d1171f7eb11eb24cd02e242588ea00df8ecdb6))

## [12.5.0](https://github.com/HansKristoffer/buncargo/compare/v12.4.0...v12.5.0) (2026-10-15)


### Features

* **cli:** keep gitignored checkout files in every checkout ([#100](https://github.com/HansKristoffer/buncargo/issues/100)) ([cdde646](https://github.com/HansKristoffer/buncargo/commit/cdde64691b4bf74affc1a505d8c888f1fb38d51c))

## [12.4.0](https://github.com/HansKristoffer/buncargo/compare/v12.3.1...v12.4.0) (2026-10-15)


### Features

* **cli:** let parallel CI jobs share one machine ([#99](https://github.com/HansKristoffer/buncargo/issues/99)) ([ea03eb5](https://github.com/HansKristoffer/buncargo/commit/ea03eb5d953504772030f0da281e306927b7eebd))
* **cli:** make buncargo work on remote agent servers ([#96](https://github.com/HansKristoffer/buncargo/issues/96)) ([6dcc88d](https://github.com/HansKristoffer/buncargo/commit/6dcc88d7c2a0d9ac7bcedb84b43c5c04d671c21b))
* **secrets:** use the machine identity file when no client credentials are set ([#97](https://github.com/HansKristoffer/buncargo/issues/97)) ([b0aeb33](https://github.com/HansKristoffer/buncargo/commit/b0aeb3349fe6a49e1ccc1ef651d8e2ac258c43ab))

## [12.3.1](https://github.com/HansKristoffer/buncargo/compare/v12.3.0...v12.3.1) (2026-10-11)


### Bug Fixes

* **cli:** replace an unhealthy app server instead of refusing the run ([#94](https://github.com/HansKristoffer/buncargo/issues/94)) ([4cda7e8](https://github.com/HansKristoffer/buncargo/commit/4cda7e8963713a7fec951530325bfd71b14cd5bb))

## [12.3.0](https://github.com/HansKristoffer/buncargo/compare/v12.2.0...v12.3.0) (2026-10-06)


### Features

* **cli:** buncargo slot runs a heavy command in a check slot as is ([#92](https://github.com/HansKristoffer/buncargo/issues/92)) ([eb4eabf](https://github.com/HansKristoffer/buncargo/commit/eb4eabfc003feacaa8d80bd8baa4f8031e09494c))

## [12.2.0](https://github.com/HansKristoffer/buncargo/compare/v12.1.0...v12.2.0) (2026-10-06)


### Features

* **cli:** typecheck --changed and machine-wide check slots ([#90](https://github.com/HansKristoffer/buncargo/issues/90)) ([0cb1ffd](https://github.com/HansKristoffer/buncargo/commit/0cb1ffdec8a79712abc8a0d82a7843bf2501dec2))


### Bug Fixes

* **apple:** stop false tcp readiness and auto switching to Docker ([#88](https://github.com/HansKristoffer/buncargo/issues/88)) ([68038f5](https://github.com/HansKristoffer/buncargo/commit/68038f58a0a14bb996348b09839eb317af85f6da))

## [12.1.0](https://github.com/HansKristoffer/buncargo/compare/v12.0.0...v12.1.0) (2026-10-06)


### Features

* **cli:** project-scoped prune, ci teardown that survives signals, exported stack names ([#87](https://github.com/HansKristoffer/buncargo/issues/87)) ([914e6c5](https://github.com/HansKristoffer/buncargo/commit/914e6c5df61dd71f0ef216ea2dfeeeda8130f6bb))
* wrapped Shopify tunnel URLs, explained lease skips, typecheck include/exclude ([#83](https://github.com/HansKristoffer/buncargo/issues/83)) ([ecd18fd](https://github.com/HansKristoffer/buncargo/commit/ecd18fd99e0005b045f5d378170ef1ee226ce88c))


### Bug Fixes

* **cli:** join app-wrapped rows when copying TUI selections ([#86](https://github.com/HansKristoffer/buncargo/issues/86)) ([c2b6a63](https://github.com/HansKristoffer/buncargo/commit/c2b6a63006e30eaecd183a1bc2992bedb7239a38))

## [12.0.0](https://github.com/HansKristoffer/buncargo/compare/v11.3.0...v12.0.0) (2026-10-04)


### ⚠ BREAKING CHANGES

* **cli:** 12.0 is a hard cutover. Worktree project names no longer repeat the worktree name, so those worktrees start on an empty database once. Compatibility code for older versions, configs and on-disk state is removed, including hosts.primaryApp, frontendApp, expoApiApp, getFrontendPort, getExpoApiUrl, the per-app expo field and the dev-tools names. See docs/migration.md.

### Features

* **cli:** stable port offsets, an owned file watcher and Expo without a terminal ([#81](https://github.com/HansKristoffer/buncargo/issues/81)) ([414ea5b](https://github.com/HansKristoffer/buncargo/commit/414ea5b202017614850914b802812ab3dabb4f15))

## [11.3.0](https://github.com/HansKristoffer/buncargo/compare/v11.2.0...v11.3.0) (2026-10-04)


### Features

* **cli:** keep dev runs alive under agents and hidden port holders ([#79](https://github.com/HansKristoffer/buncargo/issues/79)) ([a282bb5](https://github.com/HansKristoffer/buncargo/commit/a282bb56a3168d6d7e038d9d44721d1b9d1f9b85))

## [11.2.0](https://github.com/HansKristoffer/buncargo/compare/v11.1.0...v11.2.0) (2026-10-04)


### Features

* **cli:** mouse scrolling, text selection and Esc in the TUI ([#75](https://github.com/HansKristoffer/buncargo/issues/75)) ([309202a](https://github.com/HansKristoffer/buncargo/commit/309202ac624081dcbb1a1d2ce691cb5458d87169))
* **supabase:** add worktree-aware Supabase integration ([#78](https://github.com/HansKristoffer/buncargo/issues/78)) ([81fc8e9](https://github.com/HansKristoffer/buncargo/commit/81fc8e9b9e0bc548fd0c86db2470a156ae92e02c))


### Bug Fixes

* **shopify:** time out non-interactive shopify calls and pass the current env ([#76](https://github.com/HansKristoffer/buncargo/issues/76)) ([79caf4f](https://github.com/HansKristoffer/buncargo/commit/79caf4f46f3db288960382070e6975c62cf2f932))

## [11.1.0](https://github.com/HansKristoffer/buncargo/compare/v11.0.0...v11.1.0) (2026-10-03)


### Features

* **ci:** skip secrets for CI commands ([#73](https://github.com/HansKristoffer/buncargo/issues/73)) ([4cfefdb](https://github.com/HansKristoffer/buncargo/commit/4cfefdba14a40474c339ad977d4447b3cafec9c7))

## [11.0.0](https://github.com/HansKristoffer/buncargo/compare/v10.4.1...v11.0.0) (2026-10-03)


### ⚠ BREAKING CHANGES

* **cli:** add a terminal UI and optional app supervision ([#70](https://github.com/HansKristoffer/buncargo/issues/70))

### Features

* **cli:** add a terminal UI and optional app supervision ([#70](https://github.com/HansKristoffer/buncargo/issues/70)) ([2c9996d](https://github.com/HansKristoffer/buncargo/commit/2c9996d5c69f959f7f5c3bf1fa7f90811b5e058c))


### Bug Fixes

* **cli:** keep the run when a non-essential worker crashes on start ([#72](https://github.com/HansKristoffer/buncargo/issues/72)) ([2fa4233](https://github.com/HansKristoffer/buncargo/commit/2fa42339c66d072298995bc877e66ad4aeffa902))
* **cli:** make lease takeovers and seed startup safe ([#68](https://github.com/HansKristoffer/buncargo/issues/68)) ([49dc50a](https://github.com/HansKristoffer/buncargo/commit/49dc50a47f3835e15580d26774db5cde7a2431c7))

## [10.4.1](https://github.com/HansKristoffer/buncargo/compare/v10.4.0...v10.4.1) (2026-10-01)


### Bug Fixes

* **release:** finish relay TLS checks and validate release PRs ([#65](https://github.com/HansKristoffer/buncargo/issues/65)) ([1639270](https://github.com/HansKristoffer/buncargo/commit/16392703bf9bc827b3c676880b3893e5539bc8ed))

## [10.4.0](https://github.com/HansKristoffer/buncargo/compare/v10.3.0...v10.4.0) (2026-10-01)


### Features

* **secrets:** unify app injection and add environment opt-outs ([#63](https://github.com/HansKristoffer/buncargo/issues/63)) ([6336bdd](https://github.com/HansKristoffer/buncargo/commit/6336bdd1299ff5734ddd3321be224732aae3f9f3))

## [10.3.0](https://github.com/HansKristoffer/buncargo/compare/v10.2.0...v10.3.0) (2026-09-30)


### Features

* **startup:** overlap seed and app startup ([#61](https://github.com/HansKristoffer/buncargo/issues/61)) ([18224dd](https://github.com/HansKristoffer/buncargo/commit/18224ddb9faa1ae386a74708c5629d11a420bd9b))

## [10.2.0](https://github.com/HansKristoffer/buncargo/compare/v10.1.0...v10.2.0) (2026-09-30)


### Features

* **cli:** improve startup performance and isolate library sessions ([#59](https://github.com/HansKristoffer/buncargo/issues/59)) ([a7c6e3d](https://github.com/HansKristoffer/buncargo/commit/a7c6e3d6fa048c7cded256fe795b8b30b1ba4cf7))

## [10.1.0](https://github.com/HansKristoffer/buncargo/compare/v10.0.0...v10.1.0) (2026-09-28)


### Features

* **cli:** add generic URL listing and open commands ([#57](https://github.com/HansKristoffer/buncargo/issues/57)) ([ac28b8a](https://github.com/HansKristoffer/buncargo/commit/ac28b8aec65cb7d8feafb5679362295e5096d1e8))

## [10.0.0](https://github.com/HansKristoffer/buncargo/compare/v9.2.2...v10.0.0) (2026-09-28)


### ⚠ BREAKING CHANGES

* **integrations:** Infisical defaults to the EU cloud (set secrets.siteUrl for the US cloud) and needs a CLI with "infisical user get token". A config-level secrets scope now also applies to migrations, the seed, exec and prisma; opt out per call with secrets false. See docs/migration.md.
* **docker:** harden container cleanup and run ownership ([#55](https://github.com/HansKristoffer/buncargo/issues/55))
* **container-runtime:** sweep unowned containers from one run registry ([#54](https://github.com/HansKristoffer/buncargo/issues/54))

### Features

* **bar:** stop services without a confirmation dialog ([#51](https://github.com/HansKristoffer/buncargo/issues/51)) ([ae461be](https://github.com/HansKristoffer/buncargo/commit/ae461be467548d26c3ad65b3e8fc2f9b10ecf707))
* **container-runtime:** sweep unowned containers from one run registry ([#54](https://github.com/HansKristoffer/buncargo/issues/54)) ([e2356c2](https://github.com/HansKristoffer/buncargo/commit/e2356c2e69a146ed4300f770521f52dcc00045f5))
* **docker:** harden container cleanup and run ownership ([#55](https://github.com/HansKristoffer/buncargo/issues/55)) ([6c8ec8e](https://github.com/HansKristoffer/buncargo/commit/6c8ec8e5416b36b783ed39f9bd05ef8a313f1432))
* **integrations:** add buncargo/shopify and the integration API ([#56](https://github.com/HansKristoffer/buncargo/issues/56)) ([a9134b9](https://github.com/HansKristoffer/buncargo/commit/a9134b9b74ec23e5837d9dc593371f3371271b5d))

## [9.2.2](https://github.com/HansKristoffer/buncargo/compare/v9.2.1...v9.2.2) (2026-09-22)


### Bug Fixes

* **hosts:** stop waiting forever on a stale legacy routes.json.lock ([#49](https://github.com/HansKristoffer/buncargo/issues/49)) ([861b9cf](https://github.com/HansKristoffer/buncargo/commit/861b9cf35b006a85bf0657ce3c318e30f4dd8ce8))

## [9.2.1](https://github.com/HansKristoffer/buncargo/compare/v9.2.0...v9.2.1) (2026-09-16)


### Bug Fixes

* **secrets:** inject at the spawn point every dev run shares ([#47](https://github.com/HansKristoffer/buncargo/issues/47)) ([87df967](https://github.com/HansKristoffer/buncargo/commit/87df967af51c56c928027d80561dfa1f6b9a7ae8))

## [9.2.0](https://github.com/HansKristoffer/buncargo/compare/v9.1.0...v9.2.0) (2026-09-16)


### Features

* **secrets:** fetch Infisical secrets once per dev run ([#45](https://github.com/HansKristoffer/buncargo/issues/45)) ([cd5869a](https://github.com/HansKristoffer/buncargo/commit/cd5869aaa6dca55d83fb0878cd242bfccc6c1afe))

## [9.1.0](https://github.com/HansKristoffer/buncargo/compare/v9.0.0...v9.1.0) (2026-09-11)


### Features

* **hosts:** serve HTTP/2 on the local proxy ([#42](https://github.com/HansKristoffer/buncargo/issues/42)) ([9ba8d76](https://github.com/HansKristoffer/buncargo/commit/9ba8d761331671fa1d258210c38ef518f01c5df6))

## [9.0.0](https://github.com/HansKristoffer/buncargo/compare/v8.2.4...v9.0.0) (2026-09-10)


### ⚠ BREAKING CHANGES

* remove `buncargo tailnet` and TS_AUTHKEY-based remote discovery. Remote sharing now uses recipient tokens and frp. Release-please owns the CLI and bar version bumps.

### Features

* replace remote sharing with frp ([#40](https://github.com/HansKristoffer/buncargo/issues/40)) ([bd1fcb9](https://github.com/HansKristoffer/buncargo/commit/bd1fcb92c83ec8c9bc50d89128b6ae92b26aca42))

## [8.2.4](https://github.com/HansKristoffer/buncargo/compare/v8.2.3...v8.2.4) (2026-09-09)


### Bug Fixes

* **tailnet:** provide certificate storage for userspace nodes ([#38](https://github.com/HansKristoffer/buncargo/issues/38)) ([8e9c692](https://github.com/HansKristoffer/buncargo/commit/8e9c6920c27001e0ea17f27b5b693a4a39a37eb8))

## [8.2.3](https://github.com/HansKristoffer/buncargo/compare/v8.2.2...v8.2.3) (2026-09-09)


### Bug Fixes

* **tailnet:** allow sharing from unprivileged Linux sandboxes ([#36](https://github.com/HansKristoffer/buncargo/issues/36)) ([499d828](https://github.com/HansKristoffer/buncargo/commit/499d82838922fa2b541d3e55b097cbcd9d2d7ad4))

## [8.2.2](https://github.com/HansKristoffer/buncargo/compare/v8.2.1...v8.2.2) (2026-09-09)


### Bug Fixes

* **release:** recognize CLI-only combined release PRs ([#32](https://github.com/HansKristoffer/buncargo/issues/32)) ([369f999](https://github.com/HansKristoffer/buncargo/commit/369f99947b6a2af58255ed78287c5aa46b2586bd))
* **vite:** configure Tailscale hosts before Vite 8 validation ([#33](https://github.com/HansKristoffer/buncargo/issues/33)) ([534c367](https://github.com/HansKristoffer/buncargo/commit/534c367f0a6607aff798bf2d61349499f8c1eaf1))

## [8.2.1](https://github.com/HansKristoffer/buncargo/compare/v8.2.0...v8.2.1) (2026-09-09)


### Bug Fixes

* **vite:** allow the local Tailscale hostname automatically ([#30](https://github.com/HansKristoffer/buncargo/issues/30)) ([b0f6813](https://github.com/HansKristoffer/buncargo/commit/b0f6813b5c76d244433782f5034ddc05ab236391))

## [8.2.0](https://github.com/HansKristoffer/buncargo/compare/v8.1.1...v8.2.0) (2026-09-09)


### Features

* replace cloud connect with Tailscale sharing ([6a83fe7](https://github.com/HansKristoffer/buncargo/commit/6a83fe7fcb6eeeac714b54c2b051c74cf9a69ffb))


### Bug Fixes

* pass through gzip bodies on the named-hosts proxy ([#28](https://github.com/HansKristoffer/buncargo/issues/28)) ([857b9a4](https://github.com/HansKristoffer/buncargo/commit/857b9a42e06e9c53a543b400e5db5779dd23dd81))

## [8.1.1](https://github.com/HansKristoffer/buncargo/compare/v8.1.0...v8.1.1) (2026-09-08)


### Bug Fixes

* use the Buncargo relay and unify remote service rows ([#25](https://github.com/HansKristoffer/buncargo/issues/25)) ([6e55792](https://github.com/HansKristoffer/buncargo/commit/6e557926ded6c702dc4c2beb50afa9dbc6544f4f))

## [8.1.0](https://github.com/HansKristoffer/buncargo/compare/v8.0.0...v8.1.0) (2026-09-08)


### Features

* share remote worktree services with Tailcat ([#24](https://github.com/HansKristoffer/buncargo/issues/24)) ([aff9bae](https://github.com/HansKristoffer/buncargo/commit/aff9baeb79d61045cc57a9dcd6b1c73534f414d4))


### Bug Fixes

* **bar:** shrink the menu window when its content shrinks ([#22](https://github.com/HansKristoffer/buncargo/issues/22)) ([d4f5ea0](https://github.com/HansKristoffer/buncargo/commit/d4f5ea038695b70601b9f7b60f1564bae649e677))
* recover release publication on full workflow reruns ([#21](https://github.com/HansKristoffer/buncargo/issues/21)) ([3c029d9](https://github.com/HansKristoffer/buncargo/commit/3c029d9d8c2c030b6d4b4e3b9b60c791611876c9))

## [8.0.0](https://github.com/HansKristoffer/buncargo/compare/v7.10.0...v8.0.0) (2026-09-08)


### ⚠ BREAKING CHANGES

* removes the unused Tailscale CLI, configuration and exported integration. Private sharing now uses `BUNCARGO_CONNECT_TOKENS` and `expose: true`.

### Features

* replace Tailscale with token-based remote connections ([#19](https://github.com/HansKristoffer/buncargo/issues/19)) ([cf29f05](https://github.com/HansKristoffer/buncargo/commit/cf29f05300557246be1e877ae32892be1a4404e2))

## [7.10.0](https://github.com/HansKristoffer/buncargo/compare/v7.9.0...v7.10.0) (2026-09-08)


### Features

* release on merge ([2b891ee](https://github.com/HansKristoffer/buncargo/commit/2b891ee1c064540b71dc52c48e4cc914cc05a9c9))
