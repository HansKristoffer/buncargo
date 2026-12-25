import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { colorEnabled } from "../core/colors";
import { git } from "../core/git";
import { writeFileAtomicSync } from "../core/registry-file";
import {
	parseShopifyAppConfig,
	setTopLevelKey,
	shopifyConfigFile,
} from "./app-config";
import { shopifyCli } from "./cli";

/**
 * `buncargo shopify link`: point a toml at a Shopify app without letting the
 * CLI rewrite it. `shopify app config link` rebuilds the whole file from the
 * app's remote config, dropping scopes, webhooks, the app proxy and
 * `web_directories` for a fresh dev app. So it links into a scratch file, and
 * only `client_id` and `name` are taken from that.
 */

const tomlString = (value: string) => JSON.stringify(value);

/** `[build] dev_store_url`, replaced or added. */
export function setDevStoreUrl(toml: string, value: string): string {
	const line = `dev_store_url = ${tomlString(value)}`;
	const build = /^[ \t]*\[build\][ \t]*(?:#.*)?$/m.exec(toml);
	if (!build) return `${toml.replace(/\n*$/, "\n")}\n[build]\n${line}\n`;

	const start = build.index + build[0].length;
	const next = toml.slice(start).search(/^[ \t]*\[/m);
	const end = next < 0 ? toml.length : start + next;
	const section = toml.slice(start, end);
	const key = /^[ \t]*dev_store_url[ \t]*=.*$/m;
	const updated = key.test(section)
		? section.replace(key, line)
		: `\n${line}${section}`;

	return `${toml.slice(0, start)}${updated}${toml.slice(end)}`;
}

function devStoreUrl(toml: string): string | undefined {
	const raw = Bun.TOML.parse(toml) as { build?: { dev_store_url?: unknown } };
	const value = raw.build?.dev_store_url;
	return typeof value === "string" ? value : undefined;
}

/**
 * The target's new content: the template with the linked app's `client_id`
 * and `name`, keeping the target's own `dev_store_url`.
 *
 * The edits are line-based, so the result is checked: it must parse to
 * exactly the template plus those three values. Anything the edits cannot
 * express (a multi-line string, a dotted `build.dev_store_url`) throws
 * instead of writing a broken or different toml.
 */
export function mergeLinkedConfig(input: {
	template: string;
	linked: { clientId: string; name?: string };
	existing?: string;
}): string {
	let toml = setTopLevelKey(input.template, "client_id", input.linked.clientId);
	if (input.linked.name) toml = setTopLevelKey(toml, "name", input.linked.name);

	const store = input.existing ? devStoreUrl(input.existing) : undefined;
	if (store) toml = setDevStoreUrl(toml, store);

	const expected = Bun.TOML.parse(input.template) as Record<string, unknown>;
	expected.client_id = input.linked.clientId;
	if (input.linked.name) expected.name = input.linked.name;
	if (store) {
		expected.build = {
			...(expected.build as Record<string, unknown> | undefined),
			dev_store_url: store,
		};
	}

	let actual: unknown;
	try {
		actual = Bun.TOML.parse(toml);
	} catch {
		// An edit that broke the toml: unequal below, so it throws there.
	}

	if (!Bun.deepEquals(actual, expected)) {
		const nameHint = input.linked.name
			? ` and name = ${tomlString(input.linked.name)}`
			: "";
		throw new Error(
			`could not edit the toml safely. Set client_id = ${tomlString(input.linked.clientId)}${nameHint} in it by hand.`,
		);
	}

	return toml;
}

/**
 * Link `config` to a Shopify app the user picks in the CLI. Returns the file
 * written and its previous content, so the caller can show what changed.
 */
export function linkShopifyApp(
	root: string,
	config: string,
): { path: string; before: string | undefined } {
	const scratchName = `buncargo-link-${process.pid}`;
	const scratch = join(root, shopifyConfigFile(scratchName));
	try {
		const result = Bun.spawnSync(
			[
				shopifyCli.resolve([root]),
				"app",
				"config",
				"link",
				"--config",
				scratchName,
			],
			{
				cwd: root,
				stdio: ["inherit", "inherit", "inherit"],
				env: shopifyCli.env(),
			},
		);

		if (result.exitCode !== 0 || !existsSync(scratch)) {
			throw new Error("`shopify app config link` did not link an app");
		}

		const linked = readFileSync(scratch, "utf8");
		const { clientId, appName } = parseShopifyAppConfig(
			linked,
			"the linked config",
			scratchName,
		);

		const path = join(root, shopifyConfigFile(config));
		const before = existsSync(path) ? readFileSync(path, "utf8") : undefined;

		const templatePath = join(root, "shopify.app.toml");
		const template = existsSync(templatePath)
			? readFileSync(templatePath, "utf8")
			: (before ?? linked);

		const after = mergeLinkedConfig({
			template,
			linked: { clientId, name: appName },
			existing: before,
		});

		// Atomically: a half-written toml is worse than the old one.
		writeFileAtomicSync(path, after);

		return { path, before };
	} finally {
		rmSync(scratch, { force: true });
	}
}

/** A diff of the change, through git when it is there. */
export function describeChange(
	path: string,
	before: string | undefined,
): string {
	if (before === undefined) return `Created ${path}`;

	const color = colorEnabled() ? "always" : "never";
	// Exits 1 when the files differ, with the diff on stdout.
	const result = git(
		dirname(path),
		["diff", "--no-index", `--color=${color}`, "-", path],
		{ input: before },
	);
	const diff = result.stdout.trim();
	if (diff) return diff;
	return result.ok ? `${path} is unchanged` : `Wrote ${path}`;
}
