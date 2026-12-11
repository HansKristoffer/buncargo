import type { OpenSimulatorInput } from "./simulator-plan";

export {
	describeExpoApp,
	type ExpoAppIdentity,
	isExpoApp,
} from "./app-identity";
export {
	type ExpoIntegration,
	type ExpoIntegrationOptions,
	expo,
} from "./integration";
export {
	chooseLaunchUrl,
	pickSourceDevice,
	simulatorDeviceName,
} from "./simulator-plan";

/** Boot this checkout's simulator, cloning it first if needed, and open the app on Metro. */
export async function openExpoSimulator(
	input: OpenSimulatorInput,
): Promise<{ url: string; device: string }> {
	const { openExpoSimulator: open } = await import("./simulator");
	return open(input);
}
