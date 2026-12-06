import { describe, expect, it } from "bun:test";
import { resolveService } from "../config/resolve";
import { describeService, tablePlusUrl } from "./service-identity";

describe("describeService", () => {
	it("recognises a preset service under any key", () => {
		const identity = describeService({
			name: "db",
			service: resolveService("db", {
				port: 5432,
				docker: { kind: "preset", preset: "postgres" },
				database: "lullu",
			}),
			port: 7432,
			projectName: "lullu-main",
		});
		expect(identity.preset).toBe("postgres");
		expect(identity.database).toBe(true);
		expect(identity.tablePlusUrl).toContain("postgresql://");
		expect(identity.tablePlusUrl).toContain("7432");
		expect(identity.tablePlusUrl).toContain("lullu");
	});

	it("falls back to the key when there is no explicit preset", () => {
		const identity = describeService({
			name: "postgres",
			service: resolveService("postgres", { port: 5432 }),
			port: 7432,
		});
		expect(identity.preset).toBe("postgres");
		expect(identity.tablePlusUrl).toStartWith("postgresql://");
	});

	it("offers no database link for a custom service", () => {
		const identity = describeService({
			name: "rabbitmq",
			service: resolveService("rabbitmq", { port: 5672 }),
			port: 7672,
		});
		expect(identity.preset).toBeUndefined();
		expect(identity.database).toBe(false);
		expect(identity.tablePlusUrl).toBeUndefined();
	});

	it("uses the configured credentials", () => {
		const identity = describeService({
			name: "postgres",
			service: resolveService("postgres", {
				port: 5432,
				user: "app",
				password: "s3cret",
				database: "shop",
			}),
			port: 7432,
		});
		expect(identity.tablePlusUrl).toContain("app:s3cret@");
		expect(identity.tablePlusUrl).toContain("/shop");
	});

	it("marks an HTTP service openable", () => {
		expect(
			describeService({
				name: "mailpit",
				service: resolveService("mailpit", { port: 8025 }),
				port: 8025,
			}).http,
		).toBe(true);
	});

	it("survives a port that was never allocated", () => {
		const identity = describeService({
			name: "postgres",
			service: resolveService("postgres", { port: 5432 }),
			port: undefined,
		});
		expect(identity.tablePlusUrl).toBeUndefined();
	});
});

describe("tablePlusUrl", () => {
	it("builds a TablePlus connection URL, not a table-filter deeplink", () => {
		const url = tablePlusUrl({
			user: "postgres",
			password: "postgres",
			port: 13233,
			database: "playground",
			name: "buncargo-playground-playground-postgres",
			scheme: "postgresql",
		});
		expect(url).toBe(
			"postgresql://postgres:postgres@127.0.0.1:13233/playground?env=development&name=buncargo-playground-playground-postgres&tLSMode=0",
		);
		expect(url).not.toContain("schema=");
	});

	it("percent-encodes credentials and the connection name", () => {
		const url = tablePlusUrl({
			user: "u@ser",
			password: "p@ss:word",
			port: 5432,
			database: "app db",
			name: "My DB",
			scheme: "postgresql",
		});
		expect(url).toBe(
			"postgresql://u%40ser:p%40ss%3Aword@127.0.0.1:5432/app%20db?env=development&name=My%20DB&tLSMode=0",
		);
	});
});
