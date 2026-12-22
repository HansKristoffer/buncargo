import { timeoutSignal } from "hanzio";
import type { Guard } from "../core/json-shape";

/**
 * What the Docker Engine behind the socket `unix` (`dockerUnixSocketPath`)
 * answers to `GET path`, which saves starting the `docker` command. Undefined
 * when that has to be asked instead: this gave no answer that `isAnswer`.
 * Throws once cancelled or timed out, which the command would only wait out
 * again.
 */
export async function askDockerEngine<T>(
	unix: string,
	path: string,
	isAnswer: Guard<T>,
	options: { signal?: AbortSignal; timeoutMs?: number },
): Promise<T | undefined> {
	const signal = timeoutSignal(options.timeoutMs ?? 10_000, options.signal);
	try {
		const response = await fetch(`http://localhost${path}`, { unix, signal });
		const answer: unknown = response.ok ? await response.json() : undefined;
		return isAnswer(answer) ? answer : undefined;
	} catch {
		signal.throwIfAborted();
		return undefined;
	}
}
