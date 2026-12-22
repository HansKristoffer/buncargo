import { getErrorMessage } from "hanzio";
import type { ResolvedApp } from "../../types";
import { withSignal } from "../deadline";
import { KeyedSerializer } from "../scope";
import { formatWarn } from "../style";
import {
	type CapturedValue,
	createOutputCaptureScanner,
} from "./output-capture";

/** Serializes captured changes and dependent restarts in their arrival order. */
export function createCaptureRestarts(
	apps: Record<string, ResolvedApp>,
	options: {
		signal: AbortSignal;
		/** Resolves with the `restartOn` keys the value changed. */
		onCapture(
			app: string,
			captured: CapturedValue,
		): readonly string[] | Promise<readonly string[]>;
		restart(name: string): Promise<void>;
	},
): (name: string, config: ResolvedApp) => ((text: string) => void) | undefined {
	const { signal } = options;
	const queue = new KeyedSerializer();

	const apply = async (app: string, captured: CapturedValue) => {
		signal.throwIfAborted();
		const recorded = Promise.resolve().then(() =>
			options.onCapture(app, captured),
		);
		const changed = await withSignal(recorded, signal);

		for (const [other, { restartOn }] of Object.entries(apps)) {
			const dependsOnChange = restartOn?.some((key) => changed.includes(key));
			if (other === app || !dependsOnChange) continue;

			signal.throwIfAborted();
			await options.restart(other);
		}
	};

	return (name, config) => {
		if (!config.captures || !Object.keys(config.captures).length)
			return undefined;

		const scanner = createOutputCaptureScanner(config.captures);

		return (text) => {
			if (signal.aborted) return;

			for (const captured of scanner.push(text)) {
				void queue
					.run("captures", () => apply(name, captured))
					.catch((error: unknown) => {
						if (signal.aborted) return;

						const message = getErrorMessage(error);
						console.warn(
							formatWarn(
								`Handling ${name}'s ${captured.name} failed: ${message}`,
							),
						);
					});
			}
		};
	};
}
