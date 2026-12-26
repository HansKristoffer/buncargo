import { describe, expect, it } from "bun:test";
import { resolveService } from "../config/resolve";
import type { ServiceConfig } from "../types";
import { serviceTablePlusUrl, tablePlusUrl } from "./service-identity";

describe("serviceTablePlusUrl", () => {
	const link = (name: string, config: ServiceConfig, port = 7432) =>
		serviceTablePlusUrl({
			name,
			service: resolveService(name, config),
			port,
			projectName: "lullu-main",
		});

	it("links a preset database under any key, with its own credentials", () => {
		const url = link("db", {
			port: 5432,
			docker: { kind: "preset", preset: "postgres" },
			user: "app",
			password: "s3cret",
			database: "shop",
		});
		expect(url).toStartWith("postgresql://app:s3cret@127.0.0.1:7432/shop?");
		expect(url).toContain("name=lullu-main-db");
	});

	it("falls back to the key when there is no explicit preset", () => {
		expect(link("postgres", { port: 5432 })).toStartWith("postgresql://");
		expect(link("clickhouse", { port: 8123 })).toStartWith("clickhouse://");
	});

	it("links no custom service, and none without a host port", () => {
		expect(link("rabbitmq", { port: 5672 })).toBeUndefined();
		expect(
			serviceTablePlusUrl({
				name: "postgres",
				service: resolveService("postgres", { port: 5432 }),
				port: undefined,
				projectName: "lullu-main",
			}),
		).toBeUndefined();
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
