import { pollUntil } from "../core/deadline";
import { runSync } from "../core/process/exec";
import { isTcpPortOpen } from "../core/tcp-probe";

/**
 * Expo apps, and the iOS simulator that shows one per checkout.
 *
 * Expo Go and a development build are shells: the JavaScript comes from
 * whichever Metro a deep link names. Two worktrees are therefore two Metro
 * ports plus two simulator devices, one per worktree, each opened on its own
 * `exp://127.0.0.1:<port>`. A device is created by cloning the one the user
 * already works in, so the development build installed there comes along;
 * the name records which checkout it belongs to, so the next `sim` finds it.
 *
 * The launch URL mirrors Expo CLI's own choice: the development build when it
 * is installed on the device, else Expo Go. `simctl openurl` exits 0 for a
 * scheme nothing handles, so this is decided from `simctl listapps` rather
 * than from the exit code.
 */

import {
	chooseLaunchUrl,
	type OpenSimulatorInput,
	pickSourceDevice,
	type SimulatorDevice,
	simulatorDeviceName,
} from "./simulator-plan";

const METRO_WAIT_MS = 60_000;

function simctl(args: string[]): string {
	const result = runSync(["xcrun", "simctl", ...args]);
	if (result.exitCode !== 0) {
		const detail = result.stderr.trim() || `exit ${result.exitCode}`;
		throw new Error(`\`xcrun simctl ${args.join(" ")}\` failed: ${detail}`);
	}
	return result.stdout;
}

function listDevices(): SimulatorDevice[] {
	const parsed = JSON.parse(simctl(["list", "devices", "available", "-j"])) as {
		devices: Record<string, SimulatorDevice[]>;
	};
	return Object.values(parsed.devices).flat();
}

/** The device Simulator.app last showed, which is where the development build tends to live. */
function lastUsedDeviceUdid(): string | undefined {
	const result = runSync([
		"defaults",
		"read",
		"com.apple.iphonesimulator",
		"CurrentDeviceUDID",
	]);
	return result.exitCode === 0 ? result.stdout.trim() : undefined;
}

function installedApps(udid: string): Set<string> {
	const matches = simctl(["listapps", udid]).matchAll(
		/CFBundleIdentifier = "([^"]+)"/g,
	);
	return new Set(Array.from(matches, (match) => match[1]));
}

/** Boot this checkout's simulator, cloning it first if needed, and open the app on Metro. */
export async function openExpoSimulator(
	input: OpenSimulatorInput,
): Promise<{ url: string; device: string }> {
	const log = input.log ?? (() => {});
	const devices = listDevices();
	const source = pickSourceDevice(devices, {
		simulator: input.expo.simulator,
		lastUsed: lastUsedDeviceUdid(),
	});
	const name = simulatorDeviceName(input.label, source.name);

	let device = devices.find((entry) => entry.name === name);
	if (!device) {
		log(`Cloning "${source.name}" as "${name}"`);
		const udid = simctl(["clone", source.udid, name]).trim();
		device = { ...source, udid, name, state: "Shutdown" };
	}

	if (device.state !== "Booted") log(`Booting "${name}"`);

	// `-b` boots when needed and returns once the device is usable.
	simctl(["bootstatus", device.udid, "-b"]);
	const opened = runSync([
		"open",
		"-a",
		"Simulator",
		"--args",
		"-CurrentDeviceUDID",
		device.udid,
	]);
	if (opened.exitCode !== 0) {
		const detail = opened.stderr.trim() || `exit ${opened.exitCode}`;
		throw new Error(`Could not open Simulator.app: ${detail}`);
	}

	if (!(await isTcpPortOpen(input.port))) {
		log(`Waiting for Metro on :${input.port}`);
		const open = await pollUntil(() => isTcpPortOpen(input.port), {
			timeoutMs: METRO_WAIT_MS,
			intervalMs: 500,
		});
		if (!open) {
			throw new Error(`Metro did not start listening on :${input.port}.`);
		}
	}

	const url = chooseLaunchUrl({
		port: input.port,
		expo: input.expo,
		installed: installedApps(device.udid),
	});

	if (!url) {
		throw new Error(
			`Neither Expo Go nor the development build${input.expo.bundleId ? ` (${input.expo.bundleId})` : ""} is installed on "${name}".\n` +
				`   Install one: press shift+i in the Expo terminal and pick "${name}", or run \`npx expo run:ios --device "${name}"\`.`,
		);
	}

	simctl(["openurl", device.udid, url]);
	return { url, device: name };
}
