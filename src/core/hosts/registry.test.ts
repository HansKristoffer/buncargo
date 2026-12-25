import { describe, expect, it } from "bun:test";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { readProcessIdentity } from "../process-identity";
import { envWith, useTempHome } from "../test-env.testing";
import { getRoutesPath } from "./paths";
import {
	type AppHostsRoute,
	classifyRouteClaim,
	clearHostRoutes,
	type HostsRoute,
	liveNamedHosts,
	loadHostRoutes,
	pidRouteOwners,
	pruneHostRoutes,
	removeHostRoutes,
	routesAfterWithdraw,
	routesDownRemoves,
	routesFromPlan,
	upsertHostRoutes,
} from "./registry";
import { identityRouteOwners } from "./route-owners";

const home = useTempHome();

/** The path of the test's own `routes.json`, holding what no JSON parser takes. */
async function corruptRegistry(): Promise<string> {
	const path = getRoutesPath();
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, "{ not json");
	return path;
}

/** An app route for `web.demo.localhost`, owned by this test process. */
function appRoute(overrides: Partial<AppHostsRoute> = {}): AppHostsRoute {
	return {
		hostname: "web.demo.localhost",
		port: 3000,
		kind: "app",
		name: "web",
		root: "/repo",
		pid: process.pid,
		...overrides,
	};
}

function serviceRoute(overrides: { root?: string } = {}): HostsRoute {
	return {
		hostname: "mail.demo.localhost",
		port: 8025,
		kind: "service",
		name: "mailpit",
		root: "/repo",
		...overrides,
	};
}

describe("hosts registry", () => {
	it("takes over a route whose owner pid is dead", async () => {
		await upsertHostRoutes([appRoute({ root: "/old", pid: 99999999 })], {
			owners: pidRouteOwners,
		});
		await upsertHostRoutes([appRoute({ root: "/new", port: 3100 })], {
			owners: pidRouteOwners,
		});

		const routes = await loadHostRoutes();
		expect(routes[0]?.port).toBe(3100);
		expect(routes[0]?.root).toBe("/new");
	});

	it("registers the rest of the plan and names the checkout holding a hostname", async () => {
		const at = (name: string, root: string) =>
			appRoute({ hostname: `${name}.serpier.localhost`, name, root });
		await upsertHostRoutes([at("api", "/a")], { owners: pidRouteOwners });

		const conflicts = await upsertHostRoutes(
			[at("api", "/b"), at("web", "/b")],
			// A takeover is within one checkout; it never crosses projects.
			{ takeover: new Set(["api"]), owners: pidRouteOwners },
		);

		expect(conflicts.map((conflict) => conflict.message)).toEqual([
			`api.serpier.localhost is already registered by /a (pid ${process.pid}). Run \`buncargo stop\` in that checkout, or give one of the projects a different \`projectPrefix\`.`,
		]);
		const routes = await loadHostRoutes();
		expect(routes.map((route) => [route.hostname, route.root]).sort()).toEqual([
			["api.serpier.localhost", "/a"],
			["web.serpier.localhost", "/b"],
		]);
	});

	it("prunes dead-pid routes and keeps static service routes", async () => {
		const dir = home();
		await upsertHostRoutes(
			[appRoute({ pid: 99999999 }), serviceRoute({ root: dir })],
			{
				owners: pidRouteOwners,
			},
		);

		const pruned = await pruneHostRoutes();
		expect(pruned.map((route) => route.hostname)).toEqual([
			"mail.demo.localhost",
		]);
	});

	// The second run must not become the owner: `releaseNamedHosts` filters by
	// pid, so the route has to disappear when the run that owns the servers
	// exits, not when the reusing run does.
	it("keeps the first run as owner when a second run registers the same route", async () => {
		const route = appRoute();
		await upsertHostRoutes([route], { owners: pidRouteOwners });
		await upsertHostRoutes([{ ...route, pid: process.pid + 1 }], {
			owners: pidRouteOwners,
		});

		const saved = await loadHostRoutes();
		expect(saved).toMatchObject([{ pid: process.pid }]);
	});

	// The first `buncargo dev` outlives its server, and on exit releases the
	// routes carrying its pid.
	it("moves a taken-over route to the new run and leaves the rest", async () => {
		const first = process.pid;
		const second = process.pid + 1;
		const api = appRoute({
			hostname: "api.demo.localhost",
			name: "api",
			pid: first,
		});
		const web = appRoute({ pid: first, port: 3001 });
		await upsertHostRoutes([api, web], { owners: pidRouteOwners });
		await upsertHostRoutes(
			[
				{ ...api, pid: second },
				{ ...web, pid: second },
			],
			{ takeover: new Set(["api"]), owners: pidRouteOwners },
		);
		await removeHostRoutes(
			(route) => route.kind === "app" && route.pid === first,
		);

		expect(await loadHostRoutes()).toMatchObject([
			{ name: "api", pid: second },
		]);
	});

	it("drops a static route whose checkout has been deleted", async () => {
		await upsertHostRoutes([serviceRoute({ root: "/repo/worktrees/gone" })], {
			owners: pidRouteOwners,
		});

		const pruned = await pruneHostRoutes();
		expect(pruned).toEqual([]);
	});
});

