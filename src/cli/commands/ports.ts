import { resolve } from "node:path";
import {
	containerRuntimeForEnv,
	readClaimStates,
} from "../../container-runtime";
import { tailscaleBlockPorts } from "../../core/hosts/tailscale-serve";
import {
	describeOffsetClaimOverlap,
	markOffsetClaimsReclaimed,
	offsetClaimHolder,
	offsetClaimRoot,
	offsetClaimsOf,
	overlappingOffsetClaims,
	readHeldOffsetClaims,
	readOffsetClaims,
	retireOffsetClaimsIfUnchanged,
} from "../../core/offset-claims";
import { PORT_OFFSET_STEP, pinOffset } from "../../core/port-allocation";
import {
	CLAIM_STATE_LABELS,
	formatClaimAge,
	idleClaims,
	unallocatedPortsMessage,
} from "../../core/port-exhaustion";
import {
	createPortOwnerSnapshotAsync,
	withBindProbe,
} from "../../core/process";
import { confirm, isInteractive } from "../../core/prompt";
import { findCheckoutRuns, findRunsByRoot } from "../../core/run-registry";
import { profileHostsMode } from "../../core/runtime-flags";
import { plural } from "../../core/style";
import { loadDevEnv } from "../../loader";
import type { PortAllocationMode } from "../../types";
import { BASE_EXITS, defineCommand, defineGroup } from "../command-spec";
import { parseIdleDuration } from "../duration";
import { argumentsError, CliError } from "../errors";
import * as log from "../log";

/** A valid pinned offset (step multiple in `"offset"` mode, or base port `1024..65535` in `"slab"` mode). */
export function parsePinnedOffset(
	value: string | undefined,
	portMode: PortAllocationMode = "offset",
): number {
	const offset = Number(value);
	if (portMode === "slab") {
		const isSlabBase =
			value !== undefined &&
			Number.isInteger(offset) &&
			offset >= 1024 &&
			offset <= 65535;
		if (!isSlabBase) {
			throw new CliError(
				`ports pin takes a slab base port between 1024 and 65535, e.g. 15000: got "${value ?? ""}".`,
			);
		}
		return offset;
	}

	const isStepOffset =
		value !== undefined &&
		Number.isInteger(offset) &&
		offset >= 0 &&
		offset % PORT_OFFSET_STEP === 0;

	if (!isStepOffset) {
		throw new CliError(
			`ports pin takes an offset in steps of ${PORT_OFFSET_STEP}, e.g. 2500: got "${value ?? ""}".`,
		);
	}

	return offset;
}

/**
 * `buncargo ports`: where this checkout's ports are, and every checkout's
 * offset on the machine.
 */
async function showPorts(): Promise<number> {
	const env = await loadDevEnv();
	const claims = readHeldOffsetClaims();
	const unallocated = env.portOffsetProvenance === "unallocated";

	const label = env.portMode === "slab" ? "slab" : "offset";
	log.line(
		`${env.projectName}: ${label} ${env.portOffset} (${env.portOffsetProvenance})`,
	);
	for (const [name, port] of Object.entries(
		env.ports as Record<string, number>,
	)) {
		log.line(`  ${name}: ${port}`);
	}
	if (unallocated) log.warn(unallocatedPortsMessage(env.root));

	// Which holder could give a block up is worth a runtime listing only
	// when this checkout needs one.
	const states = unallocated
		? await readClaimStates(claims).catch(() => undefined)
		: undefined;
	const now = Date.now();

	log.line();
	log.line("Offsets claimed on this machine (last used):");
	const byOffset = Object.entries(claims).sort(
		([, a], [, b]) => a.offset - b.offset,
	);
	for (const [key, claim] of byOffset) {
		const state = states ? `, ${CLAIM_STATE_LABELS[states[key]]}` : "";
		log.line(
			`  ${String(claim.offset).padStart(5)}  ${offsetClaimHolder(key, claim)} (${formatClaimAge(key, claim, now)} ago${state})`,
		);
	}
	if (unallocated) {
		log.hint(
			"`buncargo ports release --idle=7d` frees the blocks of checkouts not started for a week that have no run and no containers.",
		);
	}

	const overlaps = overlappingOffsetClaims(claims);
	if (overlaps.length > 0) {
		log.line();
		log.line(
			"Overlapping claims (`buncargo ports pin <offset>` in one of them moves it):",
		);
		for (const overlap of overlaps) {
			log.line(`  ${describeOffsetClaimOverlap(overlap)}`);
		}
	}

	return 0;
}

/**
 * `ports pin <offset>` moves this checkout to a block and keeps it there: it
 * checks every port of the block first (by binding it, so a holder `lsof`
 * cannot see counts) and claims the offset, so no other checkout is given it.
 */
