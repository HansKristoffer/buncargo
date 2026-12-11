import type { CheckSlotStatus } from "../core/check-slots";
import type { FileState } from "../core/checkout-files/sync";
import type { LeaseEntry } from "../core/leases";
import type { StrayLoopbackUrl } from "../core/loopback-env";
import type { RemovalRecord, RunStopRecord } from "../core/removal-log";
import type {
	REGISTRY_VERSION,
	RunAppMilestone,
	RunEntry,
	RunSeedEntry,
} from "../core/run-registry";
import type { InfisicalScope } from "../core/secrets/scope";
import type { StartupTiming } from "../core/timing";
import type {
	HostsRuntime,
	LinkInspection,
	PortAllocationMode,
	PortOffsetProvenance,
	ResolvedLink,
} from "../types";
import type { CheckMode, DeferredTests } from "./commands/check/plan";
import type { RunFailure } from "./run-failure";

/**
 * The JSON documents the CLI prints, one type each. Scripts and agents parse
 * them, so a removed or renamed key is a breaking change; each command builds
 * its document with `satisfies` so the two cannot drift apart.
 */

/** `buncargo wait --seed --json`: how the wait for the run's seed ended. */
export interface WaitSeedJson {
	/**
	 * `succeeded` / `not-needed` (exit 0), `failed` (1), `timed-out` (2),
	 * `no-seed`: the run runs none after its apps (4), `run-ended`: no run,
	 * or it ended first (5), `interrupted` (130, 143).
	 */
	outcome:
		| "succeeded"
		| "not-needed"
		| "failed"
		| "timed-out"
		| "no-seed"
		| "run-ended"
		| "interrupted";
	exitCode: number;
	/** The run's latest seed as `status --json` has it, once it started. */
	seed?: RunEntry["seed"];
}

/** `buncargo wait --app=<name> --json`: how an app wait ended. */
export interface WaitAppJson {
	version: 1;
	app: string;
	mode: "health" | "warmed" | "step";
	outcome:
		| "ready"
		| "warmed"
		| "reached"
		| "failed"
		| "stopped"
		| "step-failed"
		| "no-warm"
		| "run-ended"
		| "timed-out"
		| "interrupted";
	exitCode: number;
	message: string;
	/** Milestones observed while waiting (`--step` or `--warmed`). */
	steps?: RunAppMilestone[];
	/** Warm paths configured on the app (`--warmed`). */
	warm?: string[];
}

/** `buncargo dev --detach --json`: how the wait for the background run ended. */
export interface DetachedResultJson {
	version: 1;
	/**
	 * `up`: every app is up. `finished`: the run exited cleanly with nothing
	 * to keep running. `failed`: the run failed or an app did not come up (the
	 * others keep running). `timeout`: apps still starting; the run goes on.
	 */
	outcome: "up" | "finished" | "failed" | "timeout";
	exitCode: number;
	pid: number;
	/** The run's own output. */
	log: string;
	apps: {
		name: string;
		status: string;
		url: string | null;
		loopbackUrl: string | null;
	}[];
	services: {
		name: string;
		status: string;
		url: string | null;
		loopbackUrl: string | null;
	}[];
	/** Port offset allocated for the run; null when unavailable. */
	portOffset: number | null;
	/** Active profile name, when one was selected. */
	profile?: string;
	/** Configured apps with a devCommand that this run left out. */
	notStarted: string[];
	/** Why named URLs fell back to `localhost:port`; empty when they did not. */
	hostsWarnings: string[];
	/** Warnings about optional cross-repo links (ambiguity, stale or mismatched pins). */
	linkWarnings: string[];
	failures: RunFailure[];
	/** How long the run may idle before it stops itself; null for never. */
	idleLimitMs: number | null;
	/**
	 * With `--timing` or `--timing-json`: where the run spent its startup, as
	 * the `buncargo.startup` line prints it. Absent when the run did not get
	 * that far (an app failed, or it exited first), and while its
	 * `seed.afterApps` seed has yet to end (`seed.status` is `running`, or
	 * no `seed` while it is planned): add `--wait-seed` to wait for both.
	 */
	startup?: StartupTiming;
	/**
	 * The run's `seed.afterApps` seed as the run recorded it when this
	 * returned: `running`, or how it ended (with `--wait-seed`, always
	 * ended), with `durationMs` once it did. Absent too for a seed the run
	 * has planned but not begun yet; `startup` is then absent as well.
	 */
	seed?: RunSeedEntry;
}

