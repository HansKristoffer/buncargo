import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { activateNamedHosts } from "../../cli/dev-hosts";
import { validateConfig } from "../../config";
import { freePorts, useTempDirs, useTempHome } from "../test-env.testing";
import { createHostsReloader } from "./daemon";
import {
	acceptsHtml,
	injectOverlayScripts,
	isHostsRouteOverlayField,
	isHtmlContentType,
	matchesOverlayPath,
	OVERLAY_SCRIPT_PATH,
	serveOverlayScript,
} from "./overlay";
import { planNamedHosts } from "./plan";
import { type LocalProxy, startLocalProxy } from "./proxy";
import {
	loadHostRoutes,
	pidRouteOwners,
	routesFromPlan,
	upsertHostRoutes,
} from "./registry";
import { TEST_TLS } from "./test-tls.testing";

const tempDir = useTempDirs();
const _home = useTempHome();

describe("overlay helpers", () => {
	it("matches exact paths, trailing slashes, prefix wildcards, and global wildcards", () => {
		expect(matchesOverlayPath("/login", ["/login"])).toBe(true);
		expect(matchesOverlayPath("/login/", ["/login"])).toBe(true);
		expect(matchesOverlayPath("/login2", ["/login"])).toBe(false);
		expect(matchesOverlayPath("/login/reset", ["/login"])).toBe(false);

		expect(matchesOverlayPath("/auth", ["/auth/*"])).toBe(true);
		expect(matchesOverlayPath("/auth/", ["/auth/*"])).toBe(true);
		expect(matchesOverlayPath("/auth/login", ["/auth/*"])).toBe(true);
		expect(matchesOverlayPath("/auth/callback/google", ["/auth/*"])).toBe(true);
		expect(matchesOverlayPath("/authorize", ["/auth/*"])).toBe(false);

		expect(matchesOverlayPath("/", ["/"])).toBe(true);
		expect(matchesOverlayPath("/login", ["/"])).toBe(false);
		expect(matchesOverlayPath("/anything/here", ["/*"])).toBe(true);
		expect(matchesOverlayPath("/anything/here", ["*"])).toBe(true);
	});

	it("injects script tags before the last </body> or appends when absent", () => {
		expect(
			injectOverlayScripts("<html><body><h1>Hi</h1></body></html>", [
				OVERLAY_SCRIPT_PATH,
			]),
		).toBe(
			`<html><body><h1>Hi</h1><script src="${OVERLAY_SCRIPT_PATH}" defer></script></body></html>`,
		);

		// Case-insensitive and prefers the last closing body tag.
		expect(
			injectOverlayScripts(
				'<html><body><script>const x = "</body>";</script></BODY></html>',
				[OVERLAY_SCRIPT_PATH],
			),
		).toBe(
			`<html><body><script>const x = "</body>";</script><script src="${OVERLAY_SCRIPT_PATH}" defer></script></BODY></html>`,
		);

		// Appends cleanly when no </body> exists.
		expect(
			injectOverlayScripts("<!doctype html><div>fragment</div>", [
				OVERLAY_SCRIPT_PATH,
			]),
		).toBe(
			`<!doctype html><div>fragment</div><script src="${OVERLAY_SCRIPT_PATH}" defer></script>`,
		);

		expect(acceptsHtml("text/html,application/xhtml+xml")).toBe(true);
		expect(acceptsHtml("application/json")).toBe(false);
		expect(acceptsHtml(null)).toBe(false);
		expect(isHtmlContentType("text/html; charset=utf-8")).toBe(true);
		expect(isHtmlContentType("application/json")).toBe(false);
	});
});

