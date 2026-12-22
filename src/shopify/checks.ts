import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sharedRead } from "../core/read-scope";
import type { SetupCheck } from "../types";
import {
	listShopifyAppConfigs,
	readShopifyAppConfig,
	type ShopifyAppConfig,
} from "./app-config";
import {
	isShopifyAppLinked,
	isShopifySessionExpired,
	readShopifySession,
	shopifyAppInfoAsync,
	shopifyCli,
	shopifyLogin,
} from "./cli";
import { patchWebDirectories, SHOPIFY_WEB_DIR } from "./web";

function failed(detail: string) {
	return { ok: false, detail };
}

export const isClientId = (value: string) => /^[0-9a-f]{32}$/i.test(value);

/** `extensions/*\/shopify.extension.toml` api_versions, by extension. */
function extensionApiVersions(root: string): Map<string, string> {
	const versions = new Map<string, string>();
	for (const path of new Bun.Glob(
		"extensions/*/shopify.extension.toml",
	).scanSync({
		cwd: root,
		onlyFiles: true,
	})) {
		try {
			const raw = Bun.TOML.parse(readFileSync(join(root, path), "utf8")) as {
				api_version?: unknown;
			};
			if (typeof raw.api_version === "string") {
				versions.set(path, raw.api_version);
			}
		} catch {
			// An unreadable extension toml is Shopify CLI's to report.
		}
	}
	return versions;
}

function subscriptionKeys(config: ShopifyAppConfig): string[] {
	return config.webhooks
		.flatMap((subscription) =>
			[
				...(subscription.topics ?? []),
				...(subscription.compliance_topics ?? []),
			].map((topic) => `${topic} -> ${subscription.uri}`),
		)
		.sort();
}

function proxyKey(config: ShopifyAppConfig): string | undefined {
	if (!config.appProxy) return undefined;
	// The dev toml names a path and the prod one an absolute URL on its host;
	// what has to agree is the path on the app server, prefix and subpath.
	let path = config.appProxy.url;

	try {
		path = new URL(path).pathname;
	} catch {
		// Already a path.
	}
	return `${config.appProxy.prefix}/${config.appProxy.subpath} -> ${path}`;
}

function differences(label: string, a: string[], b: string[]): string[] {
	const setA = new Set(a);
	const setB = new Set(b);
	const onlyA = a.filter((entry) => !setB.has(entry));
	const onlyB = b.filter((entry) => !setA.has(entry));

	return [
		...onlyA.map((entry) => `${label} ${entry} only in the first`),
		...onlyB.map((entry) => `${label} ${entry} only in the second`),
	];
}

