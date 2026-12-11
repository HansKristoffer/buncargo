import { envName } from "../../core/ports";
import {
	APP_KEYS,
	CAPTURE_KEYS,
	keysChecked,
	OVERLAY_KEYS,
	RENAMED_KEYS,
	SERVICE_KEYS,
	WATCH_KEYS,
} from "./key-tables";
import type { ShapeChecks } from "./shape-checks";

/**
 * Two keys that spell one env name would write each other's `<NAME>_PORT` and
 * `<NAME>_URL`: `my-db` and `my_db` are both `MY_DB`. A key used twice as is
 * is the namespace check's to report, so only differing keys count here.
 */
function sharedEnvNames(value: Record<string, unknown>): string[] {
	const owners = new Map<string, { keys: Set<string>; paths: string[] }>();
	for (const kind of ["services", "apps"] as const) {
		const entries = value[kind];
		if (typeof entries !== "object" || entries === null) continue;
		for (const key of Object.keys(entries)) {
			const stem = envName(key);
			const owner = owners.get(stem) ?? { keys: new Set(), paths: [] };
			owner.keys.add(key);
			owner.paths.push(`${kind}.${key}`);
			owners.set(stem, owner);
		}
	}
	return [...owners]
		.filter(([, owner]) => owner.keys.size > 1)
		.map(
			([stem, { paths }]) =>
				`${paths.join(" and ")} share the env name ${stem} (${stem}_PORT, ${stem}_URL): rename one of them`,
		);
}

/** Validate an app or task `watch` block (`{ paths, ignore?, debounceMs? }`). */
export function validateWatchShape(
	watch: unknown,
	path: string,
	checks: ShapeChecks,
): void {
	const { errors, record, check, strings, unknownKeys } = checks;
	if (watch === undefined || !record(watch, path)) return;

	const { debounceMs } = watch;
	unknownKeys(watch, path, WATCH_KEYS);
	check(
		watch.paths,
		`${path}.paths`,
		strings(watch.paths) && watch.paths.length > 0,
		"a nonempty array of paths",
	);
	check(
		watch.ignore,
		`${path}.ignore`,
		strings(watch.ignore),
		"an array of globs",
	);
	check(
		debounceMs,
		`${path}.debounceMs`,
		typeof debounceMs === "number" &&
			Number.isInteger(debounceMs) &&
			debounceMs >= 0,
		"a whole number of milliseconds",
	);
	if (watch.paths === undefined) errors.push(`${path}.paths is required`);
}

function isValidOverlayPathPattern(value: unknown): value is string {
	if (typeof value !== "string" || value.length === 0) return false;
	if (value.includes("?") || value.includes("#")) return false;
	if (value === "*" || value === "/*") return true;
	if (!value.startsWith("/")) return false;
	const star = value.indexOf("*");
	return star === -1 || (value.endsWith("/*") && star === value.length - 1);
}

function validateOverlayEntry(
	entry: unknown,
	path: string,
	checks: ShapeChecks,
): void {
	const { errors, record, unknownKeys } = checks;
	if (!record(entry, path)) return;

	unknownKeys(entry, path, OVERLAY_KEYS);
	const validPaths =
		Array.isArray(entry.paths) &&
		entry.paths.length > 0 &&
		entry.paths.every(isValidOverlayPathPattern);
	if (!validPaths) {
		errors.push(
			`${path}.paths must be a nonempty array of pathnames ("*", "/path", or "/prefix/*")`,
		);
	}
	if (typeof entry.script !== "string" || entry.script.trim() === "") {
		errors.push(`${path}.script must be a nonempty path string`);
	}
}

/** Validate an app `overlay` block (`{ paths, script }` or a nonempty array of them). */
function validateOverlayShape(
	overlay: unknown,
	path: string,
	checks: ShapeChecks,
): void {
	if (overlay === undefined) return;
	if (Array.isArray(overlay)) {
		if (overlay.length === 0) {
			checks.errors.push(`${path} must not be an empty array`);
			return;
		}
		for (const [index, entry] of overlay.entries()) {
			validateOverlayEntry(entry, `${path}[${index}]`, checks);
		}
		return;
	}
	validateOverlayEntry(overlay, path, checks);
}