describe("classifyRouteClaim", () => {
	const base = appRoute({ pid: 100 });

	it("refuses a different project", () => {
		expect(
			classifyRouteClaim(base, { ...base, root: "/other", pid: 200 }),
		).toBe("conflict");
	});

	it("refreshes the same run's own route", () => {
		expect(classifyRouteClaim(base, { ...base, port: 3001 })).toBe("take");
	});

	it("leaves the live owner in place for a second run of the same checkout", () => {
		expect(classifyRouteClaim(base, { ...base, pid: 200 })).toBe("keep");
	});

	it("hands the route to a run that took over its server", () => {
		expect(
			classifyRouteClaim(base, { ...base, pid: 200 }, { takeover: true }),
		).toBe("take");
	});

	// Same checkout but a different port is a real disagreement: one of the two
	// would be advertising a hostname pointing at the other's server.
	it("refuses the same checkout pointing the hostname elsewhere", () => {
		expect(classifyRouteClaim(base, { ...base, pid: 200, port: 3999 })).toBe(
			"conflict",
		);
	});

	it("refreshes a static service route registered twice", () => {
		expect(classifyRouteClaim(serviceRoute(), serviceRoute())).toBe("take");
	});
});

describe("concurrent registration", () => {
	function routeFor(index: number): HostsRoute {
		return appRoute({
			hostname: `app.proj${index}.localhost`,
			port: 3000 + index,
			root: `/repo${index}`,
		});
	}

	it("keeps every route when registrations overlap", async () => {
		const routes = Array.from({ length: 8 }, (_, i) => routeFor(i));
		await Promise.all(
			routes.map((route) =>
				upsertHostRoutes([route], { owners: pidRouteOwners }),
			),
		);

		const saved = await loadHostRoutes();
		expect(saved.map((route) => route.hostname).sort()).toEqual(
			routes.map((route) => route.hostname).sort(),
		);
	});

	// Static (pid-less) routes, so the assertion measures only the lock: a child
	// that registered with its own pid would be pruned as soon as it exited.
	it("keeps every route when separate processes register at once", async () => {
		const dir = home();
		const modulePath = join(import.meta.dir, "registry.ts");
		const script = `
			const { pidRouteOwners, upsertHostRoutes } = await import(${JSON.stringify(modulePath)});
			const index = Number(process.env.ROUTE_INDEX);
			await upsertHostRoutes(
				[{
					hostname: \`mailpit.proj\${index}.localhost\`,
					port: 8025 + index,
					kind: "service",
					name: "mailpit",
					root: process.env.ROUTES_ROOT,
				}],
				{ owners: pidRouteOwners },
			);
		`;

		const exits = await Promise.all(
			Array.from(
				{ length: 6 },
				(_, index) =>
					Bun.spawn(["bun", "-e", script], {
						env: envWith({
							ROUTE_INDEX: String(index),
							// A real directory: a static route whose checkout is
							// gone is pruned, which would hide the lock this
							// test is measuring.
							ROUTES_ROOT: dir,
						}),
						stdout: "ignore",
						stderr: "pipe",
					}).exited,
			),
		);
		expect(exits).toEqual([0, 0, 0, 0, 0, 0]);

		const saved = await loadHostRoutes();
		expect(saved).toHaveLength(6);
	});
});

