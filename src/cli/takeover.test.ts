import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { resolveApp, resolveApps } from "../config/resolve";
import { isPortInUse } from "../core/process";
import { freePorts } from "../core/test-env.testing";
import {
	acceptTakeover,
	initialTakeover,
	shouldOfferTakeover,
	stopRunningApps,
	takeoverCandidates,
	takesOver,
} from "./takeover";

describe("takeoverCandidates", () => {
	const ports = { api: 3000, web: 5173, worker: 4000 };

	it("keeps a reused app this run could serve itself", () => {
		const reused = resolveApps({
			api: { port: 3000, devCommand: "bun run dev" },
		});
		expect(takeoverCandidates(reused, ports).names).toEqual(["api"]);
	});

	it("skips an app buncargo does not spawn", () => {
		// Stopping its port would leave it down rather than move it here.
		const reused = resolveApps({
			worker: { port: 4000, devCommand: false },
		});
		expect(takeoverCandidates(reused, ports).names).toEqual([]);
	});

	it("skips an app with no allocated port", () => {
		const reused = resolveApps({
			ghost: { port: 9999, devCommand: "bun run dev" },
		});
		expect(takeoverCandidates(reused, ports).names).toEqual([]);
	});

	it("carries the app config through for the spawner", () => {
		const api = resolveApp({ port: 3000, devCommand: "bun run dev" });
		expect(takeoverCandidates({ api }, ports).apps.api).toBe(api);
	});
});

describe("stopRunningApps", () => {
	const stopOptions = {
		root: process.cwd(),
		apps: {},
		runtime: undefined,
		skipContainers: true,
	};

	it("frees a port held by another dev server", async () => {
		const [port] = freePorts(1);
		const child = spawn(
			"bun",
			["-e", `Bun.serve({ port: ${port}, fetch: () => new Response("hi") })`],
			{ detached: true, stdio: "ignore" },
		);
		try {
			const deadline = Date.now() + 5000;
			while (Date.now() < deadline && !isPortInUse(port)) {
				await Bun.sleep(50);
			}
			expect(isPortInUse(port)).toBe(true);

			expect(
				await stopRunningApps(["api"], { api: port }, stopOptions),
			).toEqual(["api"]);

			expect(isPortInUse(port)).toBe(false);
		} finally {
			try {
				if (child.pid) process.kill(child.pid, "SIGKILL");
			} catch {
				// already gone
			}
		}
	});

	it("reports nothing when the other run already exited", async () => {
		const [port] = freePorts(1);
		expect(await stopRunningApps(["api"], { api: port }, stopOptions)).toEqual(
			[],
		);
	});
});

describe("the takeover decision", () => {
	it("covers every app with --takeover and only the accepted ones without", () => {
		expect(takesOver(initialTakeover(true), "api")).toBe(true);

		const none = initialTakeover(false);
		expect(takesOver(none, "api")).toBe(false);

		const accepted = acceptTakeover(none, ["api"]);
		expect(takesOver(accepted, "api")).toBe(true);
		expect(takesOver(accepted, "web")).toBe(false);
		expect(takesOver(acceptTakeover(accepted, ["web"]), "api")).toBe(true);
	});

	const offer = (
		overrides: Partial<Parameters<typeof shouldOfferTakeover>[0]> = {},
	) =>
		shouldOfferTakeover({
			decision: { kind: "none" },
			nothingToSpawn: true,
			candidates: 1,
			pendingTunnels: false,
			inheritsPublicUrls: false,
			sharing: false,
			...overrides,
		});

	it("offers it when every selected app runs elsewhere", () => {
		expect(offer()).toBe(true);
	});

	it("does not offer what would stop the tunnels its public URLs come from", () => {
		expect(offer({ inheritsPublicUrls: true })).toBe(false);
	});

	it("does not offer it with nothing to take over or work of its own", () => {
		expect(offer({ candidates: 0 })).toBe(false);
		expect(offer({ nothingToSpawn: false })).toBe(false);
		expect(offer({ pendingTunnels: true })).toBe(false);
		expect(offer({ sharing: true })).toBe(false);
		expect(offer({ decision: { kind: "all" } })).toBe(false);
	});
});
