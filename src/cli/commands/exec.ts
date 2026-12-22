import {
	formatCheckSlotWait,
	processCheckSlot,
	withCheckSlot,
} from "../../core/check-slots";
import { BASE_EXITS, defineCommand } from "../command-spec";
import { argumentsError } from "../errors";
import { runForwardingSignals } from "../signal-forward";
import { databaseOverrides } from "./database";
import { loadCommandEnv } from "./load-env";

export const execCommand = defineCommand({
	spec: {
		name: "exec",
		usage: "exec [options] -- <command> [args...]",
		summary: "Run a command with the checkout environment",
		flags: {
			app: {
				kind: "string",
				value: "<name>",
				description: "Use this app's environment and default working directory",
			},
			cwd: {
				kind: "string",
				value: "<path>",
				description: "Working directory relative to the repository root",
			},
			db: {
				kind: "string",
				value: "<name>",
				description:
					"Point the variables that name this checkout's Postgres database at database <name>",
			},
			profile: {
				kind: "string",
				value: "<name>",
				description:
					"Apply a profile's env and secrets overrides (default: the active run's profile, or default)",
			},
			slot: {
				kind: "boolean",
				description:
					"Hold one of the machine-wide check slots (BUNCARGO_CHECK_SLOTS, default 3) while it runs",
			},
		},
		passthrough: "Required: the command; following arguments pass unchanged",
	},
	exits: {
		...BASE_EXITS,
		1: "bad arguments; otherwise the command's own code",
	},
	run: async ({ values, passthrough }) => {
		if (passthrough.length === 0) {
			throw argumentsError(["Provide a command after --"], "exec");
		}

		const env = await loadCommandEnv(values.profile);
		const databaseEnv =
			values.db === undefined
				? undefined
				: await databaseOverrides(env, values.app, values.db);
		if (databaseEnv) {
			const names = Object.keys(databaseEnv).join(", ");
			console.error(`${names} → database ${values.db}`);
		}

		const run = () =>
			runForwardingSignals((signal) =>
				env.exec([...passthrough], {
					app: values.app,
					cwd: values.cwd,
					verbose: true,
					throwOnError: false,
					signal,
					env: databaseEnv,
				}),
			);
		if (!values.slot) return run();

		return withCheckSlot(passthrough.join(" ").slice(0, 60), run, {
			...processCheckSlot,
			onWait: (wait) => console.error(formatCheckSlotWait(wait)),
		});
	},
});
