import { afterEach } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeBinary, removeTempDir, useEnv } from "../test-env.testing";
import { clearScopeSecretsCache } from "./fetch";

/**
 * A stand-in Infisical for tests: an HTTP server with the four endpoints
 * buncargo calls, and a CLI that prints a session token for one organization.
 * Records every request and CLI run, so "one fetch" and "no CLI" are
 * observable.
 */

/**
 * A session token whose claims name an organization; the signature is fake.
 * `session` tells apart the tokens of successive logins, `exchange` those one
 * login was exchanged for.
 */
function sessionToken(
	organizationId: string,
	session = 0,
	exchange = 0,
): string {
	const encode = (value: object) =>
		Buffer.from(JSON.stringify(value)).toString("base64url");
	const claims = {
		organizationId,
		session: session || undefined,
		exchange: exchange || undefined,
	};
	return `${encode({ alg: "none" })}.${encode(claims)}.sig`;
}

/** The claims of the {@link sessionToken} in an `authorization` header; none without one. */
function claimsOf(auth: string): { organizationId?: string; session?: number } {
	try {
		return JSON.parse(Buffer.from(auth.split(".")[1], "base64url").toString());
	} catch {
		return {};
	}
}

export interface FakeInfisical {
	siteUrl: string;
	cliPath: string;
	home: string;
	/** `METHOD /path` of every HTTP request. */
	requests: string[];
	/** Argument lists of every CLI run. */
	cliCalls(): string[];
	/** Let held list requests and CLI runs answer. */
	release(): void;
	/**
	 * Revoke the CLI's session token, as an expiry or a logout elsewhere does:
	 * requests with it get 401, and the CLI hands out a new one.
	 */
	rotateSession(): void;
	/** Revoke the CLI's session token while the CLI keeps handing it out. */
	revokeSession(): void;
	/** Expire the tokens exchanged for other organizations; the session holds. */
	expireExchanges(): void;
	/** Sign the CLI in, as `infisical login` does: a `cliFails` CLI hands out a session from now on. */
	signIn(): void;
	/** Secrets per project; `imports` are listed as imported folders. */
	projects: Record<
		string,
		{ secrets: Record<string, string>; imports?: Record<string, string> }
	>;
	/**
	 * Optional per-folder overrides keyed by `${projectId}:${environment}:${secretPath}`,
	 * checked before `projects[projectId]`.
	 */
	folders: Record<
		string,
		{ secrets: Record<string, string>; imports?: Record<string, string> }
	>;
	stop(): void;
}

