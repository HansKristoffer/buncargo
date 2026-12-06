import { createHash } from "node:crypto";
import { isRecord, must } from "hanzio";
import type {
	ComposeDocument,
	DockerComposeNode,
	DockerComposeServiceRaw,
} from "../types";

/**
 * Compose's own `${VAR}` substitution, and the fingerprint built on top of it.
 *
 * This is compose semantics, not one backend's: `docker compose` interpolates
 * the file before running it and the generated model depends on that, while the
 * Apple backend has to do the substitution itself. Both read the same rules
 * from here so they cannot disagree about what a service definition means.
 */

/**
 * The labels buncargo puts on every service container it creates, on both
 * runtimes, and reads back to find a project's containers.
 */
export const BUNCARGO_LABELS = {
	project: "buncargo.project",
	/** The checkout that created it. */
	root: "buncargo.root",
	worktree: "buncargo.worktree",
	/** The Compose service name. */
	service: "buncargo.service",
	/** Per-service identity, independent of the selected app/service subset. */
	serviceHash: "buncargo.service-hash",
} as const;

export const SERVICE_HASH_LABEL = BUNCARGO_LABELS.serviceHash;

/**
 * One match per `$` form: `$$`, `${VAR}` with an optional `:-`, `-`, `:?` or `?`
 * operator and argument, and a bare `$VAR`.
 */