/** The checks only an app takes: commands, watch, captures, actions and the dependency lists. */
function validateAppEntry(
	entry: Record<string, unknown>,
	path: string,
	checks: ShapeChecks,
): void {
	const { errors, object, record, check, strings, fields, secretsScope } =
		checks;
	check(
		entry.devCommand,
		`${path}.devCommand`,
		typeof entry.devCommand === "string" || entry.devCommand === false,
		"a command string or false",
	);
	check(
		entry.healthEndpoint,
		`${path}.healthEndpoint`,
		typeof entry.healthEndpoint === "string" || entry.healthEndpoint === false,
		"a path string or false",
	);
	secretsScope(entry.secrets, `${path}.secrets`);

	validateWatchShape(entry.watch, `${path}.watch`, checks);
	validateOverlayShape(entry.overlay, `${path}.overlay`, checks);

	check(
		entry.readyWhen,
		`${path}.readyWhen`,
		entry.readyWhen instanceof RegExp,
		"a RegExp",
	);
	check(
		entry.milestones,
		`${path}.milestones`,
		Array.isArray(entry.milestones) &&
			entry.milestones.every(
				(milestone) =>
					object(milestone) &&
					milestone.pattern instanceof RegExp &&
					(typeof milestone.text === "string" ||
						typeof milestone.text === "function") &&
					(milestone.failed === undefined ||
						typeof milestone.failed === "boolean"),
			),
		"an array of { pattern: RegExp, text: string | (match) => string, failed?: boolean }",
	);
	check(
		entry.warm,
		`${path}.warm`,
		Array.isArray(entry.warm) &&
			entry.warm.every((item) => {
				if (typeof item === "string") return item.startsWith("/");
				if (!object(item)) return false;
				const keys = Object.keys(item);
				if (keys.some((key) => key !== "path" && key !== "timing")) {
					return false;
				}
				return (
					typeof item.path === "string" &&
					item.path.startsWith("/") &&
					(item.timing === undefined ||
						item.timing === "immediate" ||
						item.timing === "after-seed")
				);
			}),
		'an array of paths starting with "/" or { path, timing?: "immediate" | "after-seed" }',
	);
	check(
		entry.warmTiming,
		`${path}.warmTiming`,
		entry.warmTiming === "immediate" || entry.warmTiming === "after-seed",
		'"immediate" or "after-seed"',
	);
	check(
		entry.stopAgain,
		`${path}.stopAgain`,
		object(entry.stopAgain) &&
			entry.stopAgain.pattern instanceof RegExp &&
			(entry.stopAgain.afterMs === undefined ||
				(typeof entry.stopAgain.afterMs === "number" &&
					Number.isFinite(entry.stopAgain.afterMs) &&
					entry.stopAgain.afterMs >= 0)),
		"{ pattern: RegExp, afterMs?: number of milliseconds }",
	);
	check(
		entry.entryPath,
		`${path}.entryPath`,
		typeof entry.entryPath === "string" && entry.entryPath.startsWith("/"),
		'a path starting with "/"',
	);
	check(
		entry.actions,
		`${path}.actions`,
		Array.isArray(entry.actions) &&
			entry.actions.every((action) => object(action)),
		"an array of { key, label, open }",
	);

	if (
		entry.captures !== undefined &&
		record(entry.captures, `${path}.captures`)
	)
		for (const [name, capture] of Object.entries(entry.captures)) {
			const capturePath = `${path}.captures.${name}`;
			if (!record(capture, capturePath)) continue;
			checks.unknownKeys(capture, capturePath, CAPTURE_KEYS);
			if (!(capture.pattern instanceof RegExp))
				errors.push(`${capturePath}.pattern must be a regular expression`);
			if (!["publicUrl", "value", "event"].includes(String(capture.as)))
				errors.push(
					`${capturePath}.as must be "publicUrl", "value" or "event"`,
				);
			for (const type of ["boolean", "string"] as const)
				fields(
					capture,
					`${capturePath}.`,
					keysChecked(CAPTURE_KEYS, type),
					type,
				);
			check(
				capture.env,
				`${capturePath}.env`,
				typeof capture.env === "string" &&
					/^[A-Za-z_][A-Za-z0-9_]*$/.test(capture.env),
				"an env var name",
			);
		}

	for (const key of [
		"requiredServices",
		"requiredApps",
		"startAfter",
		"restartOn",
	])
		check(
			entry[key],
			`${path}.${key}`,
			strings(entry[key]),
			"an array of nonempty strings",
		);
}

