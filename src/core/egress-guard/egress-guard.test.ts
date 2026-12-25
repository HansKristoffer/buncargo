import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import {
	createServer as createNetServer,
	connect as netConnect,
} from "node:net";
import { join } from "node:path";
import { createDevEnvironment, internalsOf } from "../../environment";
import { listenLoopback } from "../connect/endpoint";
import { rememberNodeVersion } from "../node-installs";
import { useFakeInfisical } from "../secrets/fake-infisical.testing";
import {
	createTestClock,
	freePorts,
	until,
	useEnv,
	useTempHome,
} from "../test-env.testing";
import {
	createBlockedEgressReporter,
	formatBlockedEgress,
	parseConnectAuthority,
	startEgressGuardProxy,
} from "./proxy";
import {
	buildNoProxyList,
	compileAllowRules,
	createGuardedEnvLedger,
	egressGuardEnv,
	guardsTask,
	harmlessEgress,
	isLoopbackHost,
	resolveEgressGuard,
	supportsDisableWarning,
	supportsNodeEnvProxy,
	withEnvProxyWarningOff,
} from "./rules";

const home = useTempHome();
const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
	for (const close of closers.splice(0)) await close();
});

describe("egressGuard rules", () => {
	it("merges base and profile egressGuard settings cleanly", () => {
		expect(resolveEgressGuard(undefined, undefined)).toBeUndefined();
		expect(resolveEgressGuard(true, undefined)).toEqual({
			enabled: true,
			allow: [],
			allowHostsOf: [],
			mode: "block",
		});
		expect(resolveEgressGuard(true, false)).toBeUndefined();
		expect(
			resolveEgressGuard(
				{ allow: ["a.example.com"], apps: ["api"] },
				{ mode: "warn" },
			),
		).toEqual({
			enabled: true,
			allow: ["a.example.com"],
			allowHostsOf: [],
			mode: "warn",
			apps: ["api"],
		});
		expect(
			resolveEgressGuard(
				{ allow: ["a.example.com"] },
				{ allow: ["b.example.com"], mode: "warn", apps: ["api"] },
			),
		).toEqual({
			enabled: true,
			allow: ["b.example.com"],
			allowHostsOf: [],
			mode: "warn",
			apps: ["api"],
		});
		expect(
			resolveEgressGuard({ allowHostsOf: ["UNLEASH_URL"] }, { mode: "warn" }),
		).toMatchObject({ allowHostsOf: ["UNLEASH_URL"], mode: "warn" });
		expect(
			resolveEgressGuard(
				{ allowHostsOf: ["UNLEASH_URL"] },
				{ allowHostsOf: ["OTHER_URL"] },
			),
		).toMatchObject({ allowHostsOf: ["OTHER_URL"] });
	});

	it("guards a task by its own egressGuard, else by the app it borrows", () => {
		const guard = resolveEgressGuard({ apps: ["admin"] }, undefined);
		expect(guardsTask(guard, { egressGuard: true })).toBe(true);
		expect(guardsTask(guard, { app: "admin" })).toBe(true);
		expect(guardsTask(guard, { app: "admin", egressGuard: false })).toBe(false);
		expect(guardsTask(guard, { app: "web" })).toBe(false);
		expect(guardsTask(guard, {})).toBe(false);
		expect(guardsTask(undefined, { egressGuard: true })).toBe(false);
	});

	it("reads allowHostsOf hosts from URL values and names the keys without one", () => {
		const said: string[] = [];
		const ledger = createGuardedEnvLedger(
			["UNLEASH", "MISSING", "BARE", "EMPTY", "PATTERN", "V6"],
			(line) => said.push(line),
		);
		const hosts = ledger.learn("api", {
			UNLEASH: "https://Unleash.Example.com:4242/api",
			BARE: "unleash.example.com",
			EMPTY: "",
			PATTERN: "https://*.com/",
			V6: "http://[2001:db8::5]:8080/",
		});
		expect(hosts).toEqual(["unleash.example.com", "2001:db8::5"]);
		ledger.settle();
		expect(said).toEqual(
			["MISSING", "BARE", "EMPTY", "PATTERN"].map((key) =>
				expect.stringContaining(`has a URL in ${key} (api)`),
			),
		);
	});

	it("warns about an allowHostsOf key only when no guarded process resolved it, once, after startup", () => {
		const said: string[] = [];
		const ledger = createGuardedEnvLedger(["UNLEASH", "OTHER"], (line) =>
			said.push(line),
		);

		expect(ledger.learn("firebase", {})).toEqual([]);
		expect(
			ledger.learn("admin", { UNLEASH: "https://unleash.example.com/api" }),
		).toEqual(["unleash.example.com"]);
		ledger.learn('task "routes"', {});
		expect(said).toEqual([]);

		ledger.settle();
		expect(said).toEqual([
			'egressGuard.allowHostsOf: no guarded process has a URL in OTHER (firebase, admin, task "routes"), so no host is let through for it. Add OTHER to the secrets or env of the app or task that calls that host.',
		]);

		// A restart, or a task after startup: said once, and only for keys none resolved.
		ledger.learn("firebase", {});
		ledger.settle();
		expect(said).toHaveLength(1);
	});

	it("warns as it comes about a key a process left unresolved after startup", () => {
		const said: string[] = [];
		const ledger = createGuardedEnvLedger(["UNLEASH"], (line) =>
			said.push(line),
		);
		ledger.settle();
		expect(said).toEqual([]);

		ledger.learn('task "parity"', {});
		expect(said).toHaveLength(1);
		expect(said[0]).toContain('UNLEASH (task "parity")');
	});

	it("warns once about the key of a client the guard cannot see", () => {
		const said: string[] = [];
		const ledger = createGuardedEnvLedger([], (line) => said.push(line));
		ledger.learn("superadmin", { ELASTIC_CLOUD_ID: "prod:abc" });
		ledger.learn("api", { ELASTIC_CLOUD_ID: "prod:abc", ELASTIC_URL: "x" });
		ledger.learn("admin", { ELASTIC_CLOUD_ID: "" });
		expect(said).toEqual([
			"egressGuard: superadmin has ELASTIC_CLOUD_ID, the key of Elastic Cloud's client (@elastic/transport, its own undici Pool). That client opens its own connections, which the guard never sees: keep the key out of guarded runs (an Infisical scope's exclude).",
		]);
	});

	it("turns the UNDICI-EHPA warning off in NODE_OPTIONS once, keeping the rest", () => {
		expect(withEnvProxyWarningOff(undefined)).toBe(
			"--disable-warning=UNDICI-EHPA",
		);
		expect(withEnvProxyWarningOff(" --max-old-space-size=8192 ")).toBe(
			"--max-old-space-size=8192 --disable-warning=UNDICI-EHPA",
		);
		const once = withEnvProxyWarningOff("--inspect");
		expect(withEnvProxyWarningOff(once)).toBe(once);
	});

	it("knows which Node versions take --disable-warning in NODE_OPTIONS", () => {
		expect(supportsDisableWarning("v20.11.0")).toBe(true);
		expect(supportsDisableWarning("20.10.9")).toBe(false);
		expect(supportsDisableWarning("v21.3.0")).toBe(true);
		expect(supportsDisableWarning("v21.2.0")).toBe(false);
		expect(supportsDisableWarning("v22.0.0")).toBe(true);
		expect(supportsDisableWarning("v18.20.0")).toBe(false);
		expect(supportsDisableWarning("garbage")).toBe(false);
	});

	it("matches loopback, private RFC1918/ULA, exact host, host:port, trailing dots, and leading wildcards", () => {
		expect(isLoopbackHost("localhost")).toBe(true);
		expect(isLoopbackHost("127.0.0.1")).toBe(true);
		expect(isLoopbackHost("[::1]")).toBe(true);
		expect(isLoopbackHost("api.kanpla.localhost")).toBe(true);
		expect(isLoopbackHost("api.stripe.com")).toBe(false);

		const allow = [
			"app.unleash-hosted.com",
			"*.storage.googleapis.com",
			"*.example.com:8443",
			"custom.internal:8443",
		];
		const isHostAllowed = (
			host: string,
			port: number,
			rules: readonly string[],
		) => compileAllowRules(rules)(host, port);
		expect(isHostAllowed("localhost", 8080, [])).toBe(true);
		expect(isHostAllowed("10.0.0.5", 443, [])).toBe(true);
		expect(isHostAllowed("172.16.4.2", 443, [])).toBe(true);
		expect(isHostAllowed("172.32.0.1", 443, [])).toBe(false);
		expect(isHostAllowed("192.168.1.42", 8080, [])).toBe(true);
		expect(isHostAllowed("169.254.1.10", 80, [])).toBe(true);
		expect(isHostAllowed("169.254.169.254", 80, [])).toBe(false);
		expect(isHostAllowed("127.example.com", 443, [])).toBe(false);
		expect(isHostAllowed("fcm.googleapis.com", 443, [])).toBe(false);
		expect(isHostAllowed("fd.example.com", 443, [])).toBe(false);
		expect(isHostAllowed("fd00::1", 443, [])).toBe(true);
		expect(isHostAllowed("fe80::1", 443, [])).toBe(true);
		expect(isHostAllowed("app.unleash-hosted.com", 443, allow)).toBe(true);
		expect(isHostAllowed("APP.UNLEASH-HOSTED.COM.", 443, allow)).toBe(true);
		expect(isHostAllowed("foo.storage.googleapis.com.", 443, allow)).toBe(true);
		expect(isHostAllowed("sub.example.com", 8443, allow)).toBe(true);
		expect(isHostAllowed("sub.example.com", 443, allow)).toBe(false);
		expect(isHostAllowed("custom.internal", 8443, allow)).toBe(true);
		expect(isHostAllowed("custom.internal", 443, allow)).toBe(false);
		expect(isHostAllowed("api.mailjet.com", 443, allow)).toBe(false);
		expect(isHostAllowed("2001:db8::443", 80, ["2001:db8::443"])).toBe(true);
		expect(isHostAllowed("2001:db8::443", 8443, ["[2001:db8::443]:8443"])).toBe(
			true,
		);
		expect(isHostAllowed("2001:db8::443", 80, ["[2001:db8::443]:8443"])).toBe(
			false,
		);
	});

	it("builds deduplicated NO_PROXY lists and proxy env vars", () => {
		const noProxy = buildNoProxyList([".dev.local", "localhost"]);
		expect(noProxy).toBe("localhost,127.0.0.1,::1,.localhost,.dev.local");
		expect(egressGuardEnv("http://127.0.0.1:9999", noProxy)).toEqual({
			HTTP_PROXY: "http://127.0.0.1:9999",
			HTTPS_PROXY: "http://127.0.0.1:9999",
			http_proxy: "http://127.0.0.1:9999",
			https_proxy: "http://127.0.0.1:9999",
			grpc_proxy: "http://127.0.0.1:9999",
			NO_PROXY: noProxy,
			no_proxy: noProxy,
			NODE_USE_ENV_PROXY: "1",
			npm_config_update_notifier: "false",
			NO_UPDATE_NOTIFIER: "1",
		});
	});

	it("checks Node NODE_USE_ENV_PROXY version thresholds", () => {
		expect(supportsNodeEnvProxy("v22.21.0")).toBe(true);
		expect(supportsNodeEnvProxy("22.20.9")).toBe(false);
		expect(supportsNodeEnvProxy("v24.5.0")).toBe(true);
		expect(supportsNodeEnvProxy("v24.4.1")).toBe(false);
		expect(supportsNodeEnvProxy("v25.0.0")).toBe(true);
		expect(supportsNodeEnvProxy("v23.11.0")).toBe(false);
		expect(supportsNodeEnvProxy("v26.0.0-nightly")).toBe(false);
	});

	it("parses CONNECT authorities including IPv6", () => {
		expect(parseConnectAuthority("api.stripe.com:443")).toEqual({
			host: "api.stripe.com",
			port: 443,
		});
		expect(parseConnectAuthority("[::1]:8080")).toEqual({
			host: "::1",
			port: 8080,
		});
		expect(parseConnectAuthority("api.stripe.com")?.port).toBe(443);
		expect(parseConnectAuthority("")).toBeUndefined();
		expect(parseConnectAuthority("bad:notaport")).toBeUndefined();
		expect(parseConnectAuthority("api.stripe.com:443abc")).toBeUndefined();
		expect(parseConnectAuthority("api.stripe.com:70000")).toBeUndefined();
		expect(parseConnectAuthority("api.stripe.com:0")).toBeUndefined();
	});
});

