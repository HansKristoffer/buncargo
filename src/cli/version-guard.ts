import { existsSync, realpathSync, statSync, writeSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { isRecord, typedSwitch } from "hanzio";
import {
	detectPackageManager,
	findLockfile,
	type PackageJson,
	readPackageJson,
} from "../core/package-manager";
import {
	isInstallingCheckout,
	REEXEC_ENV,
	reexecedFrom,
	SKIP_INSTALL_ENV,
	skipsCheckoutInstall,
} from "../core/runtime-flags";
import { buncargoPackage, findBuncargoPackage } from "../core/version";
import { CliError } from "./errors";
import { readInstallStamp, stampMatchesLockfile } from "./install-stamp";

// Run the project's own buncargo, never whichever one is on `PATH`: `bunx
// buncargo` without `node_modules/.bin` falls through to a global install. The
// hand-over and install rules are in docs/internals/cli.md.

type VersionGuard =
	| { kind: "run" }
	| { kind: "reexec"; entry: string; version: string }
	| {
			kind: "not-installed";
			packageJson: string;
			reason: string;
			/** The workspace root that installs it: the nearest directory with a lockfile. */
			lockfileDir?: string;
	  };

function listsBuncargo(pkg: PackageJson): boolean {
	return [pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies].some(
		(deps) => isRecord(deps) && "buncargo" in deps,
	);
}

function binEntry(pkg: PackageJson): string | undefined {
	if (typeof pkg.bin === "string") return pkg.bin;
	if (isRecord(pkg.bin) && typeof pkg.bin.buncargo === "string") {
		return pkg.bin.buncargo;
	}
	return undefined;
}

/** A checkout whose dependencies an install has to bring up to date first. */
export interface InstallNeed {
	/** The directory holding the lockfile: the workspace root. */
	dir: string;
	/** No `node_modules` at all, rather than one installed from another lockfile. */
	missing: boolean;
	reason: string;
}

/**
 * Whether the dependencies in `dir` (which holds a lockfile) predate it, by the
 * hash buncargo last installed from. Without that stamp (an install by hand),
 * by the `node_modules` directory's own time.
 */
export function installNeed(
	dir: string,
	checkStale = true,
): InstallNeed | undefined {
	const found = findLockfile(dir);
	const lock = found && statSync(found.path, { throwIfNoEntry: false });
	if (!lock) return undefined;

	const modules = statSync(join(dir, "node_modules"), {
		throwIfNoEntry: false,
	});
	if (!modules) {
		return { dir, missing: true, reason: "node_modules is missing" };
	}

	if (!checkStale) return undefined;

	const stamp = readInstallStamp(dir);
	const stale =
		stamp === undefined
			? lock.mtimeMs > modules.mtimeMs
			: !stampMatchesLockfile(stamp, found.path, lock);
	if (!stale) return undefined;

	return {
		dir,
		missing: false,
		reason: `${found.name} changed since node_modules was installed`,
	};
}

/**
 * The commands that run the project's own code, which stale dependencies break.
 * Not `predeploy`: a deploy image's install layer comes from a cache older than
 * its lockfile, and a deploy installs nothing.
 */
const PROJECT_COMMANDS = new Set([
	"dev",
	"start",
	"up",
	"run",
	"exec",
	"slot",
	"prisma",
	"build",
	"generate",
	"typecheck",
	"check",
	"ci",
	"setup",
]);

/** Whether `args` (after `buncargo`) is worth bringing stale dependencies up to date for. */
export function refreshesStaleInstall(args: readonly string[]): boolean {
	const [command = ""] = args;
	const asksForHelp = args.includes("--help") || args.includes("-h");
	const tearsDown = args.includes("--down");
	return PROJECT_COMMANDS.has(command) && !asksForHelp && !tearsDown;
}

/**
 * The install a buncargo project needs before `args` runs, in the first
 * directory with a lockfile from `cwd` up. Missing dependencies install for
 * every command, stale ones only for {@link refreshesStaleInstall}.
 */
export function decideInstall(
	cwd: string,
	args: readonly string[],
): InstallNeed | undefined {
	let declared = false;
	const checkStale = refreshesStaleInstall(args);

	for (let dir = cwd; ; dir = dirname(dir)) {
		const project = readPackageJson(dir);

		// buncargo's own repository lists itself; that is not a project using it.
		if (project && project.name !== "buncargo" && listsBuncargo(project)) {
			declared = true;
		}

		if (project && findLockfile(dir)) {
			return declared ? installNeed(dir, checkStale) : undefined;
		}

		if (existsSync(join(dir, ".git")) || dirname(dir) === dir) return undefined;
	}
}

/**
 * What to do, from `cwd` up to the repository root: the first
 * `node_modules/buncargo` decides, and a `package.json` that lists buncargo
 * with none installed is an error.
 */
export function decideVersionGuard(
	cwd: string,
	running: { version: string; root: string },
): VersionGuard {
	let declared: string | undefined;
	let lockfileDir: string | undefined;

	for (let dir = cwd; ; dir = dirname(dir)) {
		const installed = join(dir, "node_modules", "buncargo");
		const pkg = readPackageJson(installed);

		if (pkg) {
			const isRunningCopy =
				pkg.version === running.version ||
				realpathSync(installed) === realpathSync(running.root);
			if (isRunningCopy) return { kind: "run" };

			const bin = binEntry(pkg);
			const entry = bin ? join(installed, bin) : undefined;
			if (!entry || !existsSync(entry)) {
				return {
					kind: "not-installed",
					packageJson: join(installed, "package.json"),
					reason: `its CLI (${bin ?? "bin"}) is missing`,
					...(findLockfile(dir) ? { lockfileDir: dir } : {}),
				};
			}

			return { kind: "reexec", entry, version: String(pkg.version) };
		}

		const projectPackage = join(dir, "package.json");
		const project = readPackageJson(dir);
		if (project && project.name !== "buncargo" && listsBuncargo(project)) {
			declared ??= projectPackage;
		}
		if (declared && findLockfile(dir)) lockfileDir ??= dir;

		// A project's dependencies live inside its repository.
		if (existsSync(join(dir, ".git")) || dirname(dir) === dir) break;
	}

	return declared
		? {
				kind: "not-installed",
				packageJson: declared,
				reason: "not installed",
				...(lockfileDir ? { lockfileDir } : {}),
			}
		: { kind: "run" };
}

/**
 * The error for a project buncargo that is not installed, with the workspace
 * root's install command, not a sub-package's.
 */
export function notInstalledError(
	notInstalled: Extract<VersionGuard, { kind: "not-installed" }>,
	running: { version: string; root: string },
	cwd: string,
): CliError {
	const where = relative(cwd, notInstalled.packageJson);
	const pkgDir = dirname(notInstalled.packageJson);
	const checkoutDir =
		basename(pkgDir) === "buncargo" &&
		basename(dirname(pkgDir)) === "node_modules"
			? dirname(dirname(pkgDir))
			: pkgDir;
	const manager = detectPackageManager(notInstalled.lockfileDir ?? checkoutDir);
	const message = `This project's buncargo (${where}) is ${notInstalled.reason}, so buncargo ${running.version} from ${running.root} will not run in its place.`;
	return new CliError(message, [
		`Run \`${manager.installCommand}\`, then run the command again.`,
	]);
}

/**
 * Install a checkout that needs it, then hand over to the project's buncargo,
 * or stop when it is listed but not installed. Returns when this CLI is the
 * one to run, as a CLI run from source or already handed over always is.
 */
export async function guardVersion(fromSource: boolean): Promise<void> {
	const handedOver = reexecedFrom();

	// Not inherited by the apps and tools this run starts.
	delete process.env[REEXEC_ENV];
	if (handedOver || fromSource) return;

	const own = buncargoPackage();
	if (!own) return;
	const root = own.dir;

	const install = isInstallingCheckout()
		? undefined
		: decideInstall(process.cwd(), process.argv.slice(2));

	if (install && skipsCheckoutInstall()) {
		skipInstall(install);
	} else if (install) {
		(await import("./checkout-install")).installCheckout(install);

		// The install may have replaced the very package this process runs
		// from; its remaining modules load lazily, so start over on the new one.
		const onDisk = findBuncargoPackage(root)?.version;
		if (onDisk && onDisk !== own.version) {
			handOver(process.argv[1], onDisk, own.version);
		}
	}

	const running = { version: own.version, root };
	const cwd = process.cwd();
	let decision = decideVersionGuard(cwd, running);

	// Installed, but without buncargo: removed, or added to the lockfile since.
	const missing = decision.kind === "not-installed" ? decision : undefined;
	const installsMissing =
		!isInstallingCheckout() &&
		!skipsCheckoutInstall() &&
		refreshesStaleInstall(process.argv.slice(2));
	if (missing?.lockfileDir && installsMissing) {
		(await import("./checkout-install")).installCheckout(
			{
				dir: missing.lockfileDir,
				missing: false,
				reason: `buncargo is ${missing.reason}`,
			},
			() => decideVersionGuard(cwd, running).kind === "not-installed",
		);
		decision = decideVersionGuard(cwd, running);
	}

	typedSwitch(decision, "kind", {
		run: () => {},
		"not-installed": (notInstalled) => {
			throw notInstalledError(notInstalled, running, cwd);
		},
		reexec: (reexec) => handOver(reexec.entry, reexec.version, own.version),
	});
}

/**
 * `BUNCARGO_SKIP_INSTALL=1`: start on a stale `node_modules` with a warning.
 * A missing one has nothing to start on.
 */
function skipInstall(install: InstallNeed): void {
	const where = relative(process.cwd(), install.dir) || ".";
	if (install.missing) {
		const manager = detectPackageManager(install.dir);
		throw new CliError(
			`node_modules is missing in ${where}, so ${SKIP_INSTALL_ENV}=1 has nothing to start on.`,
			[
				`Run \`${manager.installCommand}\` in ${install.dir}, then run the command again.`,
			],
		);
	}
	writeSync(
		2,
		`buncargo: ${install.reason} in ${where}; not installing (${SKIP_INSTALL_ENV}=1), so dependencies may be stale\n`,
	);
}

/** Become `entry` with the same arguments, pid and stdio. */
function handOver(entry: string, version: string, from: string): never {
	// Straight to fd 2: execve drops whatever Bun still has buffered.
	writeSync(2, `buncargo ${from} → this project's buncargo ${version}\n`);

	process.execve?.(
		process.execPath,
		[process.execPath, entry, ...process.argv.slice(2)],
		{ ...process.env, [REEXEC_ENV]: from },
	);
	throw new CliError(
		`Could not start this project's buncargo ${version} (${entry}).`,
	);
}