/** The checks only a service takes: its health check, env sources and Docker definition. */
function validateServiceEntry(
	entry: Record<string, unknown>,
	path: string,
	checks: ShapeChecks,
): void {
	const { record, check } = checks;
	check(
		entry.healthCheck,
		`${path}.healthCheck`,
		entry.healthCheck === false ||
			typeof entry.healthCheck === "function" ||
			(typeof entry.healthCheck === "string" &&
				["pg_isready", "redis-cli", "http", "tcp"].includes(entry.healthCheck)),
		"a built-in health check, function, or false",
	);

	if (entry.env !== undefined && record(entry.env, `${path}.env`)) {
		for (const [key, source] of Object.entries(entry.env))
			check(
				source,
				`${path}.env.${key}`,
				typeof source === "string" &&
					["url", "port", "secondaryPort"].includes(source),
				'"url", "port", or "secondaryPort"',
			);
	}

	if (
		entry.urlParams !== undefined &&
		record(entry.urlParams, `${path}.urlParams`)
	) {
		for (const [key, value] of Object.entries(entry.urlParams))
			check(
				value,
				`${path}.urlParams.${key}`,
				typeof value === "string",
				"a string",
			);
	}

	if (entry.docker !== undefined && record(entry.docker, `${path}.docker`)) {
		check(
			entry.docker.kind,
			`${path}.docker.kind`,
			entry.docker.kind === "preset",
			'"preset" (or omit kind for raw Compose)',
		);
		if (entry.docker.kind === "preset" && entry.docker.service !== undefined)
			record(entry.docker.service, `${path}.docker.service`);
	}

	if (entry.buckets !== undefined) {
		if (!Array.isArray(entry.buckets)) {
			checks.errors.push(
				`${path}.buckets must be an array of bucket names or { name, policy? } objects`,
			);
		} else {
			entry.buckets.forEach((bucket, index) => {
				const bucketPath = `${path}.buckets[${index}]`;
				if (typeof bucket === "string") {
					check(
						bucket,
						bucketPath,
						bucket.trim().length > 0,
						"a nonempty string",
					);
					return;
				}
				if (!record(bucket, bucketPath)) return;
				checks.unknownKeys(bucket, bucketPath, ["name", "policy"]);
				if (bucket.name === undefined) {
					checks.errors.push(`${bucketPath}.name is required`);
				} else {
					check(
						bucket.name,
						`${bucketPath}.name`,
						typeof bucket.name === "string" && bucket.name.trim().length > 0,
						"a nonempty string",
					);
				}
				check(
					bucket.policy,
					`${bucketPath}.policy`,
					typeof bucket.policy === "string" &&
						["none", "download", "upload", "public"].includes(bucket.policy),
					'"none", "download", "upload", or "public"',
				);
			});
		}
	}
}

export function validateEntryShapes(
	value: Record<string, unknown>,
	checks: ShapeChecks,
): void {
	const { errors, record, check, fields, duration, envValues, unknownKeys } =
		checks;
	errors.push(...sharedEnvNames(value));

	for (const kind of ["services", "apps"] as const) {
		const entries = value[kind];
		if (entries === undefined || !record(entries, kind)) continue;

		for (const [name, entry] of Object.entries(entries)) {
			const path = `${kind}.${name}`;
			if (
				!/^[A-Za-z][A-Za-z0-9_-]*$/.test(name) ||
				["__proto__", "constructor", "prototype"].includes(name)
			)
				errors.push(`${path} has an invalid name`);
			if (!record(entry, path)) continue;

			const table = kind === "apps" ? APP_KEYS : SERVICE_KEYS;
			unknownKeys(entry, path, table, RENAMED_KEYS[kind]);
			for (const type of ["boolean", "string", "function"] as const)
				fields(entry, `${path}.`, keysChecked(table, type), type);
			for (const key of keysChecked(table, "duration"))
				duration(entry[key], `${path}.${key}`);
			check(
				entry.exposeProtocol,
				`${path}.exposeProtocol`,
				entry.exposeProtocol === "http" || entry.exposeProtocol === "tcp",
				'"http" or "tcp"',
			);
			envValues(entry.staticEnv, `${path}.staticEnv`);

			if (kind === "apps") validateAppEntry(entry, path, checks);
			else validateServiceEntry(entry, path, checks);
		}
	}
}