/** `input.config` is the name passed to `--config`. */
export function shopifyChecks(input: { config: string }): SetupCheck[] {
	// One read per toml for a whole `doctor`: several checks parse the same files.
	const read = (root: string, file = input.config) =>
		sharedRead(`shopify:config:${root}:${file}`, () =>
			readShopifyAppConfig(file, root),
		);
	const listConfigs = (root: string) =>
		sharedRead(`shopify:configs:${root}`, () => listShopifyAppConfigs(root));

	return [
		{
			name: "Shopify CLI is installed",
			fast: false,
			check: ({ root }) =>
				shopifyCli.installed([root]) ||
				failed("`shopify` is not in node_modules/.bin or on PATH"),
			fix: "bun add -d @shopify/cli",
		},
		{
			name: "Shopify CLI version is tested (3.90 and newer, below 5)",
			fast: false,
			severity: "warning",
			check: async ({ root }) => {
				const bin = shopifyCli.resolve([root]);
				const version = await sharedRead(`shopify:version:${root}:${bin}`, () =>
					shopifyCli.version(bin, root),
				);
				return (
					!version || shopifyCli.isTested(version) || failed(`found ${version}`)
				);
			},
		},
		{
			name: "Logged in to Shopify",
			fast: false,
			check: () => {
				const session = readShopifySession();
				if (!session) return failed("no stored Shopify CLI session");

				// An expired token is often refreshed by the CLI itself; `dev`
				// makes sure before it starts (its login preflight).
				return isShopifySessionExpired(session, Date.now())
					? {
							ok: false,
							severity: "warning",
							detail:
								"the session has expired; `dev` renews it before starting",
						}
					: true;
			},
			fix: ({ root }) => shopifyLogin(root),
			fixDescription: "`shopify auth login` (opens a browser)",
		},
		{
			name: `${input.config} has a client_id`,
			fast: false,
			check: ({ root }) => {
				const config = read(root);
				return (
					isClientId(config.clientId) ||
					failed(`client_id "${config.clientId}" is a placeholder`)
				);
			},
			// Only offered without a valid client_id: re-linking a linked app
			// can lose the toml's scopes and webhooks.
			fix: async ({ root }) => {
				const { describeChange, linkShopifyApp } = await import("./link");
				const { path, before } = linkShopifyApp(root, input.config);
				console.log(describeChange(path, before));
			},
			fixDescription: `\`buncargo shopify link --config ${input.config}\` (keeps the rest of the toml)`,
		},
		{
			name: `${input.config}'s client_id resolves to an app`,
			fast: false,
			severity: "warning",
			check: async ({ root }) => {
				const config = read(root);
				if (!isClientId(config.clientId)) return true;
				if (isShopifyAppLinked(root, config.clientId)) return true;

				const info = await sharedRead(
					`shopify:appInfo:${root}:${input.config}`,
					() => shopifyAppInfoAsync(root, input.config),
				);
				if (info.ok) return true;

				return failed(
					info.timedOut
						? "`shopify app info` did not answer in time; check the network and run `buncargo doctor` again"
						: "`shopify app info` could not resolve it: not logged in, or the app is not this account's. `buncargo shopify link` relinks without losing the toml",
				);
			},
		},
		{
			// The one that matters on every run: without it Shopify CLI starts a
			// second API and a second Vite beside buncargo's.
			name: `${input.config} web_directories is ${SHOPIFY_WEB_DIR}`,
			check: ({ root }) => {
				const dirs = read(root).webDirectories;
				return (
					(dirs?.length === 1 &&
						dirs[0]?.replace(/\/$/, "") === SHOPIFY_WEB_DIR) ||
					failed(
						dirs === undefined || dirs.length === 0
							? "empty, so Shopify CLI starts every shopify.web.toml it finds"
							: `set to ${JSON.stringify(dirs)}`,
					)
				);
			},
			fix: ({ root }) => {
				const path = readShopifyAppConfig(input.config, root).path;
				// In place, so a symlinked toml and its mode stay as they are.
				writeFileSync(path, patchWebDirectories(readFileSync(path, "utf8")));
			},
			fixDescription: `set web_directories = ["${SHOPIFY_WEB_DIR}"] in the toml`,
		},
		{
			name: `${input.config} updates URLs on dev`,
			fast: false,
			severity: "warning",
			check: ({ root }) => {
				const config = read(root);
				// A quick tunnel is new every run: without this, Shopify keeps
				// sending the admin to last run's dead URL.
				return (
					config.automaticallyUpdateUrlsOnDev === true ||
					failed("[build] automatically_update_urls_on_dev is not true")
				);
			},
		},
		{
			name: "Shopify API versions agree",
			fast: false,
			severity: "warning",
			check: ({ root }) => {
				const versions = new Map<string, string>();
				for (const file of listConfigs(root)) {
					const version = read(root, file).apiVersion;
					if (version) versions.set(file, version);
				}
				for (const [file, version] of extensionApiVersions(root)) {
					versions.set(file, version);
				}

				const distinct = new Set(versions.values());
				return (
					distinct.size <= 1 ||
					failed(
						[...versions]
							.map(([file, version]) => `${file}: ${version}`)
							.join(", "),
					)
				);
			},
		},
		{
			// Catches a config that silently lost webhooks, scopes or its proxy.
			name: "Shopify app configs agree on scopes, webhooks and app proxy",
			fast: false,
			severity: "warning",
			check: ({ root }) => {
				const configs = listConfigs(root).map((file) => read(root, file));
				const [first, ...rest] = configs;
				if (!first) return true;

				const problems = rest.flatMap((other) =>
					[
						...differences(
							"scope",
							first.scopes.toSorted(),
							other.scopes.toSorted(),
						),
						...differences(
							"webhook",
							subscriptionKeys(first),
							subscriptionKeys(other),
						),
						...(proxyKey(first) !== proxyKey(other)
							? [`app_proxy ${proxyKey(first)} vs ${proxyKey(other)}`]
							: []),
					].map((problem) => `${first.name} vs ${other.name}: ${problem}`),
				);

				return problems.length === 0 || failed(problems.join("; "));
			},
		},
	];
}
