import { isOneOf, typedSwitch } from "hanzio";
import { isScopeList } from "../../core/secrets/scope";
import { findCycle } from "../../planning";
import type { AnyDevConfig } from "../../types";
import type { ValidationContext } from "./context";

/**
 * The binds every way buncargo reaches an app still dials: IPv4 loopback,
 * which the named-host daemon and Tailscale Serve forward to, or a wildcard.
 * A LAN address or `::1` alone would break a named URL without a word.
 */
const LISTEN_HOSTS = ["127.0.0.1", "0.0.0.0", "::"] as const;
const LISTEN_HOST_CHOICES = '"127.0.0.1", "0.0.0.0" or "::"';

/**
 * Keys the TUI keeps for itself, besides arrows, Enter and Esc (`run-tui.ts`).
 * A declared action may not use one.
 */
const BUILT_IN_KEYS = ["o", "e", "r", "l", "q", "j", "k"] as const;

export function validateApps(
	config: AnyDevConfig,
	context: ValidationContext,
): void {
	const { errors, claimName, claimPort } = context;
	const captureOwners = new Map<string, string>();
	for (const [name, app] of Object.entries(config.apps ?? {})) {
		claimName(name, `apps.${name}`);
		typedSwitch(
			app.kind ?? "server",
			{
				worker: () => {
					for (const field of [
						"port",
						"host",
						"extraPorts",
						"expose",
						"healthEndpoint",
						"warmTiming",
						"warmSlot",
						"overlay",
					] as const)
						if (app[field] !== undefined)
							errors.push(`Worker "${name}" cannot set ${field}`);
					// No devCommand at all is reported below, as for any app.
					if (app.devCommand === false)
						errors.push(`Worker "${name}" requires a devCommand`);
				},
				server: () => {
					claimPort(app.port, `apps.${name}.port`);
					if (app.host !== undefined && !isOneOf(LISTEN_HOSTS, app.host))
						errors.push(
							`apps.${name}.host must be ${LISTEN_HOST_CHOICES}: named URLs reach an app only on IPv4 loopback or a wildcard bind`,
						);
					if (app.extraPorts !== undefined && !Array.isArray(app.extraPorts))
						errors.push(`apps.${name}.extraPorts must be an array of ports`);
					else
						for (const [index, port] of (app.extraPorts ?? []).entries())
							claimPort(port, `apps.${name}.extraPorts[${index}]`);
				},
			},
			() => {
				errors.push(`App "${name}" has an invalid kind`);
			},
		);

		if (config.secrets !== false && app.secrets) {
			const defaultProjectId = isScopeList(config.secrets)
				? config.secrets[0]?.projectId
				: config.secrets?.projectId;
			const list = isScopeList(app.secrets) ? app.secrets : [app.secrets];
			const inheritedProjectId = list[0]?.projectId ?? defaultProjectId;
			const missingProjectId = list.some(
				(entry) => !(entry.projectId ?? inheritedProjectId),
			);
			if (missingProjectId) {
				errors.push(
					`App "${name}" sets secrets without a projectId. Set apps.${name}.secrets.projectId, or secrets.projectId for every app.`,
				);
			}
		}

		if (app.devCommand !== false && !app.devCommand) {
			errors.push(`App "${name}" must have a devCommand`);
		}

		for (const serviceName of app.requiredServices ?? []) {
			if (!config.services?.[serviceName]) {
				errors.push(`App "${name}" requires unknown service "${serviceName}"`);
			}
		}

		for (const dependencyName of app.requiredApps ?? []) {
			if (!config.apps?.[dependencyName]) {
				errors.push(`App "${name}" requires unknown app "${dependencyName}"`);
			}
		}

		for (const dependencyName of app.startAfter ?? []) {
			if (!config.apps?.[dependencyName]) {
				errors.push(
					`App "${name}" starts after unknown app "${dependencyName}"`,
				);
			}
		}

		if (app.prebuild !== undefined && !app.prebuild.trim()) {
			errors.push(`App "${name}" has an empty prebuild command`);
		}

		for (const [captureName, capture] of Object.entries(app.captures ?? {})) {
			if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(captureName)) {
				errors.push(
					`apps.${name}.captures.${captureName} must be an identifier (it is read as captured.${captureName})`,
				);
			}
			const owner = captureOwners.get(captureName);
			if (owner && owner !== name) {
				errors.push(
					`Capture "${captureName}" is declared by both ${owner} and ${name}`,
				);
			}
			captureOwners.set(captureName, name);
			if (capture.as === "publicUrl" && app.expose) {
				errors.push(
					`apps.${name} captures its public URL and sets expose: a tunnel would overwrite it`,
				);
			}
		}

		const keys = new Set<string>();
		const actions = Array.isArray(app.actions) ? app.actions : [];
		for (const [index, action] of actions.entries()) {
			const at = `apps.${name}.actions[${index}]`;
			if (typeof action.key !== "string" || [...action.key].length !== 1) {
				errors.push(`${at}.key must be one character`);
			} else if (isOneOf(BUILT_IN_KEYS, action.key)) {
				errors.push(
					`${at}.key "${action.key}" is one of buncargo's own keys (${BUILT_IN_KEYS.join(" ")})`,
				);
			} else if (keys.has(action.key)) {
				errors.push(`${at}.key "${action.key}" is declared twice`);
			}
			if (typeof action.key === "string") keys.add(action.key);
			if (typeof action.label !== "string" || !action.label.trim())
				errors.push(`${at}.label must be a nonempty string`);
			if (!app.captures?.[action.open])
				errors.push(
					`${at}.open "${String(action.open)}" is not one of apps.${name}.captures`,
				);
		}

		if (
			app.warm?.length &&
			(app.port === undefined || app.devCommand === false)
		)
			errors.push(
				`apps.${name}.warm needs an app with a port and a devCommand to request`,
			);

		for (const trigger of app.restartOn ?? []) {
			const isLocalTrigger = /^(captured|publicUrls)\.[A-Za-z0-9_-]+$/.test(
				trigger,
			);
			const isLinkTrigger = /^links\.[A-Za-z0-9][A-Za-z0-9._-]*$/.test(trigger);
			if (!isLocalTrigger && !isLinkTrigger) {
				errors.push(
					`apps.${name}.restartOn "${trigger}" must be captured.<name>, publicUrls.<app>, or links.<alias>`,
				);
			} else if (isLinkTrigger) {
				const alias = trigger.slice("links.".length);
				if (!config.links?.[alias]) {
					errors.push(
						`apps.${name}.restartOn "${trigger}" references unknown link "${alias}"`,
					);
				}
			}
		}
	}

	if (config.apps) {
		// A requiredApps cycle cannot select; a startAfter cycle deadlocks, every
		// app in it waiting for another to be healthy.
		for (const field of ["requiredApps", "startAfter"] as const) {
			const cycle = findCycle(config.apps, (app) => app[field]);
			if (cycle) errors.push(`Circular ${field} dependency: ${cycle}`);
		}

		const keyOwners = new Map<string, string>();
		for (const [name, app] of Object.entries(config.apps))
			for (const action of Array.isArray(app.actions) ? app.actions : []) {
				const owner = keyOwners.get(action.key);
				if (owner && owner !== name)
					errors.push(
						`Action key "${action.key}" is declared by both ${owner} and ${name}`,
					);
				keyOwners.set(action.key, name);
			}

		const interactiveApps = Object.entries(config.apps)
			.filter(([, app]) => app.interactive)
			.map(([name]) => name);
		if (interactiveApps.length > 1) {
			errors.push(
				`Only one app may set interactive: true. Found: ${interactiveApps.join(", ")}`,
			);
		}
	}
}
