/**
 * Real mkcert mint (same folder as the hosts modules). Requires network on first
 * run if mkcert is not on PATH; may download the pinned binary into the temp cache.
 *
 * Opt-in: default `bun test` stays offline-friendly. Set `BUNCARGO_TEST_HOSTS=1`
 * or run `bun run test:integration-hosts`. Tests that need sudo, system trust,
 * or a bind on :443 are not included here.
 */

import { describe, expect, it } from "bun:test";
import { X509Certificate } from "node:crypto";
import { optedIn, useEnv, useTempDirs, useTempHome } from "../test-env.testing";
import { ensureMkcert, mintCert } from "./mkcert";
import { getCertPath } from "./paths";

describe.skipIf(!optedIn("BUNCARGO_TEST_HOSTS"))(
	"hosts mkcert integration",
	() => {
		useTempHome();
		const tempDir = useTempDirs();
		useEnv(() => ({ CAROOT: tempDir("buncargo-hosts-caroot-") }));

		it("resolves mkcert and mints a leaf covering every hostname", async () => {
			const mkcert = await ensureMkcert();
			expect(mkcert.length).toBeGreaterThan(0);

			mintCert(["api.serpier.localhost", "web.serpier.localhost"], {
				mkcertPath: mkcert,
				timeoutMs: 30_000,
			});

			const pem = await Bun.file(getCertPath()).text();
			const cert = new X509Certificate(pem);
			expect(cert.checkHost("api.serpier.localhost")).toBeTruthy();
			expect(cert.checkHost("web.serpier.localhost")).toBeTruthy();
		}, 120_000);
	},
);
