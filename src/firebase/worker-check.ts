import type { ProcessRow } from "../core/process/process-table";
import type { RunEntry } from "../core/run-registry";
import type { CheckOutcome, SetupCheck } from "../types";

/**
 * Above this many Functions emulator workers `doctor` warns. firebase-tools
 * starts one worker per function and never retires an idle one; a large
 * bundle loaded by each made 21 workers and 15 GB in one checkout.
 */
export const FUNCTIONS_WORKER_WARN_AT = 5;

/** What a worker's command line names: firebase-tools' functions runtime script. */
const WORKER_COMMAND = "functionsEmulatorRuntime";

export interface FunctionsWorkers {
	count: number;
	rssKb: number;
}

/** The Functions emulator workers among the processes below a suite. */
export function functionsWorkersOf(
	descendants: readonly ProcessRow[],
): FunctionsWorkers {
	const workers = descendants.filter((row) =>
		row.command.includes(WORKER_COMMAND),
	);
	return {
		count: workers.length,
		rssKb: workers.reduce((total, row) => total + row.rssKb, 0),
	};
}

function formatKb(kb: number): string {
	const gb = kb / (1024 * 1024);
	return gb >= 1 ? `${gb.toFixed(1)} GB` : `${Math.round(kb / 1024)} MB`;
}

/** The warning for `workers`, or `true` at or under the threshold. */
export function functionsWorkersOutcome(
	workers: FunctionsWorkers,
	warnAt = FUNCTIONS_WORKER_WARN_AT,
): CheckOutcome {
	if (workers.count <= warnAt) return true;
	return {
		ok: false,
		severity: "warning",
		detail: [
			`${workers.count} Functions emulator workers hold ${formatKb(workers.rssKb)}: firebase-tools starts one per function called and never retires an idle one, and each loads the whole bundle.`,
			"`firebase({ inspectFunctions: true })` runs every function in one shared worker instead, at a cost: one execution at a time (a function that calls another and waits for it waits forever), no function timeouts, and one Node.js functions codebase only.",
			"`buncargo restart firebase` frees them for now.",
		].join(" "),
	};
}

export interface FunctionsWorkersDeps {
	/** The app the integration starts the suite as. */
	appName: string;
	/** Whether the checkout's suite already runs one shared worker. */
	inspecting: (root: string) => boolean;
}

/**
 * Pids of the live, running suite apps among `runs` (already this
 * checkout's): only one that stops its descendants is the suite's root.
 */
export function liveSuitePids(
	runs: readonly RunEntry[],
	alive: (run: RunEntry) => boolean,
	appName: string,
): number[] {
	return runs
		.filter(alive)
		.flatMap((run) =>
			run.apps.flatMap((app) =>
				app.name === appName &&
				(app.status === "ready" || app.status === "starting") &&
				app.stopDescendants &&
				app.pid !== undefined
					? [app.pid]
					: [],
			),
		);
}

/**
 * `doctor`'s look at a live suite's Functions workers: the registry read the
 * rest of doctor shares and, only when a suite runs, its process tree. Not
 * fast, so `dev` never runs it, and nothing polls: the count is read when
 * someone asks.
 */
export function functionsWorkersCheck(deps: FunctionsWorkersDeps): SetupCheck {
	return {
		name: "Functions emulator workers are few",
		fast: false,
		severity: "warning",
		check: async ({ root }) => {
			if (deps.inspecting(root)) return true;

			// Loaded here, as `doctor` asks: the registry, the process table and
			// the path helpers stay off `buncargo/firebase`'s config load.
			const [
				{ readRunsAndLiveness },
				{ readDescendantRows },
				{ canonicalCheckoutPath },
			] = await Promise.all([
				import("../core/run-registry"),
				import("../core/process/process-table"),
				import("../core/canonical-path"),
			]);
			// Through symlinks (macOS `/var` is `/private/var`), as runs are matched.
			const checkout = canonicalCheckoutPath(root);
			const { runs, alive } = await readRunsAndLiveness();
			const ours = runs.filter(
				(run) => canonicalCheckoutPath(run.root) === checkout,
			);
			const pids = liveSuitePids(ours, alive, deps.appName);

			const total: FunctionsWorkers = { count: 0, rssKb: 0 };
			for (const pid of pids) {
				const descendants = await readDescendantRows(pid);
				if (!descendants) continue;
				const workers = functionsWorkersOf(descendants);
				total.count += workers.count;
				total.rssKb += workers.rssKb;
			}
			return functionsWorkersOutcome(total);
		},
	};
}
