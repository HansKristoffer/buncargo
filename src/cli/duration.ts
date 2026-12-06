/** Each unit a duration flag takes; each flag's pattern says which. */
const DURATION_UNIT_MS: Record<string, number> = {
	d: 86_400_000,
	h: 3_600_000,
	m: 60_000,
	s: 1000,
};

/**
 * `30s`, `5m`, `2h`: positive duration in milliseconds for `--since`.
 * Undefined for anything else, zero included.
 */
export function parseSinceDuration(value: string): number | undefined {
	const match = /^(\d+)(s|m|h)$/.exec(value.trim());
	if (!match) return undefined;

	const ms = Number(match[1]) * DURATION_UNIT_MS[match[2]];
	return ms > 0 ? ms : undefined;
}

/**
 * `7d`, `12h`, `30m`, or a bare number of days: in milliseconds, and as the
 * messages spell it. Undefined for anything else, zero included.
 */
export function parseIdleDuration(
	value: string,
): { ms: number; label: string } | undefined {
	const match = /^(\d+(?:\.\d+)?)(d|h|m)?$/.exec(value.trim());
	if (!match) return undefined;

	const unit = match[2] ?? "d";
	const ms = Number(match[1]) * DURATION_UNIT_MS[unit];

	return ms > 0 ? { ms, label: `${match[1]}${unit}` } : undefined;
}

/** "45s", "2m 5s": a step's duration as `status` shows it. */
export function formatSeconds(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	const minutes = Math.floor(seconds / 60);
	return minutes > 0 ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}