async function pinPorts(value: string): Promise<number> {
	const env = await loadDevEnv();
	const offset = parsePinnedOffset(value, env.portMode);
	const runtime = containerRuntimeForEnv(env);

	// One reading for every port the new block could take.
	const owners = await createPortOwnerSnapshotAsync({ runtime });
	const result = pinOffset({
		projectPrefix: env.projectPrefix,
		root: env.root,
		projectName: env.projectName,
		services: env.services as Parameters<typeof pinOffset>[0]["services"],
		apps: env.apps as Parameters<typeof pinOffset>[0]["apps"],
		offset,
		worktreeIsolation: env.worktreeIsolation,
		portMode: env.portMode,
		runtime: runtime.name,
		getOwner: withBindProbe((port) => owners.owner(port)),
		companionPorts: tailscaleBlockPorts({
			mode: profileHostsMode(env?.hosts?.requireLocalHttps),
			hosts: env.hosts !== null,
			appNames: Object.keys(env.apps),
		}),
	});
	if ("refused" in result) {
		throw new CliError(
			result.refused,
			result.claimed
				? ["Pick another one: `buncargo ports` lists the claimed offsets."]
				: [],
		);
	}

	log.success(`Pinned ${env.projectName} to offset ${offset}.`);
	// The services' containers are recreated on the next start: their
	// published ports are part of what decides whether one is reused.
	const running = (await findRunsByRoot(env.root).catch(() => [])).length > 0;
	log.hint(
		running
			? "The run in this checkout still uses the old ports: restart it (`buncargo stop --all`, then `buncargo dev`)."
			: "The next `buncargo dev` starts on the new ports.",
	);

	return 0;
}

/** `ports release --root` kept a claim a run used after it was listed. */
const PORTS_RELEASE_REFUSED = 3;

/**
 * `buncargo ports release --root <path>`: drop another checkout's claims.
 *
 * A claim protects an idle checkout's ports and project name, so none is
 * dropped by age unless asked (`--idle`) or the range is full. One left by a
 * config its checkout no longer runs (a renamed projectPrefix, not started
 * since) refuses every other checkout under that name until it runs again or
 * is deleted; this is the way out.
 * It refuses while the checkout has a run or standing containers, and
 * touches no container or volume. Exits 3 when a run used a claim between
 * the listing and the release, which keeps that claim.
 */
async function releaseClaims(root: string, yes: boolean): Promise<number> {
	const claims = offsetClaimsOf(root);
	const keys = Object.keys(claims);
	if (keys.length === 0) {
		log.info(`${root} holds no claim. Nothing to release.`);
		return 0;
	}

	const roots = new Set(
		Object.entries(claims).map(([key, claim]) => offsetClaimRoot(key, claim)),
	);
	for (const claimRoot of roots) {
		const { live, held } = await findCheckoutRuns(claimRoot);
		const stop = `Stop it first: \`buncargo stop --all --root ${claimRoot}\`.`;

		if (live.length > 0) {
			throw new CliError(
				`${claimRoot} is running (pid ${live.map((run) => run.pid).join(", ")}), so its claims are in use.`,
				[stop],
			);
		}
		if (held.length > 0) {
			throw new CliError(
				`${claimRoot}'s containers from its last run are still standing, under the project name its claim holds.`,
				[stop],
			);
		}
	}

	log.line(`Claims of ${root}:`);
	for (const [key, claim] of Object.entries(claims)) {
		const ports = claim.ports?.length
			? `, ports ${claim.ports.join(", ")}`
			: "";
		log.line(
			`  ${offsetClaimHolder(key, claim)}: offset ${claim.offset}, project ${claim.projectName}${ports}`,
		);
	}
	log.warn(
		"Another checkout can then take these ports and run under these project names, using any volume left under them, its database included. No container or volume is touched, and the checkout's next run claims again.",
	);

	if (!yes) {
		if (!isInteractive()) {
			throw new CliError(
				`Refusing to release ${root}'s claims without a terminal.`,
				["Pass --yes if that is really meant."],
			);
		}

		const accepted = await confirm({
			question: `Release ${plural(keys.length, "claim")} of ${root}?`,
			yes: "release",
			no: "keep them",
		});
		if (!accepted) {
			log.info("Kept. Nothing was released.");
			return 0;
		}
	}

	// Only what was listed and checked: a run that started since the check
	// rewrote its claim, and keeps it.
	const released = await retireOffsetClaimsIfUnchanged(claims);
	log.success(`Released ${plural(released.length, "claim")} of ${root}.`);

	const kept = keys.length - released.length;
	if (kept === 0) return 0;

	log.warn(
		`Kept ${kept}: a run used them after they were listed. Run \`buncargo ports release --root ${root}\` again once it has stopped.`,
	);
	return PORTS_RELEASE_REFUSED;
}

/**
 * `buncargo ports release --idle=<duration>`: free the blocks of every
 * checkout not started for that long that has no run and no containers, the
 * ones a full range would reclaim first, the same way: each claim is marked
 * reclaimed and stays, so its checkout keeps its project name and its
 * volumes stay known to `prune`.
 *
 * A deleted checkout's claim is not among them: allocation already ignores
 * it, and it is the sweep's record of its volumes. A claim a run used
 * between the listing and the confirmation keeps its block.
 */
