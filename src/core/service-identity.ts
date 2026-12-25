import type { ResolvedService, ServiceCredentials } from "../types";

/**
 * TablePlus connection URL.
 *
 * Do not set `schema` with `name`: that pair is the table-filter deeplink.
 */
export function tablePlusUrl(input: {
	user: string;
	password: string;
	port: number;
	database: string;
	name: string;
	scheme: string;
}): string {
	const url = new URL(`${input.scheme}://127.0.0.1`);
	url.port = String(input.port);
	url.username = input.user;
	url.password = input.password;
	url.pathname = `/${encodeURIComponent(input.database)}`;
	url.search = [
		["env", "development"],
		["name", input.name],
		["tLSMode", "0"],
	]
		.map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
		.join("&");
	return url.toString();
}

/**
 * A Postgres service's credentials. Every service whose preset is Postgres
 * resolves them; a custom container a caller took for one gets the image's.
 */
export function postgresCredentials(
	service: ResolvedService | undefined,
): ServiceCredentials {
	return (
		service?.credentials ?? {
			user: "postgres",
			password: "postgres",
			database: "postgres",
		}
	);
}

/** The TablePlus link of a database service on a host port, or undefined for any other. */
export function serviceTablePlusUrl(input: {
	name: string;
	service: ResolvedService | undefined;
	port: number | undefined;
	/** Disambiguates the saved connection when several projects run at once. */
	projectName: string;
}): string | undefined {
	const { name, service, port, projectName } = input;
	const credentials = service?.credentials;
	if (!credentials || port === undefined) return undefined;

	return tablePlusUrl({
		...credentials,
		port,
		name: `${projectName}-${name}`,
		scheme: service.preset === "clickhouse" ? "clickhouse" : "postgresql",
	});
}
