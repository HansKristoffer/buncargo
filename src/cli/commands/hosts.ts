import {
	describeLoopbackHijack,
	identityRouteOwners,
	loadHostRoutes,
	OUTDATED_DAEMON_MESSAGE,
	pruneHostRoutes,
	readHostsDaemonHealth,
	reloadAge,
	runHostsInstall,
	runHostsUninstall,
	syncHostsFile,
	unservedHostnames,
} from "../../core/hosts";
import { browserTrustWarnings } from "../../core/hosts/browser-trust";
import { runHostsDaemon } from "../../core/hosts/daemon";
import {
	getCaPath,
	isCaTrusted,
	resolvedMkcertPath,
} from "../../core/hosts/mkcert";
import { HOSTS_HTTPS_PORT } from "../../core/hosts/protocol";
import {
	describeStaleHostsService,
	isHostsServiceInstalled,
	readHostsServiceManifest,
} from "../../core/hosts/service";
import { describePortSquatter } from "../../core/hosts/squatter";
import {
	describeTailscaleServeEntries,
	sweepTailscaleServe,
	tailscaleServeDeps,
} from "../../core/hosts/tailscale-serve";
import { hostsMode } from "../../core/runtime-flags";
import { plural } from "../../core/style";
import {
	type AnyCommand,
	BASE_EXITS,
	defineCommand,
	defineGroup,
} from "../command-spec";
import * as log from "../log";

/** A `hosts` subcommand with no arguments. */
function hostsStep(
	name: string,
	summary: string,
	run: () => Promise<void> | void,
): AnyCommand {
	return defineCommand({
		spec: { name: `hosts ${name}`, summary, flags: {} },
		exits: BASE_EXITS,
		run: async () => {
			await run();
			return 0;
		},
	});
}

const statusCommand = hostsStep(
	"status",
	"Daemon health, CA, and active routes",
	() => printHostsStatus(),
);

export const hostsCommand = defineGroup({
	spec: { name: "hosts", summary: "Named .localhost URLs" },
	subcommands: {
		// Always reloads the service: this is the command users are told to run
		// when named hosts are broken, so it has to replace a stale daemon.
		// Never a newer one without --force: another project installed it.
		install: defineCommand({
			spec: {
				name: "hosts install",
				summary: "One-time CA + :443 proxy (non-interactive)",
				flags: {
					force: {
						kind: "boolean",
						description:
							"Replace the service even when a newer buncargo installed it",
					},
				},
			},
			exits: BASE_EXITS,
			run: async ({ values }) => {
				const notes = await runHostsInstall({
					reinstallService: true,
					force: values.force,
				});
				for (const note of notes) log.warn(note);
				log.done("Named hosts are ready");
				return 0;
			},
		}),
		status: statusCommand,
		sync: hostsStep(
			"sync",
			"Rewrite the /etc/hosts buncargo block",
			async () => {
				const routes = await pruneHostRoutes();
				syncHostsFile(routes.map((route) => route.hostname));
				log.done(`Synced ${plural(routes.length, "hostname")} to /etc/hosts`);
			},
		),
		prune: hostsStep(
			"prune",
			"Drop routes whose owner process is gone",
			async () => {
				const before = (await loadHostRoutes()).length;
				// By identity: this is what retires a route whose pid a reboot
				// handed to another process.
				const after = await pruneHostRoutes({
					owners: identityRouteOwners,
				});
				const removed = before - after.length;
				log.done(`Pruned ${plural(removed, "stale route")}`);
				const serve = await sweepTailscaleServe(tailscaleServeDeps());
				for (const line of serve.removed) log.done(line);
				for (const line of serve.failures) log.warn(line);
			},
		),
		uninstall: hostsStep(
			"uninstall",
			"Remove named hosts from this machine",
			async () => {
				const warnings = await runHostsUninstall();
				for (const warning of warnings) log.warn(warning);
				log.done("Named hosts were removed from this machine");
			},
		),
		daemon: defineCommand({
			spec: {
				name: "hosts daemon",
				summary: "Run the loopback HTTPS proxy in the foreground",
				flags: {
					service: {
						kind: "boolean",
						description: "Run as the installed service (launchd, systemd)",
					},
				},
			},
			exits: BASE_EXITS,
			run: async ({ values }) => {
				await runHostsDaemon({ service: values.service });
				return 0;
			},
		}),
	},
	fallback: statusCommand,
});

async function printHostsStatus(): Promise<void> {
	const mode = hostsMode();
	log.line(`mode: ${mode}`);
	if (mode === "tailscale") {
		await printTailscaleStatus();
		return;
	}

	const health = await readHostsDaemonHealth();
	const mkcertPath = resolvedMkcertPath();

	let daemonState = "healthy";
	if (!health) daemonState = "down";
	else if (health.outdated) daemonState = "outdated";
	log.line(`daemon: ${daemonState}`);

	if (health?.outdated) {
		log.line(`  ${OUTDATED_DAEMON_MESSAGE}`);
	} else if (health) {
		log.line(`  protocol: ${health.protocol}`);
		const age = reloadAge(health);
		const stale = age.stalled ? "  (stale)" : "";
		log.line(`  refreshed: ${age.seconds}s ago${stale}`);
		// Routes the previous leaf misses show below as not served; this is why.
		if (health.bindError) {
			log.line(`  certificate: cannot load the new one (${health.bindError})`);
		}
	}

	log.line(`service: ${isHostsServiceInstalled() ? "installed" : "missing"}`);
	const manifest = readHostsServiceManifest();
	if (manifest) {
		log.line(
			`  buncargo: ${manifest.buncargoVersion} (protocol ${manifest.protocol})`,
		);
		log.line(`  exec: ${[manifest.program, ...manifest.args].join(" ")}`);
	}

	log.line(`mkcert: ${mkcertPath ?? "missing"}`);
	const stale = describeStaleHostsService();
	if (stale) {
		log.line(`  stale: ${stale}`);
	}

	const caPath = getCaPath();
	let ca = "missing";
	if (caPath) ca = isCaTrusted() ? caPath : `${caPath} (not trusted)`;
	log.line(`ca: ${ca}`);
	for (const warning of browserTrustWarnings(caPath)) log.warn(warning);

	// Down: who holds the daemon's port. Up: whether loopback traffic reaches it.
	const portProblem = health
		? await describeLoopbackHijack()
		: describePortSquatter(HOSTS_HTTPS_PORT);
	if (portProblem) {
		log.line(`port: ${portProblem}`);
	}

	const routes = await pruneHostRoutes();
	log.line();
	log.line("routes:");
	if (routes.length === 0) {
		log.line("  (none)");
		return;
	}

	// Marked per route rather than summarized: the registry and the daemon
	// disagreeing is invisible from either side alone, and it is the difference
	// between a working named URL and a 404 from our own proxy.
	const unserved = new Set(
		unservedHostnames(
			health,
			routes.map((route) => route.hostname),
		),
	);
	for (const route of routes) {
		const owner = route.kind === "app" ? `pid ${route.pid}` : "static";
		const mark = unserved.has(route.hostname)
			? "  ← not served by the daemon"
			: "";

		log.line(
			`  ${route.hostname} → :${route.port}  (${route.kind}:${route.name}, ${owner})${mark}`,
		);
	}
}

/** Tailscale mode: every serve entry buncargo recorded, and whether Tailscale still has it. */
async function printTailscaleStatus(): Promise<void> {
	const entries = await describeTailscaleServeEntries(tailscaleServeDeps());
	log.line();
	log.line("tailscale serve:");

	if (entries.length === 0) log.line("  (none)");
	for (const entry of entries) log.line(`  ${entry}`);
}
