const RUN_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
export type RunSignal = (typeof RUN_SIGNALS)[number];

let interruptHeld = false;

/** Call `listener` on every signal that ends a run, until the returned dispose. */
export function onRunSignal(listener: (signal: RunSignal) => void): () => void {
	const listeners = RUN_SIGNALS.map((signal) => {
		const receive = () => {
			if (signal === "SIGINT" && interruptHeld) return;
			listener(signal);
		};
		process.on(signal, receive);
		return { signal, receive };
	});
	return () => {
		for (const { signal, receive } of listeners) process.off(signal, receive);
	};
}

/**
 * Send SIGINT to `onInterrupt` instead of the run until the returned release:
 * Ctrl-C in a pager signals the whole process group, and would end the run.
 */
export function holdInterrupt(onInterrupt: () => void): () => void {
	interruptHeld = true;
	process.on("SIGINT", onInterrupt);
	return () => {
		interruptHeld = false;
		process.off("SIGINT", onInterrupt);
	};
}