/** `buncargo runs --json`: every live run on this machine and the leases. */
export interface RunsJson {
	/** The `runs.json` schema its entries follow. */
	version: typeof REGISTRY_VERSION;
	/** `idleStopsAt`: when a detached run stops if nothing uses it first. */
	runs: (RunEntry & { idleStopsAt?: string })[];
	leases: LeaseEntry[];
}

/**
 * An app a running `dev` left out (not in its `--apps` or profile), which
 * `command` starts.
 */
export interface StartableAppJson {
	name: string;
	/** What starting it starts, in order: it and the `requiredApps` the run has not. */
	apps: string[];
	/** Services it needs that the run did not start; empty when it can start in the run. */
	missingServices: string[];
	/**
	 * `buncargo restart <app>` when it can start in the run; otherwise the
	 * `buncargo dev --apps=` that starts a new run with it, once this one ends.
	 */
	command: string;
}

/** `buncargo status --json`: this checkout's runs, ports, containers and URLs. */
export interface StatusJson {
	/**
	 * First, so `| head` keeps them: each with `degraded` while a service is
	 * down under it, and the apps it left out and can start (`startable`).
	 * Each app's `milestones` are the steps its current process reached
	 * (`text`, `at`, `failed` for one that went wrong): its output's
	 * (`AppConfig.milestones`) and an integration's (a Firebase functions
	 * rebuild), the last 20, what `wait --step` waits for.
	 */
	runs: (Omit<RunEntry, "apps"> & {
		apps: (RunEntry["apps"][number] & {
			warmStatus?: "warmed" | "warming" | "failed" | "none";
		})[];
		health: "ok" | "degraded";
		startable: StartableAppJson[];
	})[];
	project: string;
	root: string;
	portOffset: number;
	portMode: PortAllocationMode;
	portOffsetProvenance: PortOffsetProvenance;
	/** Where the next `dev` moves an unclaimed block, and why; absent when it keeps it. */
	plannedOffset?: { offset: number; reason: string };
	/**
	 * Whether the config has services (its own or an integration's). Without
	 * any, `dev` never reaches the container runtime, `containers` is empty and
	 * the printed status leaves the compose file, runtime and containers out.
	 */
	usesContainers: boolean;
	composeFile: string;
	runtime: { name: string; running: boolean };
	checkSlots: CheckSlotStatus;
	ports: Record<
		string,
		{ port: number; state: "free" | "foreign" | "ours"; owner: string | null }
	>;
	urls: Record<string, string>;
	loopbackUrls: Record<string, string>;
	containers:
		{ service: string; name: string; status: string }[] | { error: string };
	hosts: {
		mode: HostsRuntime["mode"];
		tld: string;
		active: boolean;
		plan: { hostname: string; targetPort: number }[];
		tailscaleUrls: Record<string, string>;
	} | null;
	tunnels: { name: string; publicUrl: string }[];
	recentStops: (RemovalRecord & { description: string })[];
	/** Recent error lines from the latest run's app logs (omitted with `--fast` or when empty). */
	recentErrors?: { app: string; time: string; text: string }[];
	/** `buncargo env set` keys; names only. */
	envOverrides: string[];
	/** Cross-repo links declared in config, with live target and status. */
	links: LinkInspection[];
	strayLoopbackUrls: (StrayLoopbackUrl & { message: string })[];
}

/** `buncargo restart --json`: what the run answered for each app. */
export interface RestartJson {
	version: 1;
	exitCode: number;
	/** One per app asked for, in order, up to the first that did not restart. */
	results: RestartResultJson[];
}

