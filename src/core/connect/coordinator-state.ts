import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { isString } from "hanzio";
import { arrayOf, type Guarded, object } from "../json-shape";
import { matchesProcessIdentity } from "../process-identity";
import { readJsonDocument, writeJsonDocument } from "../registry-file";
import { stateFilePath } from "../state-paths";
import { record } from "./protocol";

/** How old a heartbeat may be before the coordinator no longer counts as ready. */
const COORDINATOR_MAX_AGE_MS = 10000;

export interface CoordinatorState {
	pid: number;
	identity: string;
	bundle: string;
	updatedAt: number;
	ready: boolean;
	connection: { port: number; token: string };
	cli: { program: string; script?: string };
}

export const coordinatorStatePath = () =>
	stateFilePath("connect-coordinator.json");

export const intentsPath = () => stateFilePath("connect-intents");

const isSharingIntent = object({
	sessionId: isString,
	tokens: arrayOf(isString),
	name: isString,
	origin: isString,
	credential: isString,
});

/** What a run that shares asks the coordinator to publish (`dev-connect.ts` writes it). */
export type SharingIntent = Guarded<typeof isSharingIntent>;

/** Every registered intent with its file; a file that is not one is skipped. */
export async function readIntents(): Promise<
	{ path: string; intent: SharingIntent }[]
> {
	const directory = intentsPath();
	const files = await readdir(directory).catch(() => []);
	const read = await Promise.all(
		files
			.filter((file) => file.endsWith(".json"))
			.map(async (file) => {
				const path = join(directory, file);
				const intent = await readJsonDocument(path, (value) =>
					isSharingIntent(value) ? value : undefined,
				);
				return intent && { path, intent };
			}),
	);
	return read.filter((entry) => entry !== undefined);
}

export async function readCoordinatorState(
	liveOnly = true,
): Promise<CoordinatorState | undefined> {
	const state = await readJsonDocument(coordinatorStatePath(), (value) => {
		const state = record(value);
		if (
			typeof state.pid !== "number" ||
			!Number.isInteger(state.pid) ||
			state.pid <= 0 ||
			typeof state.identity !== "string" ||
			typeof state.bundle !== "string" ||
			typeof state.updatedAt !== "number" ||
			!Number.isFinite(state.updatedAt) ||
			typeof state.ready !== "boolean"
		) {
			return;
		}
		const cli = record(state.cli);
		if (
			typeof cli.program !== "string" ||
			(cli.script !== undefined && typeof cli.script !== "string")
		) {
			return;
		}
		const connection = record(state.connection);
		if (
			!Number.isInteger(connection.port) ||
			typeof connection.token !== "string"
		) {
			return;
		}

		return state as unknown as CoordinatorState;
	});
	if (!state) return undefined;

	const isLive = matchesProcessIdentity(state.pid, state.identity);
	return !liveOnly || isLive ? state : undefined;
}

export const writeCoordinatorState = (state: CoordinatorState) =>
	writeJsonDocument(coordinatorStatePath(), state);

/** Readiness requires a fresh heartbeat from the same live process, not just a saved ready flag. */
export function isCoordinatorReady(
	state: CoordinatorState | undefined,
	now = Date.now(),
): boolean {
	return (
		!!state &&
		state.ready &&
		Math.abs(now - state.updatedAt) < COORDINATOR_MAX_AGE_MS &&
		matchesProcessIdentity(state.pid, state.identity)
	);
}