async function releaseIdleClaims(
	idleFor: { ms: number; label: string },
	yes: boolean,
): Promise<number> {
	const { label } = idleFor;
	const claims = readOffsetClaims();
	const states = await readClaimStates(claims);
	const now = Date.now();
	const stale = idleClaims(claims, states, idleFor.ms, now);
	const keys = Object.keys(stale);
	if (keys.length === 0) {
		log.info(
			`No claim is idle for longer than ${label} with no run and no containers. Nothing to release.`,
		);
		return 0;
	}

	log.line(`Claims idle for longer than ${label}:`);
	for (const [key, claim] of Object.entries(stale)) {
		log.line(
			`  ${String(claim.offset).padStart(5)}  ${offsetClaimHolder(key, claim)}: project ${claim.projectName}, last used ${formatClaimAge(key, claim, now)} ago`,
		);
	}
	log.warn(
		"Other checkouts can then take these ports. Each claim stays without its block, so its checkout keeps its project name and its database; its next run claims a block again, on new ports if this one was taken. No container or volume is touched.",
	);

	const count = plural(keys.length, "claim");
	if (!yes) {
		if (!isInteractive()) {
			throw new CliError(`Refusing to release ${count} without a terminal.`, [
				"Pass --yes if that is really meant.",
			]);
		}

		const accepted = await confirm({
			question: `Release ${count} idle for longer than ${label}?`,
			yes: "release",
			no: "keep them",
		});
		if (!accepted) {
			log.info("Kept. Nothing was released.");
			return 0;
		}
	}

	const released = await markOffsetClaimsReclaimed(
		stale,
		new Date(now).toISOString(),
	);
	log.success(`Freed the blocks of ${plural(released.length, "claim")}.`);

	const kept = keys.length - released.length;
	if (kept > 0) {
		log.hint(
			`${kept} changed since they were listed (a run started) and ${kept === 1 ? "was" : "were"} kept.`,
		);
	}

	return 0;
}

const showCommand = defineCommand({
	spec: {
		name: "ports",
		summary:
			"Show this checkout's ports and every claim; pin one, or release a stale one",
		flags: {},
	},
	exits: BASE_EXITS,
	run: () => showPorts(),
});

const pinCommand = defineCommand({
	spec: {
		name: "ports pin",
		summary: "Keep this checkout on one offset from now on",
		flags: {},
		args: [
			{
				name: "<offset>",
				description: "A multiple of the offset step, e.g. 2500",
				required: true,
			},
		],
		examples: [
			{
				command: "buncargo ports pin 2500",
				description: "Keep this checkout on offset 2500 from now on",
			},
		],
	},
	exits: BASE_EXITS,
	run: ({ positionals: [offset] }) => pinPorts(offset),
});

const releaseCommand = defineCommand({
	spec: {
		name: "ports release",
		usage: "ports release (--root=<path> | --idle=<duration>) [--yes]",
		summary: "Drop claims on ports and project names",
		flags: {
			root: {
				kind: "string",
				value: "<path>",
				description: "The checkout whose claims to drop",
			},
			idle: {
				kind: "string",
				value: "<duration>",
				description:
					"Free the blocks of checkouts idle longer than this (7d, 12h; a bare number is days) with no run and no containers; each keeps its project name. Deleted checkouts' claims are left to the sweep",
			},
			yes: {
				kind: "boolean",
				description: "Skip the confirmation (for scripts)",
			},
		},
		examples: [
			{
				command: "buncargo ports release --root ../old-worktree",
				description:
					"Drop another checkout's claims on its ports and project name",
			},
			{
				command: "buncargo ports release --idle=7d",
				description:
					"Free the blocks of every checkout not started for a week, with no run and no containers",
			},
		],
	},
	exits: {
		...BASE_EXITS,
		[PORTS_RELEASE_REFUSED]: "a run started there meanwhile kept a claim",
	},
	run: ({ values: { root, idle, yes } }) => {
		const idleFor = idle === undefined ? undefined : parseIdleDuration(idle);
		const problems: string[] = [];
		if ((root === undefined) === (idle === undefined)) {
			problems.push(
				"ports release needs either the checkout (--root <path>) or an idle time (--idle=7d).",
			);
		}
		if (idle !== undefined && idleFor === undefined) {
			problems.push(
				`--idle takes a duration such as 7d, 12h or 30m (a bare number is days): got "${idle}".`,
			);
		}
		if (problems.length > 0) throw argumentsError(problems, "ports release");

		if (root !== undefined) return releaseClaims(resolve(root), yes);
		if (idleFor !== undefined) return releaseIdleClaims(idleFor, yes);
		return 0;
	},
});

export const portsCommand = defineGroup({
	spec: {
		name: "ports",
		usage: "ports [pin <offset> | release [options]]",
		summary:
			"Show this checkout's ports and every claim; pin one, or release a stale one",
	},
	subcommands: { pin: pinCommand, release: releaseCommand },
	fallback: showCommand,
});
