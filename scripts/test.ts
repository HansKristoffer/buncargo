/**
 * The unit suite in parallel, sized for a machine that runs other work too:
 * `bun run test [bun test args]`.
 *
 * `bun test --parallel` starts one worker per CPU, 64 on a big shared server,
 * and most tests start processes of their own. So at most 8 workers, or
 * `TEST_WORKERS`, in one of the machine's check slots. A hosted CI runner has
 * fewer cores than the cap and takes no slot, so nothing changes there.
 *
 * Not a `BUNCARGO_` variable: `ci:local` drops those, as no runner has them.
 */
import { availableParallelism } from "node:os";
import { join } from "node:path";

const DEFAULT_WORKERS = 8;

/** Workers to run: `TEST_WORKERS`, else one per CPU up to the cap. */
export function testWorkers(
	requested: string | undefined,
	cpus: number,
): number {
	if (!requested) return Math.min(DEFAULT_WORKERS, cpus);
	if (!/^[1-9]\d*$/.test(requested)) {
		throw new Error(
			`TEST_WORKERS must be a whole number from 1, not "${requested}"`,
		);
	}
	return Number(requested);
}

if (import.meta.main) {
	const workers = testWorkers(process.env.TEST_WORKERS, availableParallelism());
	const cli = join(import.meta.dir, "../src/cli/bin.ts");
	const child = Bun.spawn(
		[
			...[process.execPath, cli, "slot", "--"],
			...[process.execPath, "test", `--parallel=${workers}`],
			...process.argv.slice(2),
		],
		{ stdio: ["inherit", "inherit", "inherit"] },
	);

	// `slot` ends the suite with the signal it gets; this waits for its exit.
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
		process.on(signal, () => child.kill(signal));
	}
	process.exitCode = await child.exited;
}