export interface RestartResultJson {
	app: string;
	/**
	 * `restarted`: its process was replaced. `started`: the start of an app
	 * the run left out began (`apps`; none when it was already starting).
	 * `failed`: it did not come back, the run did not answer, or the app is
	 * ambiguous between runs. `not-found`: no run started it or can.
	 * `refused`: the run would not (see `message`).
	 */
	outcome: "restarted" | "started" | "failed" | "not-found" | "refused";
	/** What `restart` prints without `--json`. */
	message: string;
	/** What to do next. */
	hints: string[];
	/** For `started`: what it starts, it and the `requiredApps` the run had not. */
	apps?: string[];
	/** For `restarted` / `started`: the app's URL (`openUrl`), when it has one. */
	url?: string;
	/** For `restarted` / `started`: the app's loopback URL, when it has one. */
	loopbackUrl?: string;
	/**
	 * For `started` when additional started apps (e.g. `requiredApps`) have URLs:
	 * each started app's `openUrl`, in start order.
	 */
	urls?: Record<string, string>;
	/**
	 * For `started` when additional started apps have loopback URLs:
	 * each started app's `loopbackUrl`, in start order.
	 */
	loopbackUrls?: Record<string, string>;
	/**
	 * The run was still starting (its seed, a later wave) and acted on the
	 * request once that was done.
	 */
	queued?: boolean;
	/**
	 * For `restarted`: the seed command the run runs once the app is ready
	 * again: it keeps its data only in memory (`ephemeralData`), the restart
	 * stopped a seed running against it, or the run's own seed, not yet
	 * begun, waits for it.
	 */
	reseed?: string;
	/**
	 * With `--wait`: how the wait ended. `app`: `ready`, `failed` or
	 * `stopped` (instead of ready), `run-ended`, or `timed-out`. `seed`,
	 * when the seed reruns (`reseed`) and the app came up: how that ended.
	 * `steps`: what it saw on the way, in order (printed to stderr as they
	 * happen); absent when it read nothing of the new process.
	 */
	wait?: {
		app: "ready" | "failed" | "stopped" | "run-ended" | "timed-out";
		seed?: "succeeded" | "failed" | "run-ended" | "timed-out";
		warmed?:
			"warmed" | "failed" | "no-warm" | "down" | "run-ended" | "timed-out";
		steps?: RestartStepJson[];
	};
}

/** One step `restart --wait` saw the restarted app take. */
export interface RestartStepJson {
	/**
	 * `spawned`: its new process (`text` names the pid). `milestone`: a step
	 * it recorded (`AppConfig.milestones` or an integration's, e.g. Firebase's "functions
	 * loaded: 122"). `ready`. `seed-started` and `seed-ended`: the seed rerun.
	 * `warmed`: all warm paths finished compiling (`--warmed`).
	 */
	step:
		| "spawned"
		| "milestone"
		| "ready"
		| "seed-started"
		| "seed-ended"
		| "warmed";
	text: string;
	/** A `milestone` that went wrong (a reload that failed). */
	failed?: true;
	/** Milliseconds from the request. */
	elapsedMs: number;
}

/** `buncargo links --json`: cross-repo links and their live status. */
export interface LinksJson {
	version: 1;
	root: string;
	project: string;
	links: LinkInspection[];
	errors: string[];
	warnings: string[];
}

/** `buncargo env`: the checkout's environment as its live run sees it. */
export interface EnvJson {
	projectName: string;
	ports: Record<string, number>;
	urls: Record<string, string>;
	loopbackUrls: Record<string, string>;
	portOffset: number;
	portOffsetProvenance: PortOffsetProvenance;
	isWorktree: boolean;
	localIp: string;
	root: string;
	captured: Record<string, string>;
	/** Live cross-repo links (`null` when not running, ambiguous or disabled). */
	links: Record<string, ResolvedLink | null>;
	details: Record<string, unknown>;
	hosts: {
		active: boolean;
		mode: HostsRuntime["mode"];
		tld: string;
		plan: HostsRuntime["plan"];
		tailscaleUrls: Record<string, string>;
	} | null;
	/** What `exec`, tasks and the apps are given, without their secrets. */
	vars: Record<string, string>;
	/** `buncargo env set` keys, already applied to `vars`. */
	overrides: string[];
}

