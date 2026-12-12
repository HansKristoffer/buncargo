import { expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	fakeRuntime,
	runtimeContainer,
} from "../../container-runtime/fake-runtime.testing";
import { dockerRuntimeAdapter } from "../../docker/adapter";
import { shellQuote } from "../shell-quote";
import { fakeBinary, freePorts, until, useTempDirs } from "../test-env.testing";
import { createPortOwnerSnapshotAsync } from "./port-owner";
import { emptyListenerSnapshot } from "./port-snapshot";

const tempDir = useTempDirs();

it("prefers the selected backend and resolves independent backends concurrently", async () => {
	let started = 0;
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const adapter = (name: "docker" | "apple", port: number) =>
		fakeRuntime({
			name,
			containers: async () => {
				if (++started === 2) release();
				await gate;
				return [runtimeContainer({ id: name, name, ports: [port] })];
			},
		});
	const snapshot = await createPortOwnerSnapshotAsync({
		listeners: emptyListenerSnapshot(),
		runtime: adapter("apple", 3000),
		fallbackRuntimes: [adapter("docker", 3000)],
	});
	expect(snapshot.owner(3000, "containers")).toMatchObject({
		kind: "container",
		container: { id: "apple", runtime: "apple" },
	});
});

it("resolves supplied cwd data for a process-held port", async () => {
	const listeners = emptyListenerSnapshot();
	listeners.pidsByPort.set(3000, [42]);
	listeners.commandByPid.set(42, "bun");
	const snapshot = await createPortOwnerSnapshotAsync({
		listeners,
		runtime: fakeRuntime(),
		ports: [3000],
		cwds: new Map([[42, "/checkout"]]),
	});
	expect(snapshot.owner(3000)).toMatchObject({
		kind: "process",
		pids: [42],
		command: "bun",
		cwd: "/checkout",
	});
	expect(snapshot.isBusy(3001)).toBe(false);
});

it("can check a local listener before a pid lookup without bypassing pid exclusions", async () => {
	const [port] = freePorts(1);
	const held = Bun.listen({
		hostname: "127.0.0.1",
		port,
		socket: { data() {} },
	});
	try {
		const options = { ports: [port], skipContainers: true };
		const snapshot = await createPortOwnerSnapshotAsync(options);
		expect(snapshot.isBusy(port)).toBe(true);
		expect(snapshot.owner(port, "containers")).toBeNull();
		expect(snapshot.owner(port)).toMatchObject({
			kind: "process",
			pids: [process.pid],
		});
		const ignored = await createPortOwnerSnapshotAsync({
			...options,
			ignorePids: [process.pid],
		});
		expect(ignored.isBusy(port)).toBe(false);
		expect(ignored.owner(port)).toBeNull();
	} finally {
		held.stop(true);
	}
});

it("cancels an in-flight container listing without blocking the event loop", async () => {
	const root = tempDir("buncargo async inventory ");
	const binary = join(root, "docker");
	const script = join(root, "slow.ts");
	writeFileSync(
		script,
		"await Bun.write('started', 'yes'); await Bun.sleep(60000);",
	);
	fakeBinary(
		root,
		"docker",
		`cd ${shellQuote(root)}\nexec ${shellQuote(process.execPath)} ${shellQuote(script)}\n`,
	);
	const controller = new AbortController();
	try {
		const reading = createPortOwnerSnapshotAsync({
			listeners: emptyListenerSnapshot(),
			runtime: dockerRuntimeAdapter({ binary }),
			signal: controller.signal,
		});
		// Attach rejection handling immediately, then wait until the slow child runs.
		const settled = reading.then(
			() => undefined,
			(error) => error,
		);
		await until(() => Bun.file(join(root, "started")).exists(), {
			what: "the inventory to start",
			timeoutMs: 3_000,
		});
		controller.abort(new Error("cancel inventory"));
		expect(await settled).toMatchObject({ message: "cancel inventory" });
	} finally {
		controller.abort();
	}
});

it("skips container listings when every asked port binds free", async () => {
	const [freePort] = freePorts(1);
	if (!freePort) throw new Error("expected free port");

	let containerCalls = 0;
	const runtime = fakeRuntime({
		containers: async () => {
			containerCalls++;
			return [];
		},
	});
	const snapshot = await createPortOwnerSnapshotAsync({
		ports: [freePort],
		runtime,
	});
	expect(snapshot.isBusy(freePort)).toBe(false);
	expect(containerCalls).toBe(0);

	// Once a port is busy, container listings still run to classify its owner.
	const held = Bun.listen({
		hostname: "127.0.0.1",
		port: freePort,
		socket: { data() {} },
	});
	try {
		const busy = await createPortOwnerSnapshotAsync({
			ports: [freePort],
			runtime,
		});
		expect(busy.isBusy(freePort)).toBe(true);
		expect(containerCalls).toBe(1);
	} finally {
		held.stop(true);
	}
});
