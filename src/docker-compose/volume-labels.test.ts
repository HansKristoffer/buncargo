import { describe, expect, it } from "bun:test";
import { resolveServices } from "../config/resolve";
import { buildComposeModel } from "./index";

/**
 * Compose compares a volume's labels with the ones it created it with, and
 * asks whether to recreate it when they differ. Without a terminal that
 * question hangs the run, so the volumes buncargo generates carry none
 * (AGENTS.md, "Unlabelled volumes").
 */
describe("generated volumes", () => {
	it("carry no labels, for every preset with data and in memory", () => {
		const services = resolveServices({
			postgres: { port: 5432 },
			redis: { port: 6379 },
			clickhouse: { port: 8123 },
			minio: { port: 9000 },
			typesense: { port: 8108 },
			mailpit: { port: 8025 },
		});
		const identity = { projectName: "demo", root: "/work/demo" };

		const onDisk = buildComposeModel(services, undefined, identity, "docker");
		const inMemory = buildComposeModel(
			services,
			undefined,
			identity,
			"docker",
			{
				data: "tmpfs",
			},
		);
		const volumes = [
			...Object.entries(onDisk.volumes ?? {}),
			...Object.entries(inMemory.volumes ?? {}),
		];
		const labelled = volumes
			.filter(([, volume]) => "labels" in volume)
			.map(([name]) => name);

		expect(Object.keys(onDisk.volumes ?? {})).toContain("postgres_data");
		expect(labelled).toEqual([]);
	});
});
