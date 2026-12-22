import { isBoolean, isString } from "hanzio";
import { type Guarded, object, oneOf, optional } from "../json-shape";

/**
 * `options.checkoutFiles`, normalized. Pure, so config validation can use it
 * without pulling in the store.
 */

export interface CheckoutFileSpec {
	/** POSIX path relative to the checkout root; also the store's key. */
	path: string;
	/** Copied in when neither the checkout nor the store has the file. */
	template?: string;
	/** Kept in this machine's store only: never exported or synced. */
	machine: boolean;
}

const isDeclaredFile = oneOf(
	isString,
	object({
		path: isString,
		template: optional(isString),
		machine: optional(isBoolean),
	}),
);

/**
 * Why a path cannot name a checkout file, or undefined when it can.
 *
 * The contract allows a POSIX path relative to the root with no `..`, no
 * leading `/` and no backslash. Empty and `.` segments are refused too, so a
 * file has exactly one spelling and therefore one store entry.
 */
export function checkoutPathError(path: string): string | undefined {
	if (!path) return "is empty";
	if (path.startsWith("/")) return "must be relative to the checkout root";
	if (path.includes("\\")) return "must use / as the separator";
	if (path.includes("\0")) return "contains a NUL byte";
	const segments = path.split("/");
	if (segments.includes("..")) return "must stay inside the checkout";
	if (segments.some((segment) => segment === "" || segment === "."))
		return "must not contain empty or . segments";
	return undefined;
}

function toSpec(entry: Guarded<typeof isDeclaredFile>): CheckoutFileSpec {
	if (typeof entry === "string") return { path: entry, machine: false };
	const { path, template, machine = false } = entry;
	return { path, template, machine };
}

/** Every problem with an `options.checkoutFiles` value, as config errors. */
export function checkoutFileErrors(value: unknown): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) return ["options.checkoutFiles must be an array"];
	const errors: string[] = [];
	const seen = new Set<string>();
	for (const [index, entry] of value.entries()) {
		const at = `options.checkoutFiles.${index}`;
		if (!isDeclaredFile(entry)) {
			errors.push(`${at} must be a path or {path, template?, machine?}`);
			continue;
		}
		const { path, template } = toSpec(entry);
		const pathError = checkoutPathError(path);
		if (pathError) errors.push(`${at} "${path}" ${pathError}`);
		const templateError =
			template === undefined ? undefined : checkoutPathError(template);
		if (templateError)
			errors.push(`${at}.template "${template}" ${templateError}`);
		if (seen.has(path)) errors.push(`${at} "${path}" is listed twice`);
		seen.add(path);
	}
	return errors;
}

/**
 * The declared checkout files, or none when {@link checkoutFileErrors} finds a
 * problem with the declaration (`doctor` reports it).
 */
export function declaredCheckoutFiles(value: unknown): CheckoutFileSpec[] {
	if (!Array.isArray(value) || checkoutFileErrors(value).length > 0) return [];
	return value.filter(isDeclaredFile).map(toSpec);
}
