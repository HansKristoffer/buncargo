import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { resolveApps } from "../config/resolve";
import { isPortInUse } from "../core/process";
import { freePorts, until } from "../core/test-env.testing";
import {
	shouldOfferTakeover,
	stopRunningApps,
	takeoverCandidates,
	takesOver,
} from "./takeover";

describe("takeoverCandidates", () => {
	it("keeps a reused app this run could serve itself", () => {
		const reused = resolveApps({
			api: { port: 3000, devCommand: "bun run dev" },
		});
		expect(takeoverCandidates(reused)).toEqual(reused);
	});

	it("skips an app buncargo does not spawn", () => {
		// Stopping its port would leave it down rather than move it here.
		const reused = resolveApps({
			worker: { port: 4000, devCommand: false },
		});
		expect(takeoverCandidates(reused)).toEqual({});
	});
});

describe("stopRunningApps", () => {
	const stopApi = (port: number) =>
		stopRunningApps(
			resolveApps({ api: { port, devCommand: "bun run dev" } }),
			{ api: port },
			{ root: process.cwd(), runtime: undefined },
		);

	it("frees a port held by another dev server", async () => {
		const [port] = freePorts(1);
		const child = spawn(
			"bun",
			["-e", `Bun.serve({ port: ${port}, fetch: () => new Response("hi") })`],
			{ detached: true, stdio: "ignore" },
		);
		try {
			await until(() => isPortInUse(port), { what: "the dev server" });

			expect(await stopApi(port)).toEqual(["api"]);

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
		expect(await stopApi(port)).toEqual([]);
	});
});

describe("the takeover decision", () => {
	it("covers every app with --takeover and only the accepted ones without", () => {
		expect(takesOver("all", "api")).toBe(true);
		expect(takesOver(new Set(["api"]), "api")).toBe(true);
		expect(takesOver(new Set(["api"]), "web")).toBe(false);
	});

	const offer = (
		overrides: Partial<Parameters<typeof shouldOfferTakeover>[0]> = {},
	) =>
		shouldOfferTakeover({
			decision: new Set(),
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
		expect(offer({ decision: "all" })).toBe(false);
	});
});
