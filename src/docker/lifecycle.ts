import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { getErrorMessage } from "hanzio";
import type { RuntimeCliResult } from "../container-runtime/runtime-cli";
import type {
	ContainerDownRequest,
	ContainerUpRequest,
} from "../container-runtime/types";
import { createPortOwnerSnapshotAsync, formatPortOwner } from "../core/process";
import { formatDone, formatStep } from "../core/style";
import { dockerRuntimeAdapter } from "./adapter";
import { runDockerAsync } from "./binary";
import {
	type DockerDaemonState,
	dockerDaemonState,
	dockerDaemonStateFrom,
	dockerUnavailableError,
} from "./preflight";
import { listDockerComposeResources } from "./project-resources";
import { composeFileForEngine } from "./start-interval";
import { removeDockerVolumes } from "./volumes";

/**
 * The `docker compose` prefix as argv, the binary excluded. The project is
 * required: without `-p`, Compose acts on whatever project the working
 * directory resolves to, which for `down` is somebody else's stack.
 */
function composeArgs(projectName: string, composeFile?: string): string[] {
	return [
		"compose",
		...(composeFile ? ["-f", composeFile] : []),
		"-p",
		projectName,
	];
}

/**
 * What to say for Docker's own "'compose' is not a docker command".
 *
 * Docker Desktop installs Compose under `~/.docker/cli-plugins`, found through
 * `HOME`, so a process started with a different `HOME` has Docker but not
 * Compose. Every `up` and teardown then fails the same way, and Docker's words
 * say nothing about why.
 */
const COMPOSE_MISSING =
	"Docker Compose is not available to this process. Docker Desktop provides it through ~/.docker/cli-plugins, which is found through HOME; run buncargo with your usual HOME, or install the compose plugin system-wide.";

/**
 * Turn compose's failure into one that says what to do: a missing Compose
 * plugin, or "port is already allocated" naming the owner.
 *
 * Only reachable with a captured stderr, which means the quiet path; a verbose
 * run streamed compose's own output to the terminal already.
 */
async function translateComposeFailure(
	result: RuntimeCliResult,
	binary: string | undefined,
): Promise<never> {
	const { stderr } = result;
	if (/'compose' is not a docker command/i.test(stderr)) {
		throw new Error(COMPOSE_MISSING);
	}

	const isPortTaken =
		/Bind for .+:\d+ failed: port is already allocated|address already in use/i.test(
			stderr,
		);
	const portMatch = /:(\d{2,5})/.exec(stderr);
	if (isPortTaken && portMatch) {
		const port = Number(portMatch[1]);
		// Asked of the same `docker` that failed, so a pinned binary's container
		// is found rather than one on whatever `docker` PATH names.
		const owners = await createPortOwnerSnapshotAsync({
			runtime: dockerRuntimeAdapter({ binary }),
			ports: [port],
			alwaysReadContainers: true,
		});
		throw new Error(
			formatPortOwner(port, owners.owner(port) ?? { kind: "unidentified" }),
		);
	}
	throw new Error(
		stderr.trim() || `docker compose exited with code ${result.exitCode}`,
	);
}

/**
 * Start Docker Compose containers. No `--wait`: callers poll readiness against
 * the published ports, the same on both backends, and Compose's wait would be
 * a second, weaker copy of it.
 */
export async function startContainers(
	request: ContainerUpRequest,
	binary?: string,
): Promise<void> {
	const { projectName, verbose = true } = request;

	if (verbose) console.log(formatStep("🐳 Starting Docker containers..."));

	const composeFile = await composeFileForEngine(request, binary);
	const result = await runDockerAsync(
		binary,
		[
			...composeArgs(projectName, composeFile),
			"up",
			"-d",
			...(request.noDeps ? ["--no-deps"] : []),
			...request.serviceNames,
		],
		{
			cwd: request.root,
			env: { ...request.envVars, COMPOSE_PROJECT_NAME: projectName },
			inherit: verbose,
			signal: request.signal,
			timeoutMs: request.timeoutMs ?? 600_000,
		},
	);
	if (!result.ok) await translateComposeFailure(result, binary);

	if (verbose) console.log(formatDone("Containers started"));
}

