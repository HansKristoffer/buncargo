import { afterAll, afterEach, beforeAll, beforeEach } from "bun:test";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Clock } from "./clock";
import { pollUntil } from "./deadline";
import { CI_ENV_VARS } from "./runtime-flags";

// Helpers every test file shares. Not in a `.test.ts` file because Bun would
// then treat it as a suite with no tests in it.

type Scope = "each" | "all";
const before = (scope: Scope) => (scope === "each" ? beforeEach : beforeAll);
const after = (scope: Scope) => (scope === "each" ? afterEach : afterAll);

/**
 * Remove a temporary directory and everything inside it, restoring `0o700` on
 * directories first so unreadable or read-only fixtures (`0o000`, `0o555`) are
 * deleted instead of leaking under `tmpdir()`.
 */
export function removeTempDir(dir: string): void {
	if (!dir) return;
	makeRemovable(dir);
	rmSync(dir, { recursive: true, force: true });
}

function makeRemovable(path: string): void {
	let stats: ReturnType<typeof lstatSync>;
	try {
		stats = lstatSync(path);
	} catch {
		return;
	}
	if (stats.isSymbolicLink() || !stats.isDirectory()) return;
	try {
		chmodSync(path, 0o700);
	} catch {
		return;
	}
	let entries: string[];
	try {
		entries = readdirSync(path);
	} catch {
		return;
	}
	for (const entry of entries) {
		makeRemovable(join(path, entry));
	}
}

/**
 * A maker of temporary directories for the calling scope: each call creates
 * one under `tmpdir()`, and every one goes after each test, or with `"all"`
 * after the scope's last test, through {@link removeTempDir}.
 *
 * The path is the real one: macOS children see `/private/var/...` for a
 * `/var/...` temp dir, and a test comparing paths must too.
 */
export function useTempDirs(
	scope: Scope = "each",
): (prefix?: string) => string {
	const dirs: string[] = [];
	after(scope)(() => {
		for (const dir of dirs.splice(0)) removeTempDir(dir);
	});
	return (prefix = "buncargo-test-") => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
		dirs.push(dir);
		return dir;
	};
}

/**
 * Give each test in the calling scope a fresh temporary `HOME`, or with
 * `"all"` one `HOME` that the scope's tests share, and put the previous one
 * back afterwards. Returns the current home's path.
 *
 * The preload already gives every test file a temporary `HOME`, so a test
 * calls this only when it must not see what earlier tests in the file left
 * under `~/.buncargo`, or needs the path.
 *
 * A start under it still ensures a watchdog unless it passes
 * `watchdog: false`, and one spawned from a test outlives it with this `HOME`
 * and, once the preload's stubs are gone, the real container runtime: every
 * real stack would look unowned to it. Pass `watchdog: false` as well.
 */
export function useTempHome(scope: Scope = "each"): () => string {
	const tempDir = useTempDirs(scope);
	let home = "";
	before(scope)(() => {
		home = tempDir("buncargo-home-");
	});
	useEnv(() => ({ HOME: home }), scope);
	return () => home;
}

/** Variables to set, with `undefined` meaning unset. */
export type EnvOverrides = Record<string, string | undefined>;

/**
 * Every CI signal unset: spread into overrides to look like a developer's
 * machine, for behaviour buncargo turns off in CI (named hosts, Docker
 * auto-start).
 * `CI` alone is not enough: GitHub Actions also sets `GITHUB_ACTIONS`.
 */
export const NOT_CI: EnvOverrides = Object.fromEntries(
	CI_ENV_VARS.map((name) => [name, undefined]),
);

function setEnv(values: EnvOverrides): void {
	for (const [name, value] of Object.entries(values)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
}

/** Apply `overrides` to `process.env`; the returned function puts it back. */
export function applyEnv(overrides: EnvOverrides): () => void {
	const saved = Object.fromEntries(
		Object.keys(overrides).map((name) => [name, process.env[name]]),
	);
	setEnv(overrides);
	return () => setEnv(saved);
}

/**
 * `process.env` with `overrides` applied, without touching it: the
 * environment for a spawned child.
 */
export function envWith(overrides: EnvOverrides = {}): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries({
		...process.env,
		...overrides,
	})) {
		if (value !== undefined) env[name] = value;
	}
	return env;
}

/**
 * Run `body` with `overrides` in `process.env`, then put the environment
 * back, after an async body settles too: it reads the environment after its
 * first await.
 */
export function withEnv<T>(overrides: EnvOverrides, body: () => T): T {
	const restore = applyEnv(overrides);
	let result: T;
	try {
		result = body();
	} catch (error) {
		restore();
		throw error;
	}
	if (result instanceof Promise) return result.finally(restore) as T;

	restore();
	return result;
}

/**
 * Apply `overrides` to `process.env` before each test of the calling scope
 * (or once, with `"all"`) and put it back after. A function is read when
 * applied, for values another hook sets up. A test may also change the
 * named variables freely: they are restored either way.
 */
export function useEnv(
	overrides: EnvOverrides | (() => EnvOverrides),
	scope: Scope = "each",
): void {
	before(scope)(() => {
		envRestores.push(
			applyEnv(typeof overrides === "function" ? overrides() : overrides),
		);
	});
	after(scope)(() => envRestores.pop()?.());
}

/**
 * Restores of the {@link useEnv} overrides in force, newest last. Bun runs a
 * scope's after hooks in registration order, so each pops the newest: two
 * overrides of one variable then unwind to the value before both.
 */
const envRestores: (() => void)[] = [];

