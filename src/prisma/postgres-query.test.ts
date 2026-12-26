import { expect, it } from "bun:test";
import { clientUrl } from "./postgres-query";

it("turns Prisma's own URL parameters into ones a Postgres client takes", () => {
	const base = "postgresql://u:p%40ss@localhost:5432/app";
	const cleaned = new URL(
		clientUrl(`${base}?schema=Shop&connection_limit=3&sslmode=disable`),
	);
	expect(cleaned.password).toBe("p%40ss");
	expect(Object.fromEntries(cleaned.searchParams)).toEqual({
		sslmode: "disable",
		options: '-csearch_path="Shop"',
	});
	expect(clientUrl(`${base}?sslmode=disable`)).toBe(`${base}?sslmode=disable`);
	expect(clientUrl("sqlite://dev.db")).toBe("sqlite://dev.db");
});
