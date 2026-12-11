/** Purpose prefixes prevent confusing publish, owner, and transport credentials. */
export function newCredential(kind: string): string {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	return `bc_${kind}_${Buffer.from(bytes).toString("hex")}`;
}
