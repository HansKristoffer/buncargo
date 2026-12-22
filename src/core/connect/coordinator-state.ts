import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { isBoolean, isString } from "hanzio";
import {
	arrayOf,
	type Guarded,
	isFiniteNumber,
	isPort,
	isPositiveInteger,
	object,
	optional,
} from "../json-shape";
import { matchesProcessIdentity } from "../process-identity";
import { readJsonDocument, writeJsonDocument } from "../registry-file";
import { stateFilePath } from "../state-paths";

/** How old a heartbeat may be before the coordinator no longer counts as ready. */
const COORDINATOR_MAX_AGE_MS = 10000;

const isCoordinatorState = object({
	pid: isPositiveInteger,
	identity: isString,
	bundle: isString,
	updatedAt: isFiniteNumber,
	ready: isBoolean,
	connection: object({ port: isPort, token: isString }),
	/** What BuncargoBar runs to reach this machine's connections. */
	cli: object({ program: isString, script: optional(isString) }),
});

export type CoordinatorState = Guarded<typeof isCoordinatorState>;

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
				const intent = await readJsonDocument(path, isSharingIntent);
				return intent && { path, intent };
			}),
	);
	return read.filter((entry) => entry !== undefined);
}

export function readCoordinatorState(): Promise<CoordinatorState | undefined> {
	return readJsonDocument(coordinatorStatePath(), isCoordinatorState);
}

/** The recorded coordinator, while that very process still runs. */
export async function readLiveCoordinator(): Promise<
	CoordinatorState | undefined
> {
	const state = await readCoordinatorState();
	return state && matchesProcessIdentity(state.pid, state.identity)
		? state
		: undefined;
}

export const writeCoordinatorState = (state: CoordinatorState) =>
	writeJsonDocument(coordinatorStatePath(), state);

/** Readiness requires a fresh heartbeat from the same live process, not just a saved ready flag. */
export function isCoordinatorReady(state: CoordinatorState): boolean {
	return (
		state.ready &&
		Math.abs(Date.now() - state.updatedAt) < COORDINATOR_MAX_AGE_MS &&
		matchesProcessIdentity(state.pid, state.identity)
	);
}
