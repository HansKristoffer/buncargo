import { expect, it } from "bun:test";
import { isRetryableQuickTunnelError } from "./index";

it.each([
	[
		"failed to unmarshal quick Tunnel: invalid character 'e' looking for beginning of value",
		true,
	],
	['cloudflared exited … status_code="429" …', true],
	[
		"quick tunnel URL timed out after 30000ms (no public URL from cloudflared)",
		true,
	],
	["connection refused", false],
])("isRetryableQuickTunnelError(%j) is %p", (message, retryable) => {
	expect(isRetryableQuickTunnelError(message)).toBe(retryable);
});
