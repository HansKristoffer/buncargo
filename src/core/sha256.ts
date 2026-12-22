/**
 * SHA-256 of `data` as lowercase hex. Bun's own hasher, so a command that
 * only needs a digest does not load `node:crypto`, about 11 ms on every cold
 * start that reads a config. Node has no `Bun`, and a `vite.config.ts` that
 * reads `getEnvVar` runs there.
 */
export function sha256Hex(data: string | Uint8Array): string {
	if (typeof Bun === "undefined") {
		const { createHash } = process.getBuiltinModule("node:crypto");
		return createHash("sha256").update(data).digest("hex");
	}
	return new Bun.CryptoHasher("sha256").update(data).digest("hex");
}
