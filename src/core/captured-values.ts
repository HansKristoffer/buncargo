import type { CaptureConfig } from "../types";

/** What captures read off an app: a resolved one or one as written. */
type CapturingApp = { captures?: Readonly<Record<string, CaptureConfig>> };

/** Captured values under the name their capture gives as `key`. */
function capturedAs(
	apps: Readonly<Record<string, CapturingApp>>,
	captured: Readonly<Record<string, string>>,
	key: "label" | "env",
	secrets: "with-secrets" | "without-secrets",
): Record<string, string> {
	const values: Record<string, string> = {};
	for (const app of Object.values(apps)) {
		for (const [name, capture] of Object.entries(app.captures ?? {})) {
			const target = capture[key];
			const value = captured[name];
			const hidden = capture.secret && secrets === "without-secrets";
			if (target && value && !hidden) values[target] = value;
		}
	}
	return values;
}

/**
 * Each app's captured values by capture name, from a run's flat record of
 * them (`runs.json` `captures`): what an app's TUI actions open.
 */
export function capturedByApp(
	apps: Readonly<Record<string, CapturingApp>>,
	captured: Readonly<Record<string, string>>,
): Map<string, Map<string, string>> {
	const byApp = new Map<string, Map<string, string>>();
	for (const [app, config] of Object.entries(apps)) {
		const values = new Map<string, string>();
		for (const name of Object.keys(config.captures ?? {})) {
			const value = captured[name];
			if (value !== undefined) values.set(name, value);
		}
		if (values.size > 0) byApp.set(app, values);
	}
	return byApp;
}

/** Captured values under their `label`; a `secret` one is never shown. */
export function labelledCaptures(
	apps: Readonly<Record<string, CapturingApp>>,
	captured: Readonly<Record<string, string>>,
): Record<string, string> {
	return capturedAs(apps, captured, "label", "without-secrets");
}

/** Captured values under their `env` name. */
export function capturedEnv(
	apps: Readonly<Record<string, CapturingApp>>,
	captured: Readonly<Record<string, string>>,
): Record<string, string> {
	return capturedAs(apps, captured, "env", "with-secrets");
}

/** Non-secret captured values under their `env` name, safe for `runs.json` exports. */
export function publicCapturedEnv(
	apps: Readonly<Record<string, CapturingApp>>,
	captured: Readonly<Record<string, string>>,
): Record<string, string> {
	return capturedAs(apps, captured, "env", "without-secrets");
}

/** Env var names populated by `secret: true` captures across all configured apps. */
export function secretCaptureEnvKeys(
	apps: Readonly<Record<string, CapturingApp>>,
): Set<string> {
	const keys = new Set<string>();
	for (const app of Object.values(apps)) {
		for (const capture of Object.values(app.captures ?? {})) {
			if (capture.secret && capture.env) keys.add(capture.env);
		}
	}
	return keys;
}
