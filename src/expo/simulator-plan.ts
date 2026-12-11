import { must } from "hanzio";
import type { ExpoAppIdentity } from "./app-identity";

const EXPO_GO_BUNDLE_ID = "host.exp.Exponent";

export interface SimulatorDevice {
	udid: string;
	name: string;
	state: string;
	deviceTypeIdentifier: string;
}

export interface OpenSimulatorInput {
	/** `<projectPrefix>/<worktree|main>`, the checkout's half of the device name. */
	label: string;
	port: number;
	expo: ExpoAppIdentity;
	log?: (message: string) => void;
}

/** Which app on the device gets the deep link. */
export function chooseLaunchUrl(input: {
	port: number;
	expo: ExpoAppIdentity;
	installed: ReadonlySet<string>;
}): string | undefined {
	const { port, expo, installed } = input;
	const metro = `http://127.0.0.1:${port}`;
	const devClient = expo.scheme
		? `${expo.scheme}://expo-development-client/?url=${encodeURIComponent(metro)}`
		: undefined;
	if (expo.bundleId && installed.has(expo.bundleId)) return devClient;
	if (installed.has(EXPO_GO_BUNDLE_ID)) return `exp://127.0.0.1:${port}`;
	// No app.json to name the build: trust the configured scheme.
	if (!expo.bundleId) return devClient;
	return undefined;
}

/** `<project>/<worktree> · iPhone 16 Pro`: the title Simulator.app shows. */
export function simulatorDeviceName(label: string, source: string): string {
	return `${label} · ${source.split(" · ").pop() ?? source}`;
}

export function pickSourceDevice(
	devices: SimulatorDevice[],
	input: { simulator?: string; lastUsed?: string },
): SimulatorDevice {
	if (input.simulator) {
		const named = devices.find((device) => device.name === input.simulator);
		if (!named) {
			throw new Error(
				`No simulator named "${input.simulator}". Run \`xcrun simctl list devices available\` to see them.`,
			);
		}
		return named;
	}

	const lastUsed = devices.find((device) => device.udid === input.lastUsed);
	const fallback =
		lastUsed ??
		devices.find((device) => device.deviceTypeIdentifier.includes("iPhone"));
	return must(fallback, "No iOS simulator is available.");
}