/** `buncargo secrets check --json`: whether every Infisical scope is readable. */
export interface SecretsCheckJson {
	ok: boolean;
	exitCode: number;
	/** The `infisical login` commands to run first. */
	logins: string[];
	scopes: (InfisicalScope & {
		usedBy: string[];
		ok: boolean;
		keys?: number;
		error?: string;
		fix?: string;
	})[];
}

/** `buncargo files status --json`: each checkout file's state. */
export interface FilesStatusJson {
	version: 1;
	repoKey: string;
	files: { path: string; state: FileState; machine: boolean }[];
}

/** `buncargo check --list --json`: the steps a check would run. */
export interface CheckPlanJson {
	mode: CheckMode;
	steps: { name: string; label: string; command: string }[];
	deferredTests: DeferredTests | null;
}

/** `buncargo gc --json`: orphaned stacks, volumes and stale port claims cleaned or planned. */
export interface GcJson {
	dryRun: boolean;
	stacks: {
		projectName: string;
		root: string;
		runtime: string;
		reason: string;
	}[];
	volumes: {
		name: string;
		project: string;
		runtime: string;
		root: string;
		reason: string;
		removed: boolean;
	}[];
	claims: {
		key: string;
		root: string;
		projectName: string;
		offset: number;
		reason: string;
	}[];
	skippedVolumes: number;
	/**
	 * Deleted checkouts' temp folders an integration marked as theirs
	 * (Firebase's `bcfb-*`): disposable, so removed without confirmation. `removed` is
	 * false with `--dry-run`, and for one that could not be removed, which
	 * `failed` names too.
	 */
	tempDirs: {
		path: string;
		owner: string;
		root: string;
		reason: string;
		removed: boolean;
	}[];
	failed: { target: string; error: string }[];
}

/** `buncargo logs --json`: matching app log lines as one document. */
export interface LogsJson {
	version: 1;
	root: string;
	dir: string;
	app: string | null;
	lines: { app: string; time: string; text: string }[];
}

/** `buncargo logs --json` when logs cannot be read or arguments are invalid. */
export interface LogsErrorJson {
	version: 1;
	ok: false;
	error: string;
	hints?: string[];
	exitCode: number;
}

/** `buncargo ls --json`: every buncargo environment on this machine. */
export interface LsJson {
	version: 1;
	answered: string[];
	environments: {
		projectName: string;
		root: string;
		worktree: string | null;
		runtime: string;
		run:
			| {
					state: "active";
					pid: number;
					sessionId: string;
					idle: string | null;
			  }
			| {
					state: "released" | "owner-gone";
					sessionId: string;
					description: string;
			  }
			| null;
		foreign: { reason: string; command: string } | null;
		containers: {
			service: string;
			name: string;
			status: string;
			ports: string;
			up: boolean;
		}[];
	}[];
	swept: {
		projectName: string;
		root: string;
		runtime: string;
		reason: string;
		description: string;
	}[];
	recentStops: (RunStopRecord & { description: string })[];
	failed: { projectName: string; error: string }[];
}

/** `buncargo url --json`: known URLs (or the single requested one). */
export interface UrlJson {
	version: 1;
	urls: Record<string, string>;
	loopbackUrls: Record<string, string>;
	name?: string;
	url?: string;
	loopbackUrl?: string;
	warnings: string[];
}

/** `buncargo start --json`: outcome of starting apps/profile in a live or fresh run. */
export interface StartJson {
	version: 1;
	exitCode: number;
	mode: "live" | "fresh";
	pid: number | null;
	profile?: string;
	apps: {
		name: string;
		outcome:
			| "started"
			| "already-running"
			| "restarted"
			| "failed"
			| "not-found"
			| "refused";
		status: string;
		url: string | null;
		loopbackUrl: string | null;
		message?: string;
		hints?: string[];
		wait?: RestartResultJson["wait"];
	}[];
	failures?: RunFailure[];
}

/** `buncargo stop --json`: outcomes of stopping a run, apps or services. */
export interface StopJson {
	version: 1;
	exitCode: number;
	root: string;
	stopped: string[];
	alreadyStopped: string[];
	refused: { target: string; reason: string }[];
	notFound: string[];
	failed: { target: string; error: string }[];
	warnings: string[];
}
