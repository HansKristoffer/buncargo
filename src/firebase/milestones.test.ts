import { afterAll, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMilestoneScanner } from "../core/process/milestones";
import type { IntegrationConfig } from "../types";
import { firebase } from "./index";

const root = mkdtempSync(join(tmpdir(), "buncargo-firebase-milestones-"));
writeFileSync(
	join(root, "firebase.json"),
	JSON.stringify({
		functions: [{ source: "functions" }],
		emulators: { auth: { port: 9099 }, functions: { port: 5001 } },
	}),
);
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** The milestones `firebase()` gives its app, fed firebase-tools' own lines. */
function stepsOf(output: string): string[] {
	const config = firebase().config?.(
		{ projectPrefix: "shop", apps: {} } as unknown as IntegrationConfig,
		{ root },
	);
	const milestones = config?.apps?.firebase?.milestones ?? [];
	return createMilestoneScanner(milestones)
		.push(output)
		.map(({ text, failed }) => (failed ? `${text} (failed)` : text));
}

// firebase-tools 13.31.1, as `emulators:start` prints them (colored labels).
it("reports the emulators starting and how many functions loaded", () => {
	const output = [
		"i  emulators: Starting emulators: auth, functions, firestore",
		'i  functions: Watching "/repo/functions" for Cloud Functions...',
		"\u001b[32m✔  functions:\u001b[39m Loaded functions definitions from source: api, onUserCreate, nightlyReport.",
		"\u001b[32m✔  functions[europe-west1-api]:\u001b[39m http function initialized (http://127.0.0.1:5001/demo/europe-west1/api).",
		"✔  All emulators ready! It is now safe to connect your app.",
		"",
	].join("\n");
	expect(stepsOf(output)).toEqual([
		"starting emulators: auth, functions, firestore",
		"loading functions",
		"functions loaded: 3",
	]);
});

it("reports a discovery that failed, and a bundle with no functions", () => {
	const output = [
		"⬢  functions: Failed to load function definition from source: FirebaseError: User code failed to load. Cannot determine backend specification",
		"✔  functions: Loaded functions definitions from source: .",
		"⚠  functions: Failed to reload triggers: ENOENT: index.js",
		"",
	].join("\n");
	expect(stepsOf(output)).toEqual([
		"functions failed to load (see buncargo logs firebase) (failed)",
		"functions loaded: 0",
		"functions failed to reload: ENOENT: index.js (failed)",
	]);
});