/**
 * Resolve with `check`'s first value other than `undefined` or `false`,
 * polling every `everyMs`; throw naming `what` after `timeoutMs`.
 */
export async function until<T>(
	check: () => T | undefined | false | Promise<T | undefined | false>,
	{
		what = "the condition",
		timeoutMs = 5_000,
		everyMs = 20,
	}: { what?: string; timeoutMs?: number; everyMs?: number } = {},
): Promise<T> {
	const value = await pollUntil(check, { timeoutMs, intervalMs: everyMs });
	if (value === undefined) {
		throw new Error(`Timed out after ${timeoutMs}ms waiting for ${what}`);
	}
	return value;
}

/** Write `files` (path to content) under `root`, making their folders. */
export function writeFiles(root: string, files: Record<string, string>): void {
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), content);
	}
}

/**
 * Write an executable `#!/bin/sh` script `name` with `body` into `dir` and
 * return its path: a stand-in for a binary a test puts first on `PATH`.
 */
export function fakeBinary(dir: string, name: string, body: string): string {
	const path = join(dir, name);
	writeFileSync(path, `#!/bin/sh\n${body}`, { mode: 0o755 });
	chmodSync(path, 0o755);
	return path;
}

/** Run git in `cwd`, committing as a throwaway identity; its stdout. Throws when it fails. */
export function git(cwd: string, ...args: string[]): string {
	const result = Bun.spawnSync(
		["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args],
		{ cwd, env: process.env },
	);
	if (!result.success)
		throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
	return result.stdout.toString();
}

/** Make `root` a repository on `main` with one commit of what it holds. */
export function commitRepo(root: string): void {
	git(root, "init", "-q", "-b", "main");
	git(root, "add", ".");
	git(root, "commit", "-q", "--allow-empty", "-m", "base");
}

/**
 * The opt-in suites that run against the real machine on purpose
 * (docs/testing.md). The preload keeps the real `HOME` when one is set: they
 * read it (a cached mkcert, a CLI's login) and move `HOME` themselves where
 * they write state.
 */
export const REAL_MACHINE_SUITES = [
	"BUNCARGO_TEST_APPLE_CONTAINER",
	"BUNCARGO_TEST_CLOUDFLARED",
	"BUNCARGO_TEST_FRP",
	"BUNCARGO_TEST_HOSTS_SOAK",
	"BUNCARGO_TEST_PRISMA",
	"BUNCARGO_TEST_PROXY_IDLE",
	"BUNCARGO_TEST_SHOPIFY_CLI",
] as const;

/**
 * Whether `suite` is switched on (`=1`): the one gate for an opt-in suite, as
 * `describe.skipIf(!optedIn("BUNCARGO_TEST_…"))`.
 */
export function optedIn(suite: (typeof REAL_MACHINE_SUITES)[number]): boolean {
	return process.env[suite] === "1";
}

/**
 * `count` different ports the OS just handed out and nothing listens on now.
 * A random port in a fixed range collides with other projects on the machine
 * and, in a parallel run, with other test files.
 */
export function freePorts(count: number): number[] {
	const listeners = Array.from({ length: count }, () =>
		Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } }),
	);
	const ports = listeners.map((listener) => listener.port);
	for (const listener of listeners) listener.stop(true);
	return ports;
}

/** A clock that jumps ahead instead of waiting. */
export function steppedClock(): Clock {
	let at = 0;
	return {
		now: () => at,
		setTimer(fire, ms) {
			at += ms;
			queueMicrotask(fire);
			return () => {};
		},
	};
}

/** Controllable virtual clock for deterministic time-based tests (Effect's `TestClock` pattern). */
export interface TestClock extends Clock {
	/** Advance virtual time by `ms`, firing due timers in chronological order. */
	advance(ms: number): void;
	/**
	 * Advance virtual time by `ms`, flushing microtasks after each timer fires
	 * so async retry/poll chains can schedule subsequent timers in zero wall time.
	 */
	advanceAsync(ms: number): Promise<void>;
	/** Number of scheduled timers still pending. */
	pendingTimers(): number;
}

/** A deterministic virtual clock that advances only when told. */
export function createTestClock(initialNow = 0): TestClock {
	let current = initialNow;
	const timers: { at: number; fire: () => void }[] = [];

	const takeNextDue = (limit: number) => {
		// Timers due at one time fire in the order they were set: sort is stable.
		const [next] = timers
			.filter((timer) => timer.at <= limit)
			.sort((a, b) => a.at - b.at);
		if (next) timers.splice(timers.indexOf(next), 1);
		return next;
	};

	const flushMicrotasks = async () => {
		for (let i = 0; i < 6; i++) await Promise.resolve();
	};

	return {
		now: () => current,
		setTimer(fire, ms) {
			const entry = { at: current + Math.max(0, ms), fire };
			timers.push(entry);
			return () => {
				const index = timers.indexOf(entry);
				if (index !== -1) timers.splice(index, 1);
			};
		},
		advance(ms) {
			const target = current + ms;
			for (;;) {
				const next = takeNextDue(target);
				if (!next) break;
				current = Math.max(current, next.at);
				next.fire();
			}
			current = target;
		},
		async advanceAsync(ms) {
			const target = current + ms;
			await flushMicrotasks();
			for (;;) {
				const next = takeNextDue(target);
				if (!next) break;
				current = Math.max(current, next.at);
				next.fire();
				await flushMicrotasks();
			}
			current = target;
		},
		pendingTimers: () => timers.length,
	};
}
