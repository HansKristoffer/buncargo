/**
 * Idempotent Pub/Sub topic provisioning against the Firebase Pub/Sub emulator.
 */

import { anySignal, getErrorMessage, pMap } from "hanzio";
import { urlHost } from "./emulators";

/** Per-request timeout when provisioning topics against the local Pub/Sub emulator. */
const TOPIC_REQUEST_TIMEOUT_MS = 15_000;
/** Max concurrent topic PUTs against the local Pub/Sub emulator. */
const TOPIC_CONCURRENCY = 32;

export interface EnsurePubsubTopicsInput {
	readonly host: string;
	readonly port: number;
	readonly projectId: string;
	readonly topics: readonly string[];
	readonly signal?: AbortSignal;
	readonly fetchImpl?: typeof fetch;
}

/**
 * Create every topic in `topics` on the Pub/Sub emulator via its REST API.
 * HTTP 200, 201 and 409 (`ALREADY_EXISTS`) all succeed idempotently.
 */
export async function ensurePubsubTopics(
	input: EnsurePubsubTopicsInput,
): Promise<void> {
	const unique = new Set(input.topics.map((t) => t.trim()).filter(Boolean));
	const doFetch = input.fetchImpl ?? fetch;
	const host = urlHost(input.host);
	const baseUrl = `http://${host}:${input.port}/v1/projects/${encodeURIComponent(input.projectId)}/topics`;

	const provisionOne = async (topic: string): Promise<void> => {
		input.signal?.throwIfAborted();
		let response: Response;
		try {
			response = await doFetch(`${baseUrl}/${encodeURIComponent(topic)}`, {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: "{}",
				signal: anySignal(
					input.signal,
					AbortSignal.timeout(TOPIC_REQUEST_TIMEOUT_MS),
				),
			});
		} catch (error) {
			input.signal?.throwIfAborted();
			throw new Error(
				`Could not create Pub/Sub topic "${topic}" on emulator ${host}:${input.port}: ${getErrorMessage(error)}`,
			);
		}

		if (![200, 201, 409].includes(response.status)) {
			const body = await response.text().catch(() => "");
			throw new Error(
				`Pub/Sub emulator rejected topic "${topic}" with HTTP ${response.status}${body ? `: ${body.trim()}` : ""}`,
			);
		}
	};

	await pMap(unique, provisionOne, { concurrency: TOPIC_CONCURRENCY });
}
