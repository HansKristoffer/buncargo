import { describe, expect, it } from "bun:test";
import { resolveServices } from "../config/resolve";
import type { ResolvedComposeService } from "../types";
import {
	containerNameFor,
	sanitizeContainerName,
	serviceContainerName,
} from "./container-name";

describe("sanitizeContainerName", () => {
	it("replaces characters Apple rejects", () => {
		expect(sanitizeContainerName("gey main/postgres")).toBe(
			"gey-main-postgres",
		);
	});

	it("prefixes a name that does not start alphanumerically", () => {
		expect(sanitizeContainerName("_data")).toBe("c-_data");
	});
});

describe("containerNameFor", () => {
	it("keeps a name within Apple's 63-character limit unchanged", () => {
		expect(containerNameFor("gey-main", "postgres")).toBe("gey-main-postgres");
	});

	it("shortens a longer name to 63 characters, keeping two of them apart", () => {
		const long = `gey-${"feature-".repeat(8)}`;
		const a = containerNameFor(`${long}a`, "postgres");
		const b = containerNameFor(`${long}b`, "postgres");

		expect(a).toHaveLength(63);
		expect(a.startsWith("gey-feature-")).toBe(true);
		expect(a).not.toBe(b);
		expect(containerNameFor(`${long}a`, "postgres")).toBe(a);
	});
});

describe("serviceContainerName", () => {
	const resolved = resolveServices({
		postgres: { port: 5432 },
		db: { port: 5433, serviceName: "database", docker: { image: "postgres" } },
		named: {
			port: 5434,
			docker: { image: "postgres", container_name: "my-postgres" },
		},
		perCheckout: {
			port: 5435,
			docker: {
				image: "postgres",
				// biome-ignore lint/suspicious/noTemplateCurlyInString: Compose interpolates it.
				container_name: "${COMPOSE_PROJECT_NAME}-pg",
			},
		},
	});
	const container = (name: keyof typeof resolved): ResolvedComposeService => {
		const service = resolved[name];
		if (!service || service.kind === "external") throw new Error(name);
		return service;
	};
	const services = {
		postgres: container("postgres"),
		db: container("db"),
		named: container("named"),
		perCheckout: container("perCheckout"),
	};

	// `status` printed `kanpla-wt-postgres`, and `docker exec` with it
	// answered "No such container": Compose adds the replica number.
	it("names a Docker service the way Compose does, replica number included", () => {
		expect(serviceContainerName("docker", "kanpla-wt", services.postgres)).toBe(
			"kanpla-wt-postgres-1",
		);
		expect(serviceContainerName("docker", "kanpla-wt", services.db)).toBe(
			"kanpla-wt-database-1",
		);
	});

	it("takes a raw service's container_name on Docker, which Compose honours", () => {
		expect(serviceContainerName("docker", "kanpla-wt", services.named)).toBe(
			"my-postgres",
		);
	});

	// Published as written, `${COMPOSE_PROJECT_NAME}-pg` named no container.
	it("interpolates container_name as Compose does", () => {
		expect(
			serviceContainerName("docker", "kanpla-wt", services.perCheckout),
		).toBe("kanpla-wt-pg");
	});

	it("names an Apple container as the Apple runtime does, ignoring container_name", () => {
		const long = `gey-${"feature-".repeat(8)}`;
		expect(serviceContainerName("apple", "kanpla-wt", services.named)).toBe(
			"kanpla-wt-named",
		);
		expect(serviceContainerName("apple", long, services.postgres)).toBe(
			containerNameFor(long, "postgres"),
		);
		expect(serviceContainerName("apple", long, services.postgres)).toHaveLength(
			63,
		);
	});
});
