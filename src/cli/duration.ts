/** Each unit a duration flag takes; each flag's pattern says which. */
const DURATION_UNIT_MS: Record<string, number> = {
	d: 86_400_000,
	h: 3_600_000,
	m: 60_000,
	s: 1000,
};

/**
 * The number and unit `pattern` captures, in milliseconds. Undefined when it
 * does not match, and for zero.
 */
function parseDuration(value: string, pattern: RegExp): number | undefined {
	const match = pattern.exec(value.trim());
	if (!match) return undefined;

	const ms = Number(match[1]) * DURATION_UNIT_MS[match[2]];
	return ms > 0 ? ms : undefined;
}

/** `30s`, `5m`, `2h`: how far back `--since` reaches. */
export function parseSinceDuration(value: string): number | undefined {
	return parseDuration(value, /^(\d+)(s|m|h)$/);
}

/** `7d`, `12h`, `30m`: how long ago, for `prune --older-than`. */
export function parseAge(value: string): number | undefined {
	return parseDuration(value, /^(\d+)(m|h|d)$/);
}

/**
 * `7d`, `12h`, `30m`, or a bare number of days: in milliseconds, and as the
 * messages spell it.
 */
export function parseIdleDuration(
	value: string,
): { ms: number; label: string } | undefined {
	const trimmed = value.trim();
	const label = /\d$/.test(trimmed) ? `${trimmed}d` : trimmed;
	const ms = parseDuration(label, /^(\d+(?:\.\d+)?)(d|h|m)$/);
	return ms === undefined ? undefined : { ms, label };
}

/** "45s", "2m 5s": a step's duration as `status` shows it. */
export function formatSeconds(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	const minutes = Math.floor(seconds / 60);
	return minutes > 0 ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}