describe("egressGuard proxy", () => {
	// A shell's `BASH_ENV` that exports its own `NODE_OPTIONS` would overwrite an app's.
	useEnv({ BASH_ENV: undefined });
	const fakeInfisical = useFakeInfisical();
	async function sendRaw(port: number, payload: string): Promise<string> {
		return new Promise((resolve, reject) => {
			const socket = netConnect(port, "127.0.0.1", () => {
				socket.write(payload);
			});
			let response = "";
			socket.setEncoding("utf8");
			socket.on("data", (chunk) => {
				response += chunk;
				if (response.includes("\r\n\r\n")) {
					socket.destroy();
					resolve(response);
				}
			});
			socket.on("end", () => resolve(response));
			socket.on("error", reject);
		});
	}

	/** `.invalid` never resolves (RFC 6761): a host let through answers 502. */
	const connectVia = (port: number, host: string) =>
		sendRaw(port, `CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n\r\n`);

	it("blocks non-allowlisted HTTP and CONNECT requests with 403 and says so", async () => {
		const said: string[] = [];
		const proxy = await startEgressGuardProxy(
			{ allow: ["allowed.example.com"], allowHostsOf: [], mode: "block" },
			(line) => said.push(line),
		);
		closers.push(() => proxy.close());

		const httpRes = await sendRaw(
			proxy.port,
			"GET http://api.mailjet.com/v3/send HTTP/1.1\r\nHost: api.mailjet.com\r\nConnection: close\r\n\r\n",
		);
		expect(httpRes).toContain("403 Forbidden");
		expect(httpRes).toContain("x-buncargo-egress-blocked: 1");

		const connectRes = await sendRaw(
			proxy.port,
			"CONNECT api.stripe.com:443 HTTP/1.1\r\nHost: api.stripe.com:443\r\n\r\n",
		);
		expect(connectRes).toContain("403 Forbidden");
		expect(connectRes).toContain("X-Buncargo-Egress-Blocked: 1");

		expect(said).toEqual([
			formatBlockedEgress({
				method: "GET",
				host: "api.mailjet.com",
				port: 80,
				mode: "block",
			}),
			formatBlockedEgress({
				method: "CONNECT",
				host: "api.stripe.com",
				port: 443,
				mode: "block",
			}),
		]);
	});

	it("lets a host learned from a process's env through, and still blocks the rest", async () => {
		const said: string[] = [];
		const proxy = await startEgressGuardProxy(
			{ allow: [], allowHostsOf: ["UNLEASH_URL"], mode: "block" },
			(line) => said.push(line),
		);
		closers.push(() => proxy.close());
		const connect = (host: string) => connectVia(proxy.port, host);

		expect(await connect("unleash.invalid")).toContain("403 Forbidden");
		proxy.learnEnv("api", { UNLEASH_URL: "https://unleash.invalid/api" });

		expect(await connect("unleash.invalid")).toContain("502 Bad Gateway");
		expect(await connect("other.invalid")).toContain("403 Forbidden");
		// A learned host is an exact name, never a pattern.
		proxy.learnEnv("web", { UNLEASH_URL: "https://*.invalid/" });
		expect(await connect("third.invalid")).toContain("403 Forbidden");
		expect(said).toEqual(
			["unleash.invalid", "other.invalid", "third.invalid"].map((host) =>
				expect.stringContaining(`Blocked outbound CONNECT to ${host}:443`),
			),
		);
	});

	it("forwards plain HTTP, and in warn mode lets a host through and says so", async () => {
		const upstream = createServer(async (req, res) => {
			const body = (await req.toArray()).join("");
			res.writeHead(201, { "x-seen": `${req.method} ${req.url} ${body}` });
			res.end();
		});
		const upstreamPort = await listenLoopback(upstream);
		closers.push(async () => void upstream.close());
		const said: string[] = [];
		const proxy = await startEgressGuardProxy(
			{ allow: [], allowHostsOf: [], mode: "warn" },
			(line) => said.push(line),
		);
		closers.push(() => proxy.close());

		const forwarded = await sendRaw(
			proxy.port,
			`POST http://127.0.0.1:${upstreamPort}/v3/send?x=1 HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 4\r\nConnection: close\r\n\r\nping`,
		);
		expect(forwarded).toContain("201 Created");
		expect(forwarded).toContain("x-seen: POST /v3/send?x=1 ping");
		expect(said).toEqual([]);

		expect(await connectVia(proxy.port, "warned.invalid")).toContain(
			"502 Bad Gateway",
		);
		expect(said).toEqual([
			expect.stringContaining(
				"Allowed (warn) outbound CONNECT to warned.invalid:443",
			),
		]);
	});

	it("rejects origin-form requests and self-proxy loops with 400", async () => {
		const proxy = await startEgressGuardProxy(
			{ allow: [], allowHostsOf: [], mode: "block" },
			() => {},
		);
		closers.push(() => proxy.close());

		const originForm = await sendRaw(
			proxy.port,
			"GET /relative HTTP/1.1\r\nHost: example.com\r\n\r\n",
		);
		expect(originForm).toContain("400 Bad Request");

		const selfHttp = await sendRaw(
			proxy.port,
			`GET http://127.0.0.1:${proxy.port}/ HTTP/1.1\r\nHost: 127.0.0.1:${proxy.port}\r\nConnection: close\r\n\r\n`,
		);
		expect(selfHttp).toContain("400 Bad Request");

		const selfConnect = await sendRaw(
			proxy.port,
			`CONNECT 127.0.0.1:${proxy.port} HTTP/1.1\r\nHost: 127.0.0.1:${proxy.port}\r\n\r\n`,
		);
		expect(selfConnect).toContain("400 Bad Request");
	});

	it("tunnels loopback CONNECT targets cleanly", async () => {
		const echo = createNetServer((socket) => {
			socket.write("pong");
			socket.end();
		});
		const echoPort = await listenLoopback(echo);
		closers.push(
			() => new Promise<void>((resolve) => echo.close(() => resolve())),
		);

		const proxy = await startEgressGuardProxy(
			{ allow: [], allowHostsOf: [], mode: "block" },
			() => {},
		);
		closers.push(() => proxy.close());

		const result = await new Promise<string>((resolve, reject) => {
			const socket = netConnect(proxy.port, "127.0.0.1", () => {
				socket.write(
					`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nHost: 127.0.0.1:${echoPort}\r\n\r\n`,
				);
			});
			let data = "";
			socket.setEncoding("utf8");
			socket.on("data", (chunk) => {
				data += chunk;
			});
			socket.on("end", () => resolve(data));
			socket.on("error", reject);
		});
		expect(result).toContain("200 Connection Established");
		expect(result).toContain("pong");
	});

	it("starts and injects proxy env for covered apps during env.start() and closes on stop()", async () => {
		const [apiPort, workerPort] = freePorts(2);
		const env = createDevEnvironment(
			{
				projectPrefix: "egress-env",
				services: {},
				egressGuard: {
					allow: ["app.unleash-hosted.com"],
					apps: ["api"],
				},
				apps: {
					api: {
						port: apiPort,
						devCommand: `${JSON.stringify(process.execPath)} -e 'Bun.serve({ port: Number(process.env.PORT), fetch: () => Response.json({ proxy: process.env.HTTP_PROXY ?? null, nodeProxy: process.env.NODE_USE_ENV_PROXY ?? null, noProxy: process.env.NO_PROXY ?? null }) });'`,
						healthEndpoint: "/",
					},
					other: {
						port: workerPort,
						devCommand: `${JSON.stringify(process.execPath)} -e 'Bun.serve({ port: Number(process.env.PORT), fetch: () => Response.json({ proxy: process.env.HTTP_PROXY ?? null }) });'`,
						healthEndpoint: "/",
					},
				},
			},
			{ root: home() },
		);

		await env.start({ watchdog: false, verbose: false });
		closers.push(() => env.stop({ verbose: false }));

		const apiRes = (await (await fetch(env.loopbackUrls.api)).json()) as {
			proxy: string | null;
			nodeProxy: string | null;
			noProxy: string | null;
		};
		expect(apiRes.proxy).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
		expect(apiRes.nodeProxy).toBe("1");
		expect(apiRes.noProxy).toContain(".localhost");

		const otherRes = (await (await fetch(env.loopbackUrls.other)).json()) as {
			proxy: string | null;
		};
		expect(otherRes.proxy).toBeNull();
	});

	it("lets a guarded app through to the host of a URL its secret holds, and no other", async () => {
		const infisical = fakeInfisical();
		infisical.projects.backend = {
			secrets: { UNLEASH_SERVER_API_URL: "https://unleash.invalid/api" },
		};

		const [adminPort] = freePorts(1);
		const env = createDevEnvironment(
			{
				projectPrefix: "egress-hosts",
				services: {},
				egressGuard: { allowHostsOf: ["UNLEASH_SERVER_API_URL"] },
				apps: {
					admin: {
						port: adminPort,
						devCommand: `${JSON.stringify(process.execPath)} -e 'Bun.serve({ port: Number(process.env.PORT), fetch: () => Response.json({ proxy: process.env.HTTPS_PROXY ?? null }) });'`,
						healthEndpoint: "/",
						secrets: { projectId: "backend", siteUrl: infisical.siteUrl },
					},
				},
			},
			{ root: home() },
		);

		await env.start({ watchdog: false, verbose: false });
		closers.push(() => env.stop({ verbose: false }));

		const { proxy } = (await (await fetch(env.loopbackUrls.admin)).json()) as {
			proxy: string;
		};
		const proxyPort = Number(new URL(proxy).port);
		expect(await connectVia(proxyPort, "unleash.invalid")).toContain(
			"502 Bad Gateway",
		);
		expect(await connectVia(proxyPort, "other.invalid")).toContain(
			"403 Forbidden",
		);
	});

	it("turns the UNDICI-EHPA warning off for a guarded app on a Node known to take the flag, and only there", async () => {
		const root = home();
		// Stand-ins for Node itself (no `#!`: a script is a version manager's
		// shim, whose version is never trusted), their versions known: the
		// run's, and one only `old` finds first.
		const fakeNode = (dir: string, version: string) => {
			mkdirSync(join(root, dir), { recursive: true });
			writeFileSync(join(root, dir, "node"), "exit 0\n", { mode: 0o755 });
			rememberNodeVersion(join(root, dir, "node"), version);
			return join(root, dir);
		};
		const runNode = fakeNode("run-node", "22.21.0");
		const oldNode = fakeNode("old-node", "18.20.0");
		const serveEnv = `${JSON.stringify(process.execPath)} -e 'Bun.serve({ port: Number(process.env.PORT), fetch: () => Response.json({ options: process.env.NODE_OPTIONS ?? null }) });'`;
		const [currentPort, oldPort] = freePorts(2);
		const env = createDevEnvironment(
			{
				projectPrefix: "egress-node-options",
				services: {},
				egressGuard: true,
				env: () => ({
					PATH: `${runNode}:${process.env.PATH}`,
					NODE_OPTIONS: "--max-old-space-size=100",
				}),
				apps: {
					current: {
						port: currentPort,
						devCommand: serveEnv,
						healthEndpoint: "/",
					},
					old: {
						port: oldPort,
						devCommand: serveEnv,
						healthEndpoint: "/",
						staticEnv: { PATH: `${oldNode}:${process.env.PATH}` },
					},
				},
			},
			{ root },
		);

		await env.start({ watchdog: false, verbose: false });
		closers.push(() => env.stop({ verbose: false }));

		const options = async (app: "current" | "old") =>
			(
				(await (await fetch(env.loopbackUrls[app])).json()) as {
					options: string | null;
				}
			).options;
		expect(await options("current")).toBe(
			"--max-old-space-size=100 --disable-warning=UNDICI-EHPA",
		);
		expect(await options("old")).toBe("--max-old-space-size=100");
	});

	it("gives a guarded task run outside a run a proxy of its own, with its allowHostsOf hosts", async () => {
		const env = createDevEnvironment(
			{
				projectPrefix: "egress-task",
				services: {},
				egressGuard: { allowHostsOf: ["UNLEASH_URL"], apps: ["admin"] },
				env: () => ({ UNLEASH_URL: "https://unleash.invalid/api" }),
				apps: { admin: { port: 4000, devCommand: false } },
			},
			{ root: home() },
		);
		const internals = internalsOf(env);

		expect(
			await internals.startTaskEgressGuard({ command: "true" }),
		).toBeUndefined();

		const guard = await internals.startTaskEgressGuard({
			command: "true",
			egressGuard: true,
		});
		if (!guard) throw new Error("Expected a guarded task");
		closers.push(() => guard.close());
		expect(guard.env.NODE_USE_ENV_PROXY).toBe("1");
		const proxyPort = Number(new URL(guard.env.HTTPS_PROXY).port);
		expect(await connectVia(proxyPort, "unleash.invalid")).toContain(
			"502 Bad Gateway",
		);
		expect(await connectVia(proxyPort, "other.invalid")).toContain(
			"403 Forbidden",
		);
	});

	it("runs a reactive task behind the run's guard when it sets egressGuard", async () => {
		const [apiPort] = freePorts(1);
		const root = home();
		const stamp = join(root, "task-proxy.txt");
		const env = createDevEnvironment(
			{
				projectPrefix: "egress-reactive",
				services: {},
				egressGuard: { apps: ["api"] },
				apps: {
					api: {
						port: apiPort,
						devCommand: `${JSON.stringify(process.execPath)} -e 'Bun.serve({ port: Number(process.env.PORT), fetch: () => new Response("ok") });'`,
						healthEndpoint: "/",
					},
				},
				tasks: {
					stamp: {
						// Written aside and renamed, so the stamp exists only once it holds the value.
						command: `printf '%s' "$HTTPS_PROXY" > ${JSON.stringify(`${stamp}.tmp`)} && mv ${JSON.stringify(`${stamp}.tmp`)} ${JSON.stringify(stamp)}`,
						onAppReady: ["api"],
						egressGuard: true,
					},
				},
			},
			{ root },
		);

		await env.start({ watchdog: false, verbose: false });
		closers.push(() => env.stop({ verbose: false }));

		await until(() => existsSync(stamp), { what: "the task's stamp" });
		expect(readFileSync(stamp, "utf8")).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
	});
});