/**
 * What a failed teardown said about the daemon. A failure nobody has
 * classified came from a daemon that answered, so it reads as up and the
 * teardown's own failure is reported.
 */
function daemonStateFromTeardown(result: RuntimeCliResult): DockerDaemonState {
	// A binary that is not there never reached the daemon, so it cannot say
	// nothing runs: the containers another binary listed may still be up.
	if (result.status === "notFound") return { state: "up" };
	const said = dockerDaemonStateFrom(result);
	return said.state === "failed" ? { state: "up" } : said;
}

/**
 * Stop and remove Docker Compose containers.
 *
 * Compose finds them by the project label, so the compose file only names
 * the volumes `removeVolumes` deletes, and the checkout only hosts that file.
 * A stack whose worktree was deleted must still come down, which is why
 * neither is required here; `removeVolumes` without the file finds the
 * volumes by Compose's project label instead.
 */
export async function stopContainers(
	request: ContainerDownRequest,
	binary?: string,
): Promise<void> {
	const {
		root,
		projectName,
		composeFile,
		signal,
		verbose = true,
		removeVolumes = false,
	} = request;

	if (verbose) console.log(formatStep("🛑 Stopping containers..."));

	// `composeFile` is relative to the checkout, as compose reads it from
	// `cwd: root` below; the caller's own cwd can be anywhere.
	const file =
		composeFile && existsSync(resolve(root, composeFile))
			? composeFile
			: undefined;

	const result = await runDockerAsync(
		binary,
		[
			...composeArgs(projectName, file),
			"down",
			...(removeVolumes && file ? ["-v"] : []),
		],
		{
			cwd: existsSync(root) ? root : homedir(),
			env: { COMPOSE_PROJECT_NAME: projectName },
			inherit: verbose,
			signal,
			timeoutMs: request.timeoutMs ?? 120_000,
		},
	);
	if (!result.ok) {
		// A daemon that is not there has already stopped everything. Compose's
		// own failure says so, which saves a probe on every teardown (the
		// watchdog's included). A verbose run streamed that failure instead of
		// capturing it, so only then is the probe worth its fork.
		const captured = result.stderr.trim() !== "" || result.status !== "exit";
		const daemon = captured
			? daemonStateFromTeardown(result)
			: dockerDaemonState(binary);
		if (daemon.state === "up") return translateComposeFailure(result, binary);

		// Only a daemon that is really down has nothing running: one that
		// refuses this user or does not answer may hold every container.
		if (daemon.state !== "down") {
			const unavailable = dockerUnavailableError(daemon, binary).message;
			const message = `Could not stop ${projectName}'s containers. ${unavailable}`;
			throw new Error(message);
		}

		if (removeVolumes || request.runtimeRequired) {
			const kept = removeVolumes ? "volumes" : "containers";
			throw new Error(
				`Docker is not running, so the ${kept} of ${projectName} were not removed. Start Docker, then run again.`,
			);
		}

		if (verbose) {
			console.log(formatStep("ℹ Docker is not running. Nothing to stop."));
		}
		return;
	}

	// A reset that kept the database is not one: the next run reads stale data.
	// Without the file, Compose's own project label names the volumes: an exact
	// match, so another project's volumes are never among them.
	if (removeVolumes && !file) {
		const volumes = await listDockerComposeResources("volume", binary, {
			project: projectName,
			signal,
		}).catch((error) => {
			signal?.throwIfAborted();
			throw new Error(
				`Removed ${projectName}'s containers but could not list its volumes: ${getErrorMessage(error)}`,
			);
		});
		const names = volumes.map((volume) => volume.name);
		const kept = await removeDockerVolumes(names, binary);
		if (kept.length > 0) {
			const keptList = kept.map(({ name, error }) => `${name} (${error})`);
			throw new Error(
				`Removed ${projectName}'s containers but kept these volumes: ${keptList.join(", ")}`,
			);
		}
	}

	if (verbose) console.log(formatDone("Containers stopped"));
}
