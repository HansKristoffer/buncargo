import { afterEach, beforeEach, expect, it } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
	claimOffset,
	offsetClaimKey,
	readOffsetClaims,
} from "../core/offset-claims";
import { PORT_OFFSET_STEP } from "../core/port-allocation";
import { useEnv, useTempDirs, useTempHome } from "../core/test-env.testing";
import { dockerListLine, fakeDocker } from "../docker/fake-docker.testing";
import { createDevEnvironment } from "../environment/create-dev-environment";

// `buncargo prisma` starts the database outside a run. A CI runner's checkout
// took its hashed block while another OS user's project, with claims in a
// `~/.buncargo` this one cannot see, published the same Postgres port.

useTempHome();
useEnv({ BUNCARGO_PORT_OFFSET: undefined });
const tempDir = useTempDirs();
let scratch: string;
let docker: ReturnType<typeof fakeDocker>;
beforeEach(() => {
	scratch = tempDir("buncargo-prisma-ports-");
	docker = fakeDocker();
});
afterEach(() => docker.remove());

const BASE_PORT = 15432;

/**
 * The `docker` listing one container publishing `port` for `project`, whose
 * `compose` fails: a start stops at `compose up`, after the allocation and
 * the port preflight.
 */
function listing(container?: { port: number; project: string }): string {
	docker.setReplies({
		ps: {
			stdout: container
				? `${dockerListLine({
						id: "f00",
						name: `${container.project}-postgres-1`,
						ports: `0.0.0.0:${container.port}->5432/tcp`,
						composeProject: container.project,
					})}\n`
				: "",
		},
		compose: { exitCode: 1 },
	});
	return docker.binary;
}

function checkout(container?: { port: number; project: string }) {
	const root = join(scratch, "app");
	mkdirSync(root, { recursive: true });
	const env = createDevEnvironment(
		{
			projectPrefix: "gey-worker-14",
			services: { postgres: { port: BASE_PORT } },
			// A run's selection then differs from the database's alone.
			apps: { web: { port: BASE_PORT - 2000, devCommand: false } },
			prisma: {},
			docker: { runtime: "docker", binary: listing(container) },
			options: { verbose: false },
		},
		{ root },
	);
	const { prisma } = env;
	if (!prisma) throw new Error("prisma is configured");
	return { root, env, prisma };
}

it("starts the database on the next free block when another project's container publishes the hashed port", async () => {
	const hashed = checkout().env.portOffset;
	const { root, env, prisma } = checkout({
		port: BASE_PORT + hashed,
		project: "bliss-t3-ae4f38ef",
	});

	const failure = await prisma.ensureDatabase().catch((error) => error);

	expect(String(failure)).not.toContain("held by container");
	expect(env.portOffset).toBe(hashed + PORT_OFFSET_STEP);
	expect(env.ports.postgres).toBe(BASE_PORT + hashed + PORT_OFFSET_STEP);
	expect(readOffsetClaims()[offsetClaimKey(root)]?.offset).toBe(
		hashed + PORT_OFFSET_STEP,
	);
});

it("keeps its offset when the hashed port is its own container's", async () => {
	const unprobed = checkout().env;
	const hashed = unprobed.portOffset;
	const { env, prisma } = checkout({
		port: BASE_PORT + hashed,
		project: unprobed.projectName,
	});

	await prisma.ensureDatabase().catch(() => {});

	expect(env.portOffset).toBe(hashed);
	expect(env.ports.postgres).toBe(BASE_PORT + hashed);
});

it("fails on the foreign container under BUNCARGO_PORT_OFFSET rather than moving", async () => {
	process.env.BUNCARGO_PORT_OFFSET = "2800";
	const { env, prisma } = checkout({
		port: BASE_PORT + 2800,
		project: "bliss-t3-ae4f38ef",
	});

	await expect(prisma.ensureDatabase()).rejects.toThrow(
		`port ${BASE_PORT + 2800} held by container bliss-t3-ae4f38ef-postgres-1 (project bliss-t3-ae4f38ef)`,
	);
	expect(env.portOffset).toBe(2800);
});

it("leaves an allocation already made where it is", async () => {
	const { env, prisma } = checkout();
	await env.prepareStartAsync();
	const offset = env.portOffset;

	// Changes what the `docker` the environment already points at lists.
	listing({ port: BASE_PORT + offset, project: "bliss-t3-ae4f38ef" });

	await expect(prisma.ensureDatabase()).rejects.toThrow(
		`port ${BASE_PORT + offset} held by container bliss-t3-ae4f38ef-postgres-1`,
	);
	expect(env.portOffset).toBe(offset);
});

// A CI runner's checkout persists between jobs, so its claim outlives the run
// that wrote it while other stacks come and go on the same daemon.
function pinClaim(offset: number) {
	const { root, env } = checkout();
	claimOffset({
		root,
		offset,
		ports: Object.values(env.ports).map(
			(port) => port - env.portOffset + offset,
		),
		projectName: env.projectName,
	});
}

it("sets aside a claimed block whose database port another project's container now publishes", async () => {
	const pinned = 2300;
	pinClaim(pinned);
	const { root, env, prisma } = checkout({
		port: BASE_PORT + pinned,
		project: "gey-t3-a18cdddf-e2e",
	});
	expect(env.portOffset).toBe(pinned);

	const failure = await prisma.ensureDatabase().catch((error) => error);

	expect(String(failure)).not.toContain("held by container");
	expect(env.portOffset).not.toBe(pinned);
	expect(env.ports.postgres).toBe(BASE_PORT + env.portOffset);
	expect(readOffsetClaims()[offsetClaimKey(root)]?.offset).toBe(env.portOffset);
});

it("keeps a claimed block whose database port is its own running container's", async () => {
	const pinned = 2300;
	pinClaim(pinned);
	const projectName = checkout().env.projectName;
	const { env, prisma } = checkout({
		port: BASE_PORT + pinned,
		project: projectName,
	});

	await prisma.ensureDatabase().catch(() => {});

	expect(env.portOffset).toBe(pinned);
	expect(env.ports.postgres).toBe(BASE_PORT + pinned);
});
