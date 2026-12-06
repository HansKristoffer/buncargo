import { createHash } from "node:crypto";
import { canonicalCheckoutPath } from "./canonical-path";

/**
 * Stable checkout identity for cookie isolation and environment metadata. A
 * deleted checkout keeps the identity its path gives it.
 */
export function workspaceId(root: string): string {
	return createHash("sha256")
		.update(canonicalCheckoutPath(root))
		.digest("hex")
		.slice(0, 16);
}