describe("registry writers", () => {
	it("refuses to rewrite a registry it cannot read", async () => {
		const path = await corruptRegistry();
		await expect(
			upsertHostRoutes([appRoute()], { owners: pidRouteOwners }),
		).rejects.toThrow("fix or delete it");
		await expect(removeHostRoutes(() => true)).rejects.toThrow(
			"fix or delete it",
		);
		expect(await readFile(path, "utf-8")).toBe("{ not json");
	});

	it("clears an unreadable registry on uninstall, keeping a recovery copy", async () => {
		const path = await corruptRegistry();
		await clearHostRoutes();
		expect(await loadHostRoutes()).toEqual([]);
		expect(
			(await readdir(dirname(path))).some((name) =>
				name.includes(".recovery-"),
			),
		).toBe(true);
	});

	// As after a reboot.
	it("takes a hostname whose owner's pid now belongs to another process", async () => {
		await upsertHostRoutes(
			[appRoute({ pid: process.ppid, processIdentity: "v2:a-dead-run" })],
			{ owners: pidRouteOwners },
		);
		await upsertHostRoutes([appRoute({ port: 4000 })], {
			owners: identityRouteOwners,
		});
		expect(await loadHostRoutes()).toMatchObject([
			{ hostname: "web.demo.localhost", port: 4000, pid: process.pid },
		]);
	});

	it("still refuses a live owner whose identity matches", async () => {
		await upsertHostRoutes(
			[
				appRoute({
					pid: process.pid,
					processIdentity: readProcessIdentity(process.pid),
					root: "/other",
				}),
			],
			{ owners: pidRouteOwners },
		);
		const conflicts = await upsertHostRoutes(
			[appRoute({ pid: process.ppid })],
			{
				owners: identityRouteOwners,
			},
		);
		expect(conflicts).toMatchObject([
			{ message: expect.stringContaining("already registered by /other") },
		]);
		expect(await loadHostRoutes()).toMatchObject([{ root: "/other" }]);
	});

	it("records the owner's identity with an app route", () => {
		const [app] = routesFromPlan(
			[
				{
					kind: "app",
					name: "web",
					hostname: "web.demo.localhost",
					baseHostname: "web.demo.localhost",
					targetPort: 3000,
				},
			],
			{ root: "/repo", pid: process.pid, processIdentity: "v2:abc" },
		);
		expect(app).toMatchObject({ processIdentity: "v2:abc" });
	});

	// Another live run of the checkout may still serve its apps.
	it("takes only the checkout's service routes down with dev --down", () => {
		const removes = routesDownRemoves("/repo");
		expect(removes(serviceRoute())).toBe(true);
		expect(removes(appRoute())).toBe(false);
		expect(removes(serviceRoute({ root: "/other" }))).toBe(false);
	});
});

describe("liveNamedHosts", () => {
	const web = {
		kind: "app" as const,
		name: "web",
		hostname: "web.demo.localhost",
		baseHostname: "web.demo.localhost",
		targetPort: 3000,
	};
	const plan = [web];
	const registered = (overrides: Partial<AppHostsRoute> = {}) =>
		appRoute({ pid: 10, ...overrides });
	const ownerAlive = (alive: number[]) => (route: AppHostsRoute) =>
		alive.includes(route.pid);
	const live = (routes: HostsRoute[], alive = [10]) =>
		liveNamedHosts({
			root: "/repo",
			plan,
			routes,
			ownerAlive: ownerAlive(alive),
		}).length > 0;

	it("is live while a running owner registered the hostname for this checkout", () => {
		expect(live([registered()])).toBe(true);
	});

	it("is not live from the plan alone", () => {
		expect(live([])).toBe(false);
		expect(live([registered()], [])).toBe(false);
		expect(live([registered({ port: 4000 })])).toBe(false);
		expect(live([registered({ root: "/other" })])).toBe(false);
	});

	it("answers per entry, so one missing route leaves the others named", () => {
		const api = {
			...web,
			name: "api",
			hostname: "api.demo.localhost",
			baseHostname: "api.demo.localhost",
			targetPort: 4000,
		};
		const result = liveNamedHosts({
			root: "/repo",
			plan: [web, api],
			routes: [registered()],
			ownerAlive: ownerAlive([10]),
		});
		expect(result.map((entry) => entry.name)).toEqual(["web"]);
	});
});

describe("routesAfterWithdraw", () => {
	const own = appRoute();
	const service = serviceRoute();
	const elsewhere = appRoute({ root: "/other" });

	it("takes out the run's own routes and its checkout's service routes", () => {
		expect(
			routesAfterWithdraw([own, service, elsewhere], {
				root: "/repo",
				pid: process.pid,
			}),
		).toEqual([elsewhere]);
	});

	it("leaves the service routes to another live run of the checkout", () => {
		const other = appRoute({
			hostname: "api.demo.localhost",
			pid: process.ppid,
		});
		expect(
			routesAfterWithdraw([own, service, other], {
				root: "/repo",
				pid: process.pid,
			}),
		).toEqual([service, other]);
	});
});