const INTERPOLATION_PATTERN =
	/\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-?])([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;

/**
 * Apply compose's `${VAR}` substitution forms.
 *
 * `docker compose` interpolates the file before running it, and the generated
 * model relies on that: port bindings are written as `${POSTGRES_PORT:-5432}`.
 * Apple's CLI does no substitution, so leaving it out would publish a literal
 * `${POSTGRES_PORT:-5432}` and fail on every preset.
 *
 * The colon is the difference between "unset or empty" and "unset only", and
 * compose treats the two apart: `${VAR:-d}` replaces an empty value, `${VAR-d}`
 * keeps it. Collapsing them would silently substitute a default over a variable
 * the user deliberately set to empty.
 */
export function interpolate(
	value: string,
	env: Record<string, string>,
): string {
	return value.replace(
		INTERPOLATION_PATTERN,
		(
			match,
			braced: string | undefined,
			operator: string | undefined,
			argument: string | undefined,
			bare: string | undefined,
		) => {
			if (match === "$$") return "$";
			// Compose substitutes an unset bare `$VAR` with the empty string.
			if (bare !== undefined) return env[bare] ?? "";

			const name = braced as string;
			const found = env[name];
			if (operator === undefined) return found ?? "";

			const colon = operator.startsWith(":");
			const missing = colon
				? found === undefined || found === ""
				: found === undefined;

			if (operator.endsWith("?")) {
				if (missing) {
					const state = found === undefined ? "not set" : "empty";
					const reason = argument ? `: ${argument}` : "";
					throw new Error(`Required variable ${name} is ${state}${reason}`);
				}

				return found as string;
			}

			// A default is interpolated too; `$$` is the only `$` form one may
			// hold here (see `readInterpolation`).
			const fallback = (argument ?? "").replaceAll("$$", () => "$");
			return missing ? fallback : (found as string);
		},
	);
}

/** Interpolate every string in a compose node, the way the YAML path does. */
export function interpolateNode(
	node: DockerComposeNode,
	env: Record<string, string>,
): DockerComposeNode {
	if (typeof node === "string") return interpolate(node, env);
	if (Array.isArray(node)) {
		return node.map((entry) => interpolateNode(entry, env));
	}
	if (typeof node === "object" && node !== null) {
		const result: Record<string, DockerComposeNode> = {};
		for (const [key, value] of Object.entries(node)) {
			if (value === undefined) continue;
			result[key] = interpolateNode(value, env);
		}

		return result;
	}

	return node;
}

function stableStringify(value: unknown): string {
	if (Array.isArray(value)) {
		return `[${value.map(stableStringify).join(",")}]`;
	}
	if (typeof value === "object" && value !== null) {
		const record = value as Record<string, unknown>;
		return `{${Object.keys(record)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
			.join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

/** Compose's list-form labels (`key=value`) as the map form. */
export function normalizeComposeLabels(
	labels: DockerComposeServiceRaw["labels"],
): Record<string, DockerComposeNode | undefined> {
	if (Array.isArray(labels)) {
		return Object.fromEntries(
			labels.map((entry) => {
				const text = String(entry);
				const at = text.indexOf("=");
				return at < 0 ? [text, ""] : [text.slice(0, at), text.slice(at + 1)];
			}),
		);
	}

	return isRecord(labels) ? labels : {};
}

function withoutHashLabels(
	service: DockerComposeServiceRaw,
	preserveSyntax = false,
): DockerComposeServiceRaw {
	const { labels, ...rest } = service;

	if (preserveSyntax && Array.isArray(labels)) {
		return {
			...rest,
			labels: labels.filter(
				(entry) => String(entry).split("=")[0] !== SERVICE_HASH_LABEL,
			),
		};
	}

	const userLabels = Object.fromEntries(
		Object.entries(normalizeComposeLabels(labels)).filter(
			([key]) => key !== SERVICE_HASH_LABEL,
		),
	);

	return {
		...rest,
		...(Object.keys(userLabels).length ? { labels: userLabels } : {}),
	};
}

/**
 * Fingerprint the parts of a service that cannot change on a running container.
 *
 * Recorded as a label so a later run can tell "this container is mine and
 * still matches" from "the config changed underneath it", and recreate only in
 * the second case. Buncargo's own hash label is excluded so the hash never
 * covers itself; user labels stay part of the definition.
 */
export function configHashFor(service: DockerComposeServiceRaw): string {
	return createHash("sha256")
		.update(stableStringify(withoutHashLabels(service)))
		.digest("hex")
		.slice(0, 16);
}

/** The short-syntax source of a volume mount, or of a long-syntax one. */
function mountSource(mount: unknown): string | undefined {
	if (typeof mount === "string") return mount.split(":")[0];
	if (isRecord(mount) && typeof mount.source === "string") return mount.source;

	return undefined;
}

export function serviceHashEnv(name: string): string {
	const hash = createHash("sha256").update(name).digest("hex").slice(0, 16);

	return `BUNCARGO_SERVICE_HASH_${hash.toUpperCase()}`;
}

export function serviceFingerprint(
	model: ComposeDocument,
	name: string,
	env: Record<string, string>,
): string {
	const service = must(
		model.services?.[name],
		`Service ${name} is missing from the Compose model`,
	);
	const interpolated = interpolateNode(
		service as DockerComposeNode,
		env,
	) as DockerComposeServiceRaw;

	const volumes: Record<string, unknown> = {};
	for (const mount of interpolated.volumes ?? []) {
		const source = mountSource(mount);
		if (source === undefined || !model.volumes?.[source]) continue;

		volumes[source] = interpolateNode(
			model.volumes[source] as DockerComposeNode,
			env,
		);
	}

	return createHash("sha256")
		.update(stableStringify({ service: configHashFor(interpolated), volumes }))
		.digest("hex")
		.slice(0, 16);
}

/** External build/config inputs are deliberately reconciled on every invocation. */
export function canProveServiceUnchanged(
	service: DockerComposeServiceRaw,
): boolean {
	const externalInputs = [
		"build",
		"env_file",
		"extends",
		"configs",
		"secrets",
		"label_file",
	];
	if (externalInputs.some((key) => service[key] !== undefined)) return false;

	// An explicit refresh policy is work the backend must perform even when
	// the generated definition did not change. Latest/default tags also use it.
	const refreshesImage =
		service.pull_policy !== undefined &&
		!["never", "missing", "if_not_present"].includes(
			String(service.pull_policy),
		);
	if (refreshesImage) return false;

	const image = service.image;
	if (image && !image.includes("@") && service.pull_policy !== "never") {
		const basename = image.slice(image.lastIndexOf("/") + 1);
		if (!basename.includes(":") || basename.endsWith(":latest")) return false;
	}

	return true;
}

/** A warm shortcut needs complete inputs and interpolation syntax we understand. */
export function canProveServiceInputs(
	model: ComposeDocument,
	name: string,
	env: Record<string, string>,
): boolean {
	const service = model.services[name];
	if (!service || !canProveServiceUnchanged(service)) return false;

	const nodes: unknown[] = [withoutHashLabels(service, true)];
	// Top-level volume settings can themselves reference Compose's implicit .env.
	for (const mount of service.volumes ?? []) {
		const rawSource = mountSource(mount);
		if (rawSource === undefined) continue;

		const source = interpolate(rawSource, env);
		if (model.volumes?.[source]) nodes.push(model.volumes[source]);
	}

	const known = (variable: string) => env[variable] !== undefined;
	return nodes.flatMap(stringsIn).every((value) => {
		const { variables, understood } = readInterpolation(value);
		return understood && variables.every(known);
	});
}

/** Every string in a compose node, at any depth. */
function stringsIn(node: unknown): string[] {
	if (typeof node === "string") return [node];
	if (Array.isArray(node)) return node.flatMap(stringsIn);
	if (isRecord(node)) return Object.values(node).flatMap(stringsIn);
	return [];
}

/**
 * The variables a string names, and whether {@link interpolate} reads every
 * `$` in it the way Compose does. Compose's other operators (`${VAR:+x}`) and
 * a default that itself holds a `$` are left for Compose alone.
 */
function readInterpolation(value: string): {
	variables: string[];
	understood: boolean;
} {
	const variables: string[] = [];
	let understood = true;

	const remainder = value.replace(
		INTERPOLATION_PATTERN,
		(
			match,
			braced: string | undefined,
			_operator: string | undefined,
			argument: string | undefined,
			bare: string | undefined,
		) => {
			if (match === "$$") return "";
			const variable = braced ?? bare;
			if (variable) variables.push(variable);
			if (argument?.replaceAll("$$", "").includes("$")) understood = false;
			return "";
		},
	);

	return { variables, understood: understood && !remainder.includes("$") };
}

/**
 * The first string in a compose node that {@link interpolate} cannot
 * translate, for a backend that has no Compose to hand it to.
 */
export function findUninterpolable(node: unknown): string | undefined {
	return stringsIn(node).find((value) => !readInterpolation(value).understood);
}
