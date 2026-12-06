/**
 * Stable, non-cryptographic 32-bit string hash (djb2-style).
 *
 * For deterministic per-project values (port offsets, project lock names), so
 * the same repo path always maps to the same bucket across runs and processes.
 * Not for security.
 */
export function simpleHash(str: string): number {
	let hash = 0;
	for (let i = 0; i < str.length; i++) {
		const char = str.charCodeAt(i);
		hash = (hash << 5) - hash + char;
		// Truncate to a signed 32-bit integer.
		hash = hash & hash;
	}
	return Math.abs(hash);
}
