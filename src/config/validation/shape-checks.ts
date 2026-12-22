import { isRecord } from "hanzio";
import type { Guard } from "../../core/json-shape";
import { keysChecked, SECRETS_KEYS, unknownKeyErrors } from "./key-tables";

export function createShapeChecks(errors: string[]) {
	const record = (
		input: unknown,
		path: string,
	): input is Record<string, unknown> => {
		if (isRecord(input)) return true;
		errors.push(`${path} must be an object`);
		return false;
	};
	const check = (
		input: unknown,
		path: string,
		valid: boolean,
		expected: string,
	) => {
		if (input !== undefined && !valid)
			errors.push(`${path} must be ${expected}`);
	};
	/** An error per key of `input` that `table` does not list (see {@link unknownKeyErrors}). */
	const unknownKeys = (
		input: Record<string, unknown>,
		path: string,
		table: Parameters<typeof unknownKeyErrors>[2],
		renamed?: Readonly<Record<string, string>>,
	) => {
		errors.push(...unknownKeyErrors(input, path, table, renamed));
	};
	const strings = (input: unknown): input is string[] =>
		Array.isArray(input) &&
		input.every((entry) => typeof entry === "string" && entry.length > 0);
	const fields = (
		input: Record<string, unknown>,
		path: string,
		keys: string[],
		type: string,
	) => {
		for (const key of keys)
			check(
				input[key],
				`${path}${key}`,
				typeof input[key] === type,
				`a ${type}`,
			);
	};
	/** An error per key of `input` that is no nonempty string, a missing one included. */
	const nonemptyStrings = (
		input: Record<string, unknown>,
		path: string,
		keys: readonly string[],
	) => {
		for (const key of keys)
			if (typeof input[key] !== "string" || !input[key])
				errors.push(`${path}.${key} must be a nonempty string`);
	};
	/**
	 * Each object of the list `input`, with its own path: an error when
	 * `input` is no list, and for each entry that is no object.
	 */
	function* entries(input: unknown, path: string) {
		if (input === undefined) return;
		if (!Array.isArray(input)) {
			errors.push(`${path} must be an array`);
			return;
		}
		for (const [index, entry] of input.entries()) {
			const entryPath = `${path}.${index}`;
			if (record(entry, entryPath)) yield [entryPath, entry] as const;
		}
	}
	const duration = (input: unknown, path: string) =>
		check(
			input,
			path,
			typeof input === "number" && Number.isFinite(input) && input > 0,
			"a finite positive duration in milliseconds",
		);
	const envValues = (input: unknown, path: string) => {
		if (input === undefined || !record(input, path)) return;
		for (const [name, item] of Object.entries(input))
			check(
				item,
				`${path}.${name}`,
				typeof item === "string" ||
					(typeof item === "number" && Number.isFinite(item)),
				"a string or finite number",
			);
	};
	/** A single `secrets` scope entry. */
	const secretsScopeEntry = (input: unknown, path: string) => {
		if (!record(input, path)) return;
		unknownKeys(input, path, SECRETS_KEYS);
		fields(input, `${path}.`, keysChecked(SECRETS_KEYS, "string"), "string");
		for (const key of ["only", "exclude", "required"])
			check(
				input[key],
				`${path}.${key}`,
				strings(input[key]),
				"an array of secret names",
			);
	};
	/** A `secrets` scope (or layered list of scopes), at the config level or on an app. */
	const secretsScope = (input: unknown, path: string) => {
		if (input === undefined || input === false) return;
		if (Array.isArray(input)) {
			if (input.length === 0) {
				errors.push(`${path} must be a nonempty array of secret scopes`);
				return;
			}
			for (const [index, entry] of input.entries()) {
				secretsScopeEntry(entry, `${path}.${index}`);
			}
			return;
		}
		secretsScopeEntry(input, path);
	};
	// By our own type: `buncargo/api` publishes this one, without hanzio's types.
	const object: Guard<Record<string, unknown>> = isRecord;
	return {
		errors,
		object,
		record,
		check,
		unknownKeys,
		strings,
		fields,
		nonemptyStrings,
		entries,
		duration,
		envValues,
		secretsScope,
	};
}
export type ShapeChecks = ReturnType<typeof createShapeChecks>;
