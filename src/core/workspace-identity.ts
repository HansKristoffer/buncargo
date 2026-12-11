import { canonicalCheckoutPath } from "./canonical-path";
import { sha256Hex } from "./sha256";

/**
 * Stable checkout identity for cookie isolation and environment metadata. A
 * deleted checkout keeps the identity its path gives it.
 */
export function workspaceId(root: string): string {
	return sha256Hex(canonicalCheckoutPath(root)).slice(0, 16);
}
