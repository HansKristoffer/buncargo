# TUI and app output

## One feed per app

`src/core/process/run-output.ts` is the one text feed per app behind stream mode, the TUI Overview
and `.buncargo/logs/<run>/<app>.log` (`app-logs.ts`: buffered, capped, last ten runs; it also owns
and prunes `dev --detach`'s per-run files). Apps print into it; the supervisor reports `state` and
`capture`. Without an `options.output`, `startDevServers` prints stream mode itself, so library callers are unchanged.

- `readLogLines` follows a file by inode and byte offset, so a rotated file starts at byte zero even
  when it has already grown past the old offset, and an unfinished line waits for the next read. The
  clock can move backwards, so times are still checked after the first `--since` match, and a tail
  that skips older rows first checks them for clock changes. Such a probe never touches the follow
  state, which must see each row once. `--errors` may need rows older than `--since`: a stack's context
  starts before it (`errorContextStart`).
- A stream-mode attached app's output is fed marked `echoed`: logged, not printed again.
- Run events reach stream mode only when `announce`d: the caller says once what a line is and each
  view decides how to show it. The supervisor never checks which view is open and prints a second
  copy itself.
- Whoever creates an output closes it, and awaits `close()` before unsubscribing a view: an app's
  last screen reaches the feed only once xterm has parsed it, so a view gone by then loses the
  app's last words.

`src/cli/dev-output.ts` sends a dev run's app output to the TUI (a terminal, unless `--no-tui`) or
stream mode, never both. Both write the log files and answer `restart` and `send` through request
files (`restart-requests.ts`). Never signal a run to restart it: SIGUSR2 kills one with no handler.
`view.start()` runs after every prompt and the banner; `view.stop()` runs before teardown, so its
messages land on the user's own screen.

## Pseudo-terminals

A `RunOutput` is made with `terminals: "pty"` (the TUI) or `"pipe"` (stream mode), so nothing asks
a view which one it is.

- Under `pty` every app spawns as a `PtyApp` (`pty-app.ts`, `Bun.spawn({ terminal })`) into an
  `AppScreen` (`app-screen.ts`, `@xterm/headless`) that survives restarts. A `PtyApp` is a session
  leader so `kill(-pid)` reaches the whole group.
- An attached app with no TTY also runs as a `PtyApp`, which is what lets Expo start under an agent
  and `send` reach it.
- In stream mode an attached app on a real terminal is a `PtyApp` passed through
  (`attachToTerminal` in `app-process.ts`): its bytes go to our stdout unchanged, our stdin (raw
  while it runs) and size go to it, and its lines are fed `echoed`. Never wrap it in `script`
  instead: `script`'s child leads a session of its own, so the stop ladder's `kill(-pid)` reaches
  only `script`, and a server that ignores the hangup outlives `buncargo stop`.
- Bun up to 1.4.3 hangs for good on macOS inside `Bun.spawn({ terminal })` when the child prints
  and exits before the call returns (oven-sh/bun#45300). `PtyApp` makes its child wait until the
  spawn has returned; spawn any terminal child that can exit at once through it.

`AppScreen` turns a screen back into lines by holding back rows a recent redraw reached (an Ink
footer) and re-sending a rewritten row only when its text changed; the first frame of a live
footer cannot be told from plain lines and can appear once. Row numbers move when the scrollback
trims or `ESC[3J` clears it: a scrollback marker follows trims (it sits above the screen because
erasing the screen disposes markers), `ESC[3J` is counted by its own handler, and a marker trimmed
away means every row still in the buffer is new. A logical line still wrapping onto the cursor row
is not committed yet.

## The TUI

`src/cli/tui/render.ts` is pure (every row exactly the width asked for, so frames diff row by row)
and `run-tui.ts` is the controller.

- Each app screen keeps 3,000 lines of scrollback (`SCREEN_SCROLLBACK`) to bound multi-app heap;
  full logs live on disk for `$PAGER` (`l`).
- App search scans the whole pane (about 15 ms when full) once per input chunk, never once per
  character: a paste would stall.
- Frames wrap row diffs in synchronized output (DEC mode 2026) against tearing; resize reflows are
  debounced by 60 ms.
- With soft wrapping, `layoutOverview` styles only the rows that fit the pane, and hidden rows still
  count exactly in selection columns.
- `layoutSidebar` computes rows, scroll window, the `Tasks` divider, any pinned bottom notice box
  (`SidebarNotice`, used when `dev-attach.ts` connects to an existing running instance) and mouse
  hit-testing (`hitAt`, `hitAction`) in one pass, so narrow terminals never clip badges and short
  ones keep the selected row clickable (falling back to a compact box, then hiding it before
  crowding out the list).
- While it owns the terminal it captures `process.stdout.write`, `process.stderr.write` and
  `console.*` into the Overview: Bun's `console.log` bypasses `process.stdout.write`, so patching
  only the stream misses it. The captured `write` honors Writable callbacks, or a hook awaiting one
  hangs.
- `stop()` restores raw mode, the alternate screen, the cursor and mouse reporting. It also runs
  from a process `exit` handler (sync `writeSync`), from `uncaughtExceptionMonitor` and on
  `unhandledRejection`: restored only at exit, leaving the alternate screen would erase the error.
  The run's own crash handler (`run-cli.ts`) reports it and ends the run. `run-tui.test.ts` checks
  this under a real pty with `stty`.
- Input is read as keys, not chunks: a sequence cut at a chunk's end waits for the rest, and an
  Esc nothing follows within 30 ms is the Esc key. Interact mode forwards every key except Esc and
  `Ctrl-]`, which leave it; `q`/`Ctrl-C` outside it sends the run SIGINT, the terminal Ctrl-C path.
  App-declared actions (`AppConfig.actions`) take precedence over convenience keys.
- Overview `e` feeds the levels already read by `RunOutput.line` to one
  `createErrorFilter({ includeWarnings: true })` per app, so error blocks and stack frames stay
  attached, as in `buncargo logs --errors`. Only plain text from logs and tails needs classifying.
- `s` stops and parks an owned app without ending the run (`AppSupervision.stopApp`) or cancels a
  running reactive task. `r` and `s` await their outcome and report reused or failed apps rather
  than swallowing rejections.
- While the pager runs the TUI stops reading stdin and takes the screen back only if still active;
  `stop()` kills an open pager. The pager has the terminal in cooked mode, so Ctrl-C there is a
  SIGINT to the whole process group, run included: `holdInterrupt` (`run-signals.ts`) keeps it from
  the run's listeners until the pager exits. Any other SIGINT listener in the process still fires.
- Reactive task panes sit in a `Tasks` sidebar section; they have no interact mode and route
  `r`/`s` through `controls.restart`/`controls.stop`.
- Apps the run left out sit below active apps as `off` until they have a state, started on `r` or
  `s` through `output.startApp`. Pressed before startup settles, the start waits on
  `output.whenStartAppBound()`; a run that ends first starts nothing. A refusal's first line goes
  to the footer and the whole of it to the Overview. `openDevOutput` passes `allApps` to
  `appActions` so late-started apps gain their declared actions once their captures arrive, and
  removes an app from `pendingLeftOut` once it leaves `starting`, so later `restart`s route through
  `controls.restart`.
- Mouse reporting (SGR with drags) is part of entering and leaving the screen, so every restore
  path turns it off. In interact mode mouse reports are stripped rather than typed into an app that
  never asked for them. A scrolled-back app pane is held by a marker on its top row, so it stays
  on its text while the app prints; a typed key returns it to the bottom.

## Selection

The terminal cannot select while it reports the mouse, so the TUI selects itself, like tmux. Each
end of a drag is held by the line it points at (an Overview `OutputLine`, an xterm marker, or a line
number counted from the app's first), never by its text, since a tail repeats equal strings. It ends
once that line is dropped or cleared. Copies take whole lines, through `clipboard.ts`; tests inject
`copy`.

`o` opens a browser on the machine buncargo runs on. On a remote server there is none, so it copies
the URL instead: OSC 52 reaches the clipboard of the machine the terminal runs on. For the same
reason the header's app URL is an OSC 8 link, which the terminal opens itself. Tests inject `open`.

Rows the terminal wrapped are joined from xterm's `isWrapped`. Rows an app wrapped itself (Ink
breaks at the pane width with real newlines) look like separate lines, so `wrapJoint` guesses from
widths, leaning toward keeping a break, and never joins after a line the terminal had to wrap
(that app does not wrap its own output). Do not reuse the capture scanner's `joinWrappedUrls`: it
joins `http://localhost:3000` and a following `ready`, harmless for a capture but corrupting for a
copy.
