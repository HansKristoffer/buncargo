# TUI and app output

## One feed per app

`src/core/process/run-output.ts` is the one text feed per app behind stream mode, the TUI Overview
and `.buncargo/logs/<run>/<app>.log` (`app-logs.ts`: buffered, capped, last ten runs; it also owns
and prunes `dev --detach`'s per-run files). Apps print into it; the supervisor reports `state` and
`capture`. Without an `options.output`, `startDevServers` prints stream mode itself, so library callers are unchanged.

- `readLogLines` follows a file by inode and byte offset. A rotated file starts at byte zero,
  even if it has already grown past the old offset. An unfinished line waits for the next read.
  Attach limits the initial replay by bytes. A plain `logs --tail` scans backwards for the last
  complete rows per app before merging by time. On the first `logs --since` read, the reader
  skips older timestamps before decoding rows and keeps checking times after the first match
  because the clock can move backwards. For `--errors`, `errorContextStart` walks back to a
  line outside any earlier structured block that resets stack state. It checks which openers
  could still reach that line using bracket counts and the 200-line block limit. If the last
  1,000 rows have no safe starting point, the reader replays the full file. When every line
  is old, only `--follow` needs the context, since a later read can continue the same stack.
- For a large filtered `logs --tail=N` read, the last 64 KiB can establish a tighter time
  bound. If they contain N matches, an earlier row must be newer than the oldest of those
  matches to make the merged tail. The reader checks the prefix for those clock changes
  before skipping it. A separate filter tests the sample so follow state sees each row once.
  When earlier apps have contributed at least 2N matching errors, the command keeps the
  newest N and uses the oldest of them to narrow the next initial read. Later apps win
  ties. Damaged timestamps stay for the final sort, and follow reads keep the original cutoff.
- A stream-mode attached app's output is fed marked `echoed`: logged, not printed again.
- Run events reach stream mode only when `announce`d: the caller says once what a line is and each
  view decides how to show it. The supervisor never checks which view is open and prints a second
  copy itself.
- Whoever creates an output closes it, and awaits `close()` before unsubscribing a view: an app's
  last screen reaches the feed only once xterm has parsed it, so a view gone by then loses the
  app's last words.

`src/cli/dev-output.ts` sends a dev run's app output to the TUI (a terminal, unless `--no-tui`) or
stream mode, never both: two writers on one screen is the garbling the TUI exists to end. Both
write the log files and answer `restart` and `send` through request files
(`restart-requests.ts`, watched with a 2 s fallback tick), never a signal: SIGUSR2 to a run from an
older buncargo, which has no handler, would kill it. `view.start()` runs after every prompt and
the banner; `view.stop()` runs before teardown so its messages land on the user's own screen.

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
- App search reuses lowercase rows for edits and `n`/`N`. Only the searched pane has a
  snapshot. After a parsed write the screen is read again, even for a redraw that emitted
  no lines. A marker on the last scrollback row identifies the older rows that survived
  trimming. For plain attached logs the tail length and number of appended lines give
  the same information. A resize, buffer change, clear, pane switch or TUI stop releases
  the snapshot. Rows over 2,048 UTF-16 code units are searched in full each time to bound
  the memory held for long log records.
- Frames wrap row diffs in synchronized output (DEC mode 2026) against tearing; resize reflows are
  debounced by 60 ms.
- With soft wrapping, `layoutOverview` styles and highlights only rows that fit in the pane.
  Printable ASCII has one cell per character, so a long line can jump to its first visible wrap.
  For other text, `wrapTextSegments` slices each plain row directly with `Bun.sliceAnsi(rest, 0, budget)`
  in O(budget) without measuring the entire remaining line on every wrap, while still keeping exact
  selection columns across hidden rows.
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
  from a process `exit` handler (sync `writeSync`) and from `uncaughtExceptionMonitor`, before Bun
  prints the error: restored at exit, leaving the alternate screen would erase it. Bun has no
  monitor event for a rejection, so an `unhandledRejection` handler restores and rethrows (still
  printed, still exit 1). `run-tui.test.ts` checks this under a real pty with `stty`.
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
  SIGINT to the whole process group, run included: the run's SIGINT listeners are moved aside
  until the pager exits (Bun calls listeners directly, so wrapping `process.emit` cannot intercept
  it). Adding and removing SIGINT listeners is wrapped meanwhile: one added under the pager is
  held aside too, and one removed while held aside (the run ended) is not put back.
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
end of a drag is held by what it points at: the Overview `OutputLine`, an xterm marker on the
app's buffer row (a plain row on the alternate screen, which takes no markers), or, for an app
without a terminal (every pane while connected to a background run), the line's number counted from
the app's first line (`RunOutput.tailStart`), since a tail repeats equal strings. So it survives
scrolling and trimming, and ends rather than attaching to other text once its line is dropped,
cleared, or the app switches screens. It is drawn reversed over the row's own styles (concealed
text stays concealed) and copies whole lines (`overviewPlainLine`, not the cut-off row) through
`clipboard.ts` (`pbcopy`/`wl-copy`/`xclip`, else OSC 52); tests inject `copy` so they never touch
the real clipboard.

`o` opens a browser on the machine buncargo runs on. On a remote server there is none, so it copies
the URL instead: OSC 52 reaches the clipboard of the machine the terminal runs on, where the browser
is. For the same reason the header's app URL is an OSC 8 link, which the terminal opens itself. Tests
inject `open`, as they do `copy`, so they never start a real browser.

Rows the terminal wrapped are joined from xterm's `isWrapped`. Rows an app wrapped itself (Ink
breaks at the pane width with real newlines) look like separate lines, so `wrapJoint` guesses from
widths, leaning toward keeping a break, and never joins after a line the terminal had to wrap
(that app does not wrap its own output). Do not reuse the capture scanner's `joinWrappedUrls`: it
joins `http://localhost:3000` and a following `ready`, harmless for a capture but corrupting for a
copy.