describe("createBlockedEgressReporter", () => {
	const event = (host: string, port = 443) =>
		({ method: "CONNECT", host, port, mode: "block" }) as const;
	const allow = (host: string) =>
		`add "${host}" to egressGuard.allow to permit`;

	/** A reporter whose windows end when the test says, and what it said. */
	function reporter() {
		const said: string[] = [];
		const clock = createTestClock();
		const report = createBlockedEgressReporter(
			(line) => said.push(line),
			clock,
		);
		/** End every window open now. */
		const endWindows = () => clock.advance(10_000);
		return { report, said, endWindows };
	}

	it("says a known harmless block once, naming it", () => {
		const { report, said, endWindows } = reporter();

		report.report(event("metadata.google.internal"));
		report.report(event("METADATA.google.internal."));
		endWindows();

		expect(said).toHaveLength(1);
		expect(said[0]).toContain(
			"GCE credentials) (harmless; further calls to metadata.google.internal are not shown)",
		);
	});

	it("says a block at once, then sums its repeats in one line per window", () => {
		const { report, said, endWindows } = reporter();
		const transifex = event("api.transifex.com");

		for (let i = 0; i < 10; i++) report.report(transifex);
		report.report(event("secretmanager.googleapis.com"));
		expect(said).toEqual([
			formatBlockedEgress(transifex),
			formatBlockedEgress(event("secretmanager.googleapis.com")),
		]);

		endWindows();
		expect(said.slice(2)).toEqual([
			`Blocked outbound CONNECT to api.transifex.com:443 again (×9 within 10s; ${allow("api.transifex.com")})`,
		]);

		// Still repeating: summed again. Quiet for a window: said at once again.
		report.report(transifex);
		endWindows();
		endWindows();
		report.report(transifex);
		expect(said.slice(3)).toEqual([
			`Blocked outbound CONNECT to api.transifex.com:443 again (×1 within 10s; ${allow("api.transifex.com")})`,
			formatBlockedEgress(transifex),
		]);
	});

	it("keeps ports apart, and says what is counted when the proxy closes", () => {
		const { report, said } = reporter();

		report.report(event("api.example.com", 443));
		report.report(event("api.example.com", 80));
		report.report(event("api.example.com", 80));
		report.flush();

		expect(said).toEqual([
			formatBlockedEgress(event("api.example.com", 443)),
			formatBlockedEgress(event("api.example.com", 80)),
			`Blocked outbound CONNECT to api.example.com:80 again (×1 within 10s; ${allow("api.example.com")})`,
		]);
	});

	it("knows which hosts are harmless, and names what else may need them", () => {
		expect(harmlessEgress("169.254.169.254")).toBeDefined();
		expect(harmlessEgress("api.example.com")).toBeUndefined();
		expect(harmlessEgress("registry.npmjs.org")).toContain(
			'would need "registry.npmjs.org" in egressGuard.allow',
		);
		expect(harmlessEgress("oauth2.googleapis.com")).toContain(
			'would need "oauth2.googleapis.com" in egressGuard.allow',
		);
		expect(harmlessEgress("firestore.googleapis.com")).toBeUndefined();
	});
});
