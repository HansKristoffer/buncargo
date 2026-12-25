import { inCheckSlot } from "../../core/check-slots";
import { childProcessEnv } from "../../core/child-env";
import { BASE_EXITS, defineCommand } from "../command-spec";
import { argumentsError } from "../errors";

/** Run `command` with the shell's own stdio, forwarding this process's signals. */
async function runCommand(command: string[]): Promise<number> {
	// The shell's environment, plus BUNCARGO_CHECK_SLOT so a buncargo
	// typecheck inside does not wait for a second slot, minus the
	// connect tokens no project process gets.
	const child = Bun.spawn(command, {
		stdio: ["inherit", "inherit", "inherit"],
		env: childProcessEnv(),
	});

	const forward = (signal: NodeJS.Signals) => child.kill(signal);
	const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
	for (const signal of signals) process.on(signal, forward);

	try {
		// 128 + N when a signal ended it.
		return await child.exited;
	} finally {
		for (const signal of signals) process.off(signal, forward);
	}
}

/**
 * Unlike `exec --slot`, without the checkout environment: a test suite that
 * mocks Redis unless `REDIS_URL` is set behaves differently with it.
 */
export const slotCommand = defineCommand({
	spec: {
		name: "slot",
		usage: "slot -- <command> [args...]",
		summary:
			"Run a heavy command in a machine-wide check slot, environment untouched",
		flags: {},
		passthrough: "Required: the command; following arguments pass unchanged",
		examples: [
			{
				command: "bunx buncargo slot -- bun test",
				description:
					"Run a test suite once a slot is free, with the shell's own environment",
			},
		],
	},
	exits: {
		...BASE_EXITS,
		1: "bad arguments; otherwise the command's own code (128 + N for a signal)",
	},
	run: ({ passthrough }) => {
		if (passthrough.length === 0)
			throw argumentsError(["Provide a command after --"], "slot");
		return inCheckSlot(passthrough, () => runCommand([...passthrough]));
	},
});
