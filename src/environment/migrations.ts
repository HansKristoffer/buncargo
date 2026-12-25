import { formatFail } from "../core/style";
import type { ExecOptions, ExecResult, MigrationConfig } from "../types";

/** Whether any migration ran: false when `skip` had a reason for each. */
export async function runMigrationsSequentially(
	migrations: MigrationConfig[],
	exec: (command: string, options: ExecOptions) => Promise<ExecResult>,
	skip: (migration: MigrationConfig) => Promise<boolean>,
	reportError: (line: string) => void,
): Promise<boolean> {
	let ran = false;
	for (const migration of migrations) {
		if (await skip(migration)) continue;

		const result = await exec(migration.command, {
			cwd: migration.cwd,
			throwOnError: false,
			// Undefined falls back to the config-level scope inside exec.
			secrets: migration.secrets,
		});

		if (result.exitCode !== 0) {
			reportError(formatFail(`Migration "${migration.name}" failed`));
			if (result.stdout) {
				reportError(result.stdout);
			}
			if (result.stderr) {
				reportError(result.stderr);
			}
			throw new Error(`Migration "${migration.name}" failed`);
		}
		ran = true;
	}
	return ran;
}
