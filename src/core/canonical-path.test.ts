import { expect, it } from "bun:test";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { sameCheckoutPath } from "./canonical-path";
import { useTempDirs } from "./test-env.testing";

const tempDir = useTempDirs();

// macOS `/var` is `/private/var`.
it("matches one checkout through a symlink, and no other", () => {
	const dir = tempDir("buncargo-canonical-");
	const checkout = join(dir, "checkout");
	mkdirSync(checkout);
	mkdirSync(join(dir, "other"));
	symlinkSync(checkout, join(dir, "link"));

	expect(sameCheckoutPath(join(dir, "link"), checkout)).toBe(true);
	expect(sameCheckoutPath(checkout, checkout)).toBe(true);
	expect(sameCheckoutPath(join(dir, "other"), checkout)).toBe(false);
	// A deleted checkout still matches its own path.
	expect(sameCheckoutPath(join(dir, "gone"), join(dir, "gone"))).toBe(true);
});