describe("app.overlay config validation and route registration", () => {
	it("accepts single and array overlay configs and rejects invalid shapes or workers", () => {
		const validSingle = validateConfig({
			projectPrefix: "demo",
			services: {},
			apps: {
				web: {
					port: 3000,
					devCommand: "echo web",
					overlay: { paths: ["/login", "/auth/*"], script: "/tmp/overlay.js" },
				},
			},
		});
		expect(validSingle).toEqual([]);

		const validArray = validateConfig({
			projectPrefix: "demo",
			services: {},
			apps: {
				web: {
					port: 3000,
					devCommand: "echo web",
					overlay: [
						{ paths: ["/login"], script: "scripts/login.js" },
						{ paths: ["/admin/*"], script: "/abs/admin.js" },
					],
				},
			},
		});
		expect(validArray).toEqual([]);

		const invalidWorker = validateConfig({
			projectPrefix: "demo",
			services: {},
			apps: {
				worker: {
					kind: "worker",
					devCommand: "echo work",
					overlay: { paths: ["/login"], script: "/tmp/overlay.js" },
				},
			},
		});
		expect(invalidWorker).toContain('Worker "worker" cannot set overlay');

		const invalidShape = validateConfig({
			projectPrefix: "demo",
			services: {},
			apps: {
				web: {
					port: 3000,
					devCommand: "echo web",
					overlay: {
						paths: ["no-leading-slash"],
						script: "",
					},
				},
			},
		});
		expect(invalidShape.join("\n")).toContain("apps.web.overlay.paths");
		expect(invalidShape.join("\n")).toContain("apps.web.overlay.script");
	});

	it("round-trips overlay metadata from planNamedHosts through routes.json into the reloader lookup", async () => {
		const dir = tempDir("buncargo-overlay-reg-");
		const plan = planNamedHosts({
			projectPrefix: "kanpla",
			root: dir,
			apps: {
				web: {
					port: 3000,
					overlay: { paths: ["/login"], script: "dev/overlay.js" },
				},
			},
			services: {},
			ports: { web: 3000 },
			hosts: true,
			primaryApp: "web",
		});

		expect(plan[0]?.overlay).toEqual([
			{ paths: ["/login"], script: join(dir, "dev/overlay.js") },
		]);

		const routes = routesFromPlan(plan, { root: dir, pid: process.pid });
		await upsertHostRoutes(routes, { owners: pidRouteOwners });

		const loaded = await loadHostRoutes({ strict: true });
		expect(loaded).toHaveLength(1);
		const first = loaded[0];
		expect(first?.kind).toBe("app");
		if (first?.kind === "app") {
			expect(first.overlay).toEqual({
				paths: ["/login"],
				script: join(dir, "dev/overlay.js"),
			});
		}

		let capturedLookup:
			| ((
					hostname: string,
			  ) => number | { port: number; overlay?: unknown } | undefined)
			| undefined;
		const reloader = createHostsReloader({
			pruneRoutes: async () => loaded,
			onRequest: () => {},
			certificateFingerprint: () => "fp-1",
			describeCertificateGap: () => undefined,
			readCertificatePair: async () => TEST_TLS,
			certificateServes: () => () => true,
			startProxy: async ({ lookup }) => {
				capturedLookup = lookup;
				return { httpsPort: 0, stop: () => {} };
			},
			log: () => {},
			now: () => 1000,
			onIdleExit: () => {},
			service: true,
		});
		await reloader.reload("startup");
		expect(capturedLookup?.("kanpla.localhost")).toEqual({
			port: 3000,
			overlay: { paths: ["/login"], script: join(dir, "dev/overlay.js") },
		});
		reloader.stop();
	});

	it("warns when an older protocol-2 daemon serves a plan with app.overlay", async () => {
		const dir = tempDir("buncargo-overlay-proto-");
		const plan = planNamedHosts({
			projectPrefix: "kanpla",
			root: dir,
			apps: {
				web: {
					port: 3000,
					overlay: { paths: ["/login"], script: "/tmp/overlay.js" },
				},
			},
			services: {},
			ports: { web: 3000 },
			hosts: true,
		});

		let active = false;
		const notes = await activateNamedHosts(
			{
				root: dir,
				hosts: {
					plan,
					active: false,
					tld: "localhost",
					mode: "loopback",
					tailscaleUrls: {},
				},
				ports: { web: 3000 },
				setNamedHostsActive: (next) => {
					active = next;
				},
			},
			{ enabled: true },
			{
				ensureHostsReady: async () => ({ ok: true }),
				syncCertificateForRoutes: async () => ({ minted: false }),
				waitForDaemonRoutes: async () => ({ ok: true, protocol: 2 }),
				owners: pidRouteOwners,
			},
		);

		expect(active).toBe(true);
		expect(notes.some((note) => note.includes("app.overlay"))).toBe(true);
	});
});

