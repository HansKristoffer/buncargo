import type { AppMilestone } from "../types";
import type { FunctionsReloadTracker } from "./reload-tracker";

/**
 * The steps of an emulator start `restart firebase --wait` reports, from
 * firebase-tools' own lines (13.x: `emulator/controller.js`,
 * `emulator/functionsEmulator.js`). The function count is the length of the
 * "Loaded functions definitions" list, printed again after each reload. The
 * function lines also feed the checkout's {@link FunctionsReloadTracker}
 * (one scanner per process calls `text` once per line), which tells the
 * reload that read a rebuilt bundle: "functions reloaded", what
 * `wait --app=firebase --step="functions reloaded"` waits for.
 */
export function firebaseMilestones(
	tracker: FunctionsReloadTracker,
): readonly AppMilestone[] {
	return [
		{
			pattern: /emulators: Starting emulators: (.+)$/,
			text: (match) => `starting emulators: ${match[1]?.trim()}`,
		},
		{
			pattern: /functions: Watching ".+" for Cloud Functions/,
			text: () => {
				tracker.firstLoadStarted();
				return "loading functions";
			},
		},
		{
			pattern: /functions: Loaded functions definitions from source: ?(.*)$/,
			text: (match) => {
				const names = (match[1] ?? "")
					.replace(/\.\s*$/, "")
					.split(",")
					.map((name) => name.trim())
					.filter(Boolean);
				tracker.loaded(names.length);
				return `functions loaded: ${names.length}`;
			},
		},
		{
			pattern: /functions: Failed to load function definition from source/,
			text: () => {
				tracker.failed();
				return "functions failed to load (see buncargo logs firebase)";
			},
			failed: true,
		},
		{
			// 15.x, when a reload after a change throws outside the discovery.
			pattern: /functions: Failed to reload triggers: ?(.*)$/,
			text: (match) => {
				tracker.failed();
				return `functions failed to reload: ${match[1]?.trim()}`;
			},
			failed: true,
		},
	];
}
