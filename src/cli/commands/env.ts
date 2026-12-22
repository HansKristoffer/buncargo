import { getAtPath, mapValues } from "hanzio";
import { readEnvOverrides } from "../../core/env-overrides";
import { internalsOf } from "../../environment/internals";
import { BASE_EXITS, defineCommand, defineGroup } from "../command-spec";
import { CliError } from "../errors";
import type { EnvJson } from "../json-documents";
import * as log from "../log";
import { envSetCommand, envUnsetCommand } from "./env-set";
import { loadLiveEnv } from "./load-env";

/** The value at a dot path. Empty segments are skipped: `.ports.api` is `ports.api`. */
export function getEnvDotPath(snapshot: object, path: string): unknown {
	return getAtPath(snapshot, path.split(".").filter(Boolean));
}

/** `export NAME='value'` lines a shell can `eval`, quoted so nothing expands. */
export function formatEnvExports(vars: Record<string, string>): string {
	return Object.entries(vars)
		.map(
			([name, value]) => `export ${name}='${value.replaceAll("'", "'\\''")}'`,
		)
		.join("\n");
}

export function formatEnvDotValue(value: unknown): string {
	return typeof value === "string" ? value : JSON.stringify(value);
}

async function readEnvJson(profile?: string): Promise<EnvJson> {
	const env = await loadLiveEnv(profile);
	// Resolved on each read, so read once.
	const liveLinks = env.links;
	const configuredLinks = internalsOf(env).config.links ?? {};
	return {
		projectName: env.projectName,
		ports: env.ports,
		urls: env.urls,
		loopbackUrls: env.loopbackUrls,
		portOffset: env.portOffset,
		portOffsetProvenance: env.portOffsetProvenance,
		isWorktree: env.isWorktree,
		localIp: env.localIp,
		root: env.root,
		captured: env.captured,
		links: mapValues(configuredLinks, (_, name) => liveLinks[name] ?? null),
		details: env.details(),
		hosts: env.hosts
			? {
					active: env.hosts.active,
					mode: env.hosts.mode,
					tld: env.hosts.tld,
					plan: env.hosts.plan,
					tailscaleUrls: env.hosts.tailscaleUrls,
				}
			: null,
		// What `exec`, tasks and the apps are given (without their secrets),
		// so `DATABASE_URL` can be read rather than reassembled from ports.
		vars: env.buildEnvVars(),
		// `buncargo env set` keys, already applied to `vars`.
		overrides: Object.keys(readEnvOverrides(env.root)),
	};
}

const envShowCommand = defineCommand({
	spec: {
		name: "env",
		summary: "Print environment info as JSON, including injected vars",
		flags: {
			get: {
				kind: "string",
				value: "<path>",
				description:
					"Print one value: a dot path (ports.api, urls.web) or a variable (DATABASE_URL)",
			},
			export: {
				kind: "boolean",
				description:
					'Injected vars as shell exports: eval "$(buncargo env --export)"',
			},
			profile: {
				kind: "string",
				value: "<name>",
				description:
					"Apply a profile's env overrides (default: the active run's profile, or default)",
			},
		},
	},
	exits: BASE_EXITS,
	json: "EnvJson",
	run: async ({ values }) => {
		if (values.get !== undefined && values.export) {
			throw new CliError("Choose either --get or --export, not both.");
		}

		const snapshot = await readEnvJson(values.profile);
		if (values.export) {
			log.line(formatEnvExports(snapshot.vars));
			return 0;
		}

		const path = values.get;
		if (path !== undefined) {
			// A bare variable name (`--get DATABASE_URL`) reads from `vars`.
			const value =
				getEnvDotPath(snapshot, path) ??
				(path.includes(".") ? undefined : snapshot.vars[path]);
			if (value === undefined) throw new CliError(`Unknown env path: ${path}`);

			log.line(formatEnvDotValue(value));
			return 0;
		}

		log.line(JSON.stringify(snapshot, null, 2));
		return 0;
	},
});

export const envCommand = defineGroup({
	spec: {
		name: "env",
		usage: "env [options] | env set|unset",
		summary: "Print environment info as JSON, or override a variable",
	},
	subcommands: { set: envSetCommand, unset: envUnsetCommand },
	fallback: envShowCommand,
});