describe("hostsd overlay proxy behavior", () => {
	const cleanups: Array<() => void> = [];

	afterEach(() => {
		while (cleanups.length > 0) {
			cleanups.pop()?.();
		}
	});

	async function startOverlayProxy(
		scriptPath: string,
		extraOverlays: { paths: string[]; script: string }[] = [],
	): Promise<{
		proxy: LocalProxy;
		upstreamPort: number;
		seenHeaders: Map<string, string | null>;
	}> {
		const [upstreamPort, proxyPort] = freePorts(2);
		const seenHeaders = new Map<string, string | null>();

		const upstream = Bun.serve({
			hostname: "127.0.0.1",
			port: upstreamPort,
			fetch(request, server) {
				const url = new URL(request.url);
				seenHeaders.set(url.pathname, request.headers.get("accept-encoding"));

				if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
					const ok = server.upgrade(request, { data: undefined });
					if (ok) return undefined as unknown as Response;
				}

				if (url.pathname === "/login") {
					const html =
						"<!doctype html><html><body><h1>Login — Velkommen</h1></body></html>";
					return new Response(html, {
						headers: {
							"content-type": "text/html; charset=utf-8",
							"content-length": String(Buffer.byteLength(html, "utf8")),
							etag: '"upstream-etag"',
						},
					});
				}
				if (url.pathname === "/sandboxed") {
					return new Response("<html><body>sandboxed</body></html>", {
						headers: { "content-type": "text/html-sandboxed" },
					});
				}
				if (url.pathname === "/fragment") {
					return new Response("<div>no body tag</div>", {
						headers: { "content-type": "text/html" },
					});
				}
				if (url.pathname === "/login/json") {
					return Response.json({ ok: true });
				}
				if (url.pathname === "/dashboard") {
					return new Response("<html><body><h1>Dashboard</h1></body></html>", {
						headers: { "content-type": "text/html; charset=utf-8" },
					});
				}
				return new Response("not found", { status: 404 });
			},
			websocket: {
				message(ws, msg) {
					ws.send(`echo:${String(msg)}`);
				},
			},
		});
		cleanups.push(() => upstream.stop(true));

		const overlayList = [
			{ paths: ["/login", "/login/*", "/fragment"], script: scriptPath },
			...extraOverlays,
		];
		const proxy = await startLocalProxy({
			hostname: "127.0.0.1",
			httpsPort: proxyPort,
			tls: TEST_TLS,
			lookup: (hostname) =>
				hostname === "web.demo.localhost"
					? {
							port: upstreamPort,
							overlay: overlayList.length === 1 ? overlayList[0] : overlayList,
						}
					: undefined,
			routes: () => ({
				hostnames: ["web.demo.localhost"],
				lastReloadAt: Date.now(),
			}),
		});
		cleanups.push(() => proxy.stop());

		return { proxy, upstreamPort, seenHeaders };
	}

	it("serves /__buncargo/overlay.js from disk per request with no-store and JS content-type", async () => {
		const dir = tempDir("buncargo-overlay-script-");
		const scriptPath = join(dir, "overlay.js");
		writeFileSync(scriptPath, "window.__overlayVersion = 1;\n");

		const { proxy } = await startOverlayProxy(scriptPath);
		const url = `https://127.0.0.1:${proxy.httpsPort}${OVERLAY_SCRIPT_PATH}`;

		const first = await fetch(url, {
			headers: { host: "web.demo.localhost" },
			tls: { rejectUnauthorized: false },
		});
		expect(first.status).toBe(200);
		expect(first.headers.get("content-type")).toBe(
			"application/javascript; charset=utf-8",
		);
		expect(first.headers.get("cache-control")).toBe("no-store");
		expect(await first.text()).toBe("window.__overlayVersion = 1;\n");

		// Edits on disk apply immediately on reload.
		writeFileSync(scriptPath, "window.__overlayVersion = 2;\n");
		const second = await fetch(url, {
			headers: { host: "web.demo.localhost" },
			tls: { rejectUnauthorized: false },
		});
		expect(second.status).toBe(200);
		expect(await second.text()).toBe("window.__overlayVersion = 2;\n");
	});

	it("injects the overlay script on matching HTML GET routes, strips Accept-Encoding, and updates Content-Length", async () => {
		const dir = tempDir("buncargo-overlay-inject-");
		const scriptPath = join(dir, "overlay.js");
		writeFileSync(scriptPath, "console.log('overlay');\n");

		const { proxy, upstreamPort, seenHeaders } =
			await startOverlayProxy(scriptPath);
		const baseUrl = `https://127.0.0.1:${proxy.httpsPort}`;

		// Matching HTML GET route: injected, Accept-Encoding stripped, Content-Length accurate (UTF-8).
		const loginRes = await fetch(`${baseUrl}/login`, {
			headers: {
				host: "web.demo.localhost",
				accept: "text/html,application/xhtml+xml",
				"accept-encoding": "gzip, deflate, br",
			},
			tls: { rejectUnauthorized: false },
		});
		expect(loginRes.status).toBe(200);
		const loginHtml = await loginRes.text();
		expect(loginHtml).toBe(
			`<!doctype html><html><body><h1>Login — Velkommen</h1><script src="${OVERLAY_SCRIPT_PATH}" defer></script></body></html>`,
		);
		expect(loginRes.headers.get("content-length")).toBe(
			String(Buffer.byteLength(loginHtml, "utf8")),
		);
		expect(seenHeaders.get("/login")).toBeNull();

		// Matching HTML without </body>: appends the script tag.
		const fragmentRes = await fetch(`${baseUrl}/fragment`, {
			headers: {
				host: "web.demo.localhost",
				accept: "text/html",
			},
			tls: { rejectUnauthorized: false },
		});
		expect(await fragmentRes.text()).toBe(
			`<div>no body tag</div><script src="${OVERLAY_SCRIPT_PATH}" defer></script>`,
		);

		// Non-matching route: untouched HTML and Accept-Encoding preserved.
		const dashRes = await fetch(`${baseUrl}/dashboard`, {
			headers: {
				host: "web.demo.localhost",
				accept: "text/html",
				"accept-encoding": "gzip, br",
			},
			tls: { rejectUnauthorized: false },
		});
		expect(await dashRes.text()).toBe(
			"<html><body><h1>Dashboard</h1></body></html>",
		);
		expect(seenHeaders.get("/dashboard")).toBe("gzip, br");

		// Matching path but non-HTML Accept header: untouched and Accept-Encoding preserved.
		const apiAcceptRes = await fetch(`${baseUrl}/login`, {
			headers: {
				host: "web.demo.localhost",
				accept: "application/json",
				"accept-encoding": "gzip",
			},
			tls: { rejectUnauthorized: false },
		});
		expect(await apiAcceptRes.text()).toBe(
			"<!doctype html><html><body><h1>Login — Velkommen</h1></body></html>",
		);
		expect(seenHeaders.get("/login")).toBe("gzip");

		// Matching path with text/html Accept, but upstream returns application/json: untouched.
		const jsonRes = await fetch(`${baseUrl}/login/json`, {
			headers: {
				host: "web.demo.localhost",
				accept: "text/html, */*",
			},
			tls: { rejectUnauthorized: false },
		});
		expect(jsonRes.headers.get("content-type")).toContain("application/json");
		expect(await jsonRes.json()).toEqual({ ok: true });

		// POST on matching path: untouched.
		const postRes = await fetch(`${baseUrl}/login`, {
			method: "POST",
			headers: {
				host: "web.demo.localhost",
				accept: "text/html",
				"accept-encoding": "gzip",
			},
			tls: { rejectUnauthorized: false },
		});
		expect(await postRes.text()).toBe(
			"<!doctype html><html><body><h1>Login — Velkommen</h1></body></html>",
		);
		expect(seenHeaders.get("/login")).toBe("gzip");

		// Raw loopback URL is completely untouched.
		const rawRes = await fetch(`http://127.0.0.1:${upstreamPort}/login`, {
			headers: { accept: "text/html" },
		});
		expect(await rawRes.text()).toBe(
			"<!doctype html><html><body><h1>Login — Velkommen</h1></body></html>",
		);
	});

	it("supports multiple overlays in an array and leaves WebSocket upgrades untouched", async () => {
		const dir = tempDir("buncargo-overlay-multi-");
		const firstScript = join(dir, "one.js");
		const secondScript = join(dir, "two.js");
		writeFileSync(firstScript, "// one\n");
		writeFileSync(secondScript, "// two\n");

		const { proxy } = await startOverlayProxy(firstScript, [
			{ paths: ["/login"], script: secondScript },
		]);
		const baseUrl = `https://127.0.0.1:${proxy.httpsPort}`;

		const loginRes = await fetch(`${baseUrl}/login`, {
			headers: { host: "web.demo.localhost", accept: "text/html" },
			tls: { rejectUnauthorized: false },
		});
		expect(await loginRes.text()).toContain(
			'<script src="/__buncargo/overlay.js" defer></script><script src="/__buncargo/overlay-1.js" defer></script></body>',
		);

		const secondScriptRes = await fetch(`${baseUrl}/__buncargo/overlay-1.js`, {
			headers: { host: "web.demo.localhost" },
			tls: { rejectUnauthorized: false },
		});
		expect(secondScriptRes.status).toBe(200);
		expect(await secondScriptRes.text()).toBe("// two\n");

		// WebSocket upgrade still bridges cleanly.
		const reply = await new Promise<string>((resolveReply, rejectReply) => {
			const ws = new WebSocket(`wss://127.0.0.1:${proxy.httpsPort}/login`, {
				headers: { host: "web.demo.localhost" },
				tls: { rejectUnauthorized: false },
			} as unknown as string[]);
			ws.addEventListener("open", () => ws.send("hmr-ping"));
			ws.addEventListener("message", (event) => {
				resolveReply(String(event.data));
				ws.close();
			});
			ws.addEventListener("error", (event) => rejectReply(event));
		});
		expect(reply).toBe("echo:hmr-ping");
	});

	it("returns 404 cleanly when the configured overlay script file does not exist", async () => {
		const dir = tempDir("buncargo-overlay-missing-");
		mkdirSync(dir, { recursive: true });
		const { proxy } = await startOverlayProxy(join(dir, "missing.js"));

		const res = await fetch(
			`https://127.0.0.1:${proxy.httpsPort}${OVERLAY_SCRIPT_PATH}`,
			{
				headers: { host: "web.demo.localhost" },
				tls: { rejectUnauthorized: false },
			},
		);
		expect(res.status).toBe(404);
		expect(res.headers.get("cache-control")).toBe("no-store");
	});

	it("strips ETag/Transfer-Encoding on injected HTML and ignores non-HTML text/html-sandboxed", async () => {
		const dir = tempDir("buncargo-overlay-headers-");
		const scriptPath = join(dir, "overlay.js");
		writeFileSync(scriptPath, "// ok\n");

		const { proxy } = await startOverlayProxy(scriptPath, [
			{ paths: ["/sandboxed"], script: scriptPath },
		]);
		const baseUrl = `https://127.0.0.1:${proxy.httpsPort}`;

		const loginRes = await fetch(`${baseUrl}/login`, {
			headers: {
				host: "web.demo.localhost",
				accept: "text/html",
				"if-none-match": '"upstream-etag"',
			},
			tls: { rejectUnauthorized: false },
		});
		expect(loginRes.status).toBe(200);
		expect(loginRes.headers.get("etag")).toBeNull();
		expect(loginRes.headers.get("transfer-encoding")).toBeNull();

		expect(isHtmlContentType("text/html-sandboxed")).toBe(false);
		const sandboxedRes = await fetch(`${baseUrl}/sandboxed`, {
			headers: { host: "web.demo.localhost", accept: "text/html" },
			tls: { rejectUnauthorized: false },
		});
		expect(await sandboxedRes.text()).toBe(
			"<html><body>sandboxed</body></html>",
		);
	});

	it("enforces path, file-type, size, and root ownership guards in serveOverlayScript and routes.json validation", async () => {
		const dir = tempDir("buncargo-overlay-guard-");
		const scriptPath = join(dir, "overlay.js");
		writeFileSync(scriptPath, "console.log('ok');\n");

		// routes.json rejects relative script paths.
		expect(
			isHostsRouteOverlayField({ paths: ["/login"], script: "relative.js" }),
		).toBe(false);
		expect(
			isHostsRouteOverlayField({ paths: ["/login"], script: scriptPath }),
		).toBe(true);

		// Relative path refused.
		expect((await serveOverlayScript("relative.js", "GET")).status).toBe(403);
		// Directory (non-regular file) refused.
		expect((await serveOverlayScript(dir, "GET")).status).toBe(403);
		// Oversized file refused.
		expect(
			(await serveOverlayScript(scriptPath, "GET", { maxBytes: 4 })).status,
		).toBe(413);
		// Root daemon without a non-root invoking user fails closed.
		expect(
			(
				await serveOverlayScript(scriptPath, "GET", {
					processUid: 0,
					invokingUid: 0,
				})
			).status,
		).toBe(403);
		// Root daemon refuses files owned by another uid.
		const myUid = process.getuid?.() ?? 1000;
		expect(
			(
				await serveOverlayScript(scriptPath, "GET", {
					processUid: 0,
					invokingUid: myUid + 1,
				})
			).status,
		).toBe(403);
		// Root daemon serves regular files owned by the invoking user.
		const allowed = await serveOverlayScript(scriptPath, "GET", {
			processUid: 0,
			invokingUid: myUid,
		});
		expect(allowed.status).toBe(200);
		expect(await allowed.text()).toBe("console.log('ok');\n");

		// Config validation rejects query strings, hashes, and mid-path wildcards.
		const invalidErrors = validateConfig({
			projectPrefix: "demo",
			services: {},
			apps: {
				web: {
					port: 3000,
					devCommand: "bun dev",
					overlay: { paths: ["/login?next=/", "/a/*/b"], script: scriptPath },
				},
			},
		});
		expect(
			invalidErrors.some((e) => e.includes("apps.web.overlay.paths")),
		).toBe(true);
	});
});
