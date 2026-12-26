import { isRecord, safeJsonParse, toArray } from "hanzio";
import {
	cliFailure,
	type RuntimeCliResult,
} from "../container-runtime/runtime-cli";
import type { BuncargoVolume } from "../types";
import { type AppleContainerCli, isMissingResourceMessage } from "./cli";

/**
 * Apple records no project on a volume, and `<project>-<volume>` cannot be
 * split back where both hold dashes. So these carry no `project`, and prune
 * reports them as unattributable rather than guess whose they are.
 */
export async function listAppleVolumes(
	cli: AppleContainerCli,
): Promise<BuncargoVolume[]> {
	const result = await cli.runAsync(["volume", "ls", "--format", "json"]);
	if (!result.ok) throw new Error(cliFailure(result, "container volume ls"));

	const parsed = safeJsonParse(result.stdout);
	if (!parsed.ok) {
		throw new Error("container volume ls printed something not JSON");
	}

	return toArray(parsed.data)
		.filter(isRecord)
		.map((entry) => entry.id ?? entry.name)
		.filter((name) => typeof name === "string")
		.map((name) => ({ name, runtime: "apple" as const }));
}

/** Try every volume through `run`; one that is gone already counts as removed. */
export async function deleteAppleVolumes(
	run: (args: string[]) => Promise<RuntimeCliResult>,
	names: string[],
): Promise<{ name: string; error: string }[]> {
	const failures: { name: string; error: string }[] = [];
	for (const name of names) {
		const result = await run(["volume", "delete", name]);
		if (result.ok || isMissingResourceMessage(result.stderr)) continue;
		failures.push({
			name,
			error: cliFailure(result, `container volume delete ${name}`),
		});
	}

	return failures;
}
