import { expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "../core/sha256";
import { useTempDirs, withEnv } from "../core/test-env.testing";
import { dockerUnixSocketPath } from "./binary";

const tempDir = useTempDirs();

/** What `dockerUnixSocketPath` says once `docker context use` picked a context at `host`. */
function socketOfContext(host: string | undefined) {
	const config = tempDir("buncargo-docker-config-");
	writeFileSync(
		join(config, "config.json"),
		JSON.stringify({ currentContext: "desktop-linux" }),
	);
	if (host !== undefined) {
		// Where `docker context create` keeps it.
		const dir = join(config, "contexts/meta", sha256Hex("desktop-linux"));
		mkdirSync(dir, { recursive: true });
		const Endpoints = { docker: { Host: host, SkipTLSVerify: false } };
		writeFileSync(join(dir, "meta.json"), JSON.stringify({ Endpoints }));
	}
	const env = { DOCKER_CONFIG: config, DOCKER_HOST: undefined };
	return withEnv(env, () => dockerUnixSocketPath());
}

it("asks a context's own socket, and none for one behind another transport", () => {
	const socket = "/Users/dev/.docker/run/docker.sock";
	expect(socketOfContext(`unix://${socket}`)).toBe(socket);
	expect(socketOfContext("ssh://dev@build-machine")).toBeUndefined();
	expect(socketOfContext(undefined)).toBeUndefined();
});

it("leaves a pinned binary and a remote DOCKER_HOST to the docker command", () => {
	const at = (host: string, binary?: string) =>
		withEnv({ DOCKER_HOST: host }, () => dockerUnixSocketPath(binary));
	expect(at("unix:///run/docker.sock")).toBe("/run/docker.sock");
	expect(at("unix:///run/docker.sock", "/opt/podman")).toBeUndefined();
	expect(at("tcp://10.0.0.2:2376")).toBeUndefined();
});