export function startFakeInfisical(
	options: {
		cliOrganization?: string;
		cliFails?: boolean;
		/**
		 * An expired session: the CLI announces its login flow and waits on
		 * it (`prompt`), or waits without a word (`hang`).
		 */
		cliLogin?: "prompt" | "hang";
		/** CLI runs wait for {@link FakeInfisical.release} before answering. */
		holdCli?: boolean;
		/** List requests wait for {@link FakeInfisical.release} before answering. */
		holdRequests?: boolean;
		/** Simulated network latency for the startup benchmark; tests hold instead. */
		requestDelayMs?: number;
		mfaOrganizations?: string[];
		/** Projects whose secrets every session is refused (HTTP 403). */
		forbiddenProjects?: string[];
		/** Organizations that refuse to exchange the session (HTTP 403), as SSO enforcement does. */
		exchangeRefusedOrganizations?: string[];
		/** Every organization the login belongs to. Default: the CLI's own. */
		organizations?: string[];
		/** The organization owning a project: a session scoped to any other is refused it (HTTP 403). */
		projectOrganizations?: Record<string, string>;
	} = {},
): FakeInfisical {
	const dir = mkdtempSync(join(tmpdir(), "buncargo-fake-infisical-"));
	const log = join(dir, "cli.log");
	const releaseFile = join(dir, "released");
	const tokenFile = join(dir, "session");
	const signedOut = join(dir, "signed-out");
	const organization = options.cliOrganization ?? "org-a";
	let session = 0;
	let exchange = 0;
	const exchanged = new Set<string>();
	const revoked = new Set<string>();
	writeFileSync(tokenFile, sessionToken(organization));
	const loginFlow =
		options.cliLogin === "prompt"
			? 'echo "No valid login session found, triggering login flow" >&2\n'
			: "";
	if (options.cliFails) writeFileSync(signedOut, "");
	const cliPath = fakeBinary(
		dir,
		"infisical",
		options.cliLogin
			? `echo "$@" >> ${JSON.stringify(log)}\n${loginFlow}exec sleep 30\n`
			: `echo "$@" >> ${JSON.stringify(log)}
if [ -e ${JSON.stringify(signedOut)} ]; then echo "secret-looking stderr" >&2; exit 1; fi
${options.holdCli ? `while [ ! -e ${JSON.stringify(releaseFile)} ]; do sleep 0.01; done\n` : ""}cat ${JSON.stringify(tokenFile)}\n`,
	);

	const gate = Promise.withResolvers<void>();
	const release = () => {
		writeFileSync(releaseFile, "");
		gate.resolve();
	};

	const requests: string[] = [];
	const projects: FakeInfisical["projects"] = {};
	const folders: FakeInfisical["folders"] = {};
	const listed = (entries: Record<string, string> = {}) =>
		Object.entries(entries).map(([secretKey, secretValue]) => ({
			secretKey,
			secretValue,
		}));

	const server = Bun.serve({
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			requests.push(`${request.method} ${url.pathname}`);
			const body = request.method === "POST" ? await request.json() : undefined;
			const auth = request.headers.get("authorization") ?? "";
			if (revoked.has(auth.replace(/^Bearer /, "")))
				return new Response("{}", { status: 401 });

			if (url.pathname === "/api/v3/auth/select-organization") {
				const organizationId = (body as { organizationId: string })
					.organizationId;
				if (options.exchangeRefusedOrganizations?.includes(organizationId)) {
					return new Response("{}", { status: 403 });
				}
				if (options.mfaOrganizations?.includes(organizationId)) {
					return Response.json({ token: "x", isMfaEnabled: true });
				}
				const token = sessionToken(
					organizationId,
					claimsOf(auth).session,
					exchange,
				);
				exchanged.add(token);
				return Response.json({ token });
			}
			if (url.pathname === "/api/v1/organization" && options.organizations) {
				return Response.json({
					organizations: options.organizations.map((id) => ({
						id,
						name: `Org ${id}`,
					})),
				});
			}
			if (url.pathname === "/api/v1/auth/universal-auth/login") {
				const { clientSecret } = body as { clientSecret: string };
				return clientSecret === "right"
					? Response.json({ accessToken: "machine-token" })
					: new Response("{}", { status: 401 });
			}
			if (url.pathname === "/api/v4/secrets") {
				if (options.holdRequests) await gate.promise;
				if (options.requestDelayMs) await Bun.sleep(options.requestDelayMs);
				if (!auth.startsWith("Bearer "))
					return new Response("{}", { status: 401 });
				const projectId = url.searchParams.get("projectId") ?? "";
				const environment = url.searchParams.get("environment") ?? "";
				const secretPath = url.searchParams.get("secretPath") ?? "/";
				if (options.forbiddenProjects?.includes(projectId))
					return new Response("{}", { status: 403 });
				const owner = options.projectOrganizations?.[projectId];
				if (owner && claimsOf(auth).organizationId !== owner)
					return new Response("{}", { status: 403 });
				const project =
					folders[`${projectId}:${environment}:${secretPath}`] ??
					projects[projectId];
				if (!project) return new Response("{}", { status: 404 });
				return Response.json({
					secrets: listed(project.secrets),
					imports: project.imports
						? [{ secrets: listed(project.imports) }]
						: [],
				});
			}
			return new Response("{}", { status: 404 });
		},
	});

	return {
		siteUrl: `http://localhost:${server.port}`,
		requests,
		projects,
		folders,
		cliPath,
		home: dir,
		release,
		rotateSession: () => {
			revoked.add(sessionToken(organization, session));
			session++;
			writeFileSync(tokenFile, sessionToken(organization, session));
		},
		revokeSession: () => {
			revoked.add(sessionToken(organization, session));
		},
		expireExchanges: () => {
			for (const token of exchanged) revoked.add(token);
			exchange++;
		},
		signIn: () => {
			rmSync(signedOut, { force: true });
		},
		cliCalls: () => {
			try {
				return readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
			} catch {
				return [];
			}
		},
		stop: () => {
			release();
			server.stop(true);
			removeTempDir(dir);
		},
	};
}

/**
 * {@link startFakeInfisical} for the calling scope: the code under test finds
 * the newest fake's CLI, with nothing cached, and each stops after its test.
 */
export function useFakeInfisical(): typeof startFakeInfisical {
	useEnv({ BUNCARGO_INFISICAL_PATH: undefined });
	const fakes: FakeInfisical[] = [];
	afterEach(() => {
		clearScopeSecretsCache();
		for (const fake of fakes.splice(0)) fake.stop();
	});
	return (options) => {
		const fake = startFakeInfisical(options);
		fakes.push(fake);
		process.env.BUNCARGO_INFISICAL_PATH = fake.cliPath;
		clearScopeSecretsCache();
		return fake;
	};
}
