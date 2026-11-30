import { canonicalCheckoutPath } from "../core/canonical-path";
// By its own path, not the `process` barrel: `buncargo/firebase` loads this
// on every config load, and the barrel brings ports, Docker and terminate.
import {
	descendantRows,
	type ProcessRow,
	readProcessTable,
} from "../core/process/process-table";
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

/** The Functions emulator workers below `pid`, from one process table. */
export function functionsWorkersOf(
	table: readonly ProcessRow[],
	pid: number,
): FunctionsWorkers {
	const workers = descendantRows(table, pid).filter((row) =>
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
	/** Pids of the checkout's live, running suite apps. */
	suitePids?: (root: string, appName: string) => Promise<number[]>;
	processTable?: () => Promise<ProcessRow[] | undefined>;
}

async function liveSuitePids(root: string, appName: string): Promise<number[]> {
	// Loaded here, as `doctor` asks: the registry stays off the config load.
	const { readAllRuns, runLivenessAsync } =
		await import("../core/run-registry");
	// Through symlinks (macOS `/var` is `/private/var`), as runs are matched.
	const checkout = canonicalCheckoutPath(root);
	const runs = (await readAllRuns()).filter(
		(run) => canonicalCheckoutPath(run.root) === checkout,
	);
	if (runs.length === 0) return [];
	const alive = await runLivenessAsync(runs);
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
 * `doctor`'s look at a live suite's Functions workers: one registry read and,
 * only when a suite runs, one `ps`. Not fast, so `dev` never runs it, and
 * nothing polls: the count is read when someone asks.
 */
export function functionsWorkersCheck(deps: FunctionsWorkersDeps): SetupCheck {
	return {
		name: "Functions emulator workers are few",
		fast: false,
		severity: "warning",
		check: async ({ root }) => {
			if (deps.inspecting(root)) return true;
			const pids = await (deps.suitePids ?? liveSuitePids)(root, deps.appName);
			if (pids.length === 0) return true;
			const table = await (deps.processTable ?? readProcessTable)();
			if (!table) return true;
			const total = pids
				.map((pid) => functionsWorkersOf(table, pid))
				.reduce(
					(sum, workers) => ({
						count: sum.count + workers.count,
						rssKb: sum.rssKb + workers.rssKb,
					}),
					{ count: 0, rssKb: 0 },
				);
			return functionsWorkersOutcome(total);
		},
	};
}
