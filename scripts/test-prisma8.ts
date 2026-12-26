/**
 * `bun run test:integration-prisma`: the real Prisma 8 CLI against a real
 * Postgres. The container is started here, by the id `docker run` printed,
 * because `bun test` keeps the machine's Docker out of reach of every test.
 */
import { pollUntil } from "../src/core/deadline";

const IMAGE = "postgres:18";
const READY_TIMEOUT_MS = 60_000;

function docker(...args: string[]): string {
	const result = Bun.spawnSync(["docker", ...args], { stderr: "inherit" });
	if (result.exitCode !== 0) throw new Error(`docker ${args[0]} failed`);
	return result.stdout.toString().trim();
}

/** Over TCP: the image's setup server listens on its socket alone. */
function isReady(container: string): boolean {
	const probe = ["docker", "exec", container, "pg_isready", "-h", "127.0.0.1"];
	return Bun.spawnSync(probe).exitCode === 0;
}

const container = docker(
	"run",
	"--detach",
	"--rm",
	"--env=POSTGRES_PASSWORD=pw",
	"--publish=127.0.0.1::5432",
	"--tmpfs=/var/lib/postgresql",
	IMAGE,
);

let exitCode = 1;
try {
	const ready = await pollUntil(() => isReady(container), {
		timeoutMs: READY_TIMEOUT_MS,
		intervalMs: 200,
	});
	if (!ready) throw new Error(`${IMAGE} did not start`);

	const address = docker("port", container, "5432");
	const suite = Bun.spawn(
		[process.execPath, "test", "src/prisma/prisma8.integration.test.ts"],
		{
			stdio: ["ignore", "inherit", "inherit"],
			env: {
				...process.env,
				BUNCARGO_TEST_PRISMA: "1",
				BUNCARGO_TEST_PRISMA_SERVER: `postgresql://postgres:pw@${address}`,
			},
		},
	);
	exitCode = await suite.exited;
} finally {
	docker("rm", "--force", container);
}
process.exit(exitCode);
