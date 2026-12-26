import { isRecord } from "hanzio";
import { type Guard, isFiniteNumber } from "../../core/json-shape";
import { type FieldCheck, SECRETS_KEYS } from "./key-tables";

/** The path of `key` under `path`, which is empty for the config itself. */
const at = (path: string, key: string) => (path ? `${path}.${key}` : key);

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
	const strings = (input: unknown): input is string[] =>
		Array.isArray(input) &&
		input.every((entry) => typeof entry === "string" && entry.length > 0);
	const fields = (
		input: Record<string, unknown>,
		path: string,
		keys: readonly string[],
		type: "boolean" | "string" | "function",
	) => {
		for (const key of keys)
			check(input[key], at(path, key), typeof input[key] === type, `a ${type}`);
	};
	/** An error per key of `input` that is no nonempty string, a missing one included. */
	const nonemptyStrings = (
		input: Record<string, unknown>,
		path: string,
		keys: readonly string[],
	) => {
		for (const key of keys) {
			const value = input[key];
			if (typeof value !== "string" || !value.trim())
				errors.push(`${at(path, key)} must be a nonempty string`);
		}
	};
	const stringLists = (
		input: Record<string, unknown>,
		path: string,
		keys: readonly string[],
		noun = "nonempty strings",
	) => {
		for (const key of keys)
			check(
				input[key],
				at(path, key),
				strings(input[key]),
				`an array of ${noun}`,
			);
	};
	const choice = (
		input: Record<string, unknown>,
		path: string,
		key: string,
		choices: readonly string[],
	) => {
		const value = input[key];
		if (value === undefined || choices.some((name) => name === value)) return;

		const quoted = choices.map((name) => `"${name}"`);
		const list = new Intl.ListFormat("en", { type: "disjunction" });
		errors.push(`${at(path, key)} must be ${list.format(quoted)}`);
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
			isFiniteNumber(input) && input > 0,
			"a finite positive duration in milliseconds",
		);
	/**
	 * An error per key of `input` that `table` does not list (what replaced it,
	 * when it was renamed), and per value that is not of its key's type.
	 */
	const knownKeys = (
		input: Record<string, unknown>,
		path: string,
		table: Readonly<Record<string, FieldCheck>>,
		renamed: Readonly<Record<string, string>> = {},
	) => {
		const known = Object.keys(table);
		for (const key of Object.keys(input)) {
			if (known.includes(key)) continue;
			const problem = renamed[key]
				? `was renamed: use ${renamed[key]}`
				: `is not an option (${known.join(", ")})`;
			errors.push(`${at(path, key)} ${problem}`);
		}

		for (const [key, type] of Object.entries(table)) {
			if (type === "duration") duration(input[key], at(path, key));
			else if (type !== "shape") fields(input, path, [key], type);
		}
	};
	const envValues = (input: unknown, path: string) => {
		if (input === undefined || !record(input, path)) return;
		for (const [name, item] of Object.entries(input))
			check(
				item,
				`${path}.${name}`,
				typeof item === "string" || isFiniteNumber(item),
				"a string or finite number",
			);
	};
	/** A single `secrets` scope entry. */
	const secretsScopeEntry = (input: unknown, path: string) => {
		if (!record(input, path)) return;
		knownKeys(input, path, SECRETS_KEYS);
		stringLists(input, path, ["only", "exclude", "required"], "secret names");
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
		knownKeys,
		strings,
		fields,
		nonemptyStrings,
		stringLists,
		choice,
		entries,
		duration,
		envValues,
		secretsScope,
	};
}
export type ShapeChecks = ReturnType<typeof createShapeChecks>;
