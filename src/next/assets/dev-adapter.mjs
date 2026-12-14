// Loaded by a worktree's own Next.js dev server (`NEXT_ADAPTER_PATH`).
// Keep this file dependency-free.
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

// Node can spend seconds loading the full date-fns locale index during SSR.
// Let Turbopack share its bundled modules with the picker when present.
function calendarPackage(config) {
	const name = "react-day-picker";
	if (
		config.transpilePackages?.includes(name) ||
		config.serverExternalPackages?.some(
			(pkg) => pkg === name || pkg === "date-fns",
		)
	)
		return;
	try {
		const local = createRequire(path.join(process.cwd(), "package.json"));
		const picker = local(`${name}/package.json`);
		const dates = local("date-fns/package.json");
		if (
			picker.name === name &&
			(picker.dependencies?.["date-fns"] ||
				picker.peerDependencies?.["date-fns"]) &&
			dates.name === "date-fns" &&
			dates.sideEffects === false &&
			dates.exports?.["./locale"]?.import
		)
			return name;
	} catch {
		// Missing package or a new package layout. Leave resolution to Next.
	}
}

// Opt in only installed packs that expose individual icon modules.
// Walk up to the workspace root so hoisted icon packs are included too.
function iconPackages(cwd = process.cwd()) {
	const found = new Set();
	let dir = path.resolve(cwd);
	for (let depth = 0; depth < 6; depth++) {
		const scope = path.join(dir, "node_modules/@fortawesome");
		if (fs.existsSync(scope)) {
			try {
				for (const name of fs.readdirSync(scope)) {
					if (!/^[a-z0-9-]+-svg-icons$/.test(name)) continue;
					const file = path.join(scope, name, "package.json");
					const pkg = JSON.parse(fs.readFileSync(file, "utf8"));
					if (
						pkg.name === `@fortawesome/${name}` &&
						pkg.exports?.["./*"] === "./*.js"
					) {
						found.add(pkg.name);
					}
				}
			} catch {
				// An install in progress can remove a dependency during discovery.
			}
		}
		if (
			fs.existsSync(path.join(dir, "pnpm-workspace.yaml")) ||
			fs.existsSync(path.join(dir, ".git"))
		) {
			break;
		}
		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return [...found].sort();
}

function appendRule(rules, glob, rule) {
	const existing = rules[glob];
	if (!existing) {
		rules[glob] = rule;
	} else if (Array.isArray(existing)) {
		rules[glob] = [...existing, rule];
	} else {
		rules[glob] = [existing, rule];
	}
}

export default {
	name: "buncargo-next-dev",
	modifyConfig(config, { phase, nextVersion = "" }) {
		if (phase !== "phase-development-server") return config;
		if (process.env.BUNCARGO_NEXT_STOCK === "1") return config;

		const cwd = process.cwd();
		let turbopackRules = null;
		const addRule = (glob, rule) => {
			turbopackRules ??= { ...config.turbopack?.rules };
			appendRule(turbopackRules, glob, rule);
		};

		// The package entry points include entire icon sets. Each icon file also
		// exports its named icon. Keep non-icon exports (e.g. fas) on the barrel.
		const icons = iconPackages(cwd);
		const modularizeImports = { ...config.modularizeImports };
		for (const pkg of icons) {
			modularizeImports[pkg] ??= {
				transform: { "^fa[A-Z0-9].*$": `${pkg}/{{member}}`, ".*": pkg },
				skipDefaultConversion: true,
			};
		}

		const experimental = { ...config.experimental };
		const [major, minor] = nextVersion.split(".").map(Number);
		// Only switch implementations when the app already enables React Compiler.
		if (major === 16 && minor >= 3 && config.reactCompiler === true) {
			experimental.turbopackRustReactCompiler ??= true;
		}

		// Modularize `export { fa... } from "@fortawesome/...-svg-icons"` re-exports,
		// which SWC's `modularizeImports` leaves pointing at the multi-MB barrel.
		const faLoader = path.join(import.meta.dirname, "fa-reexport-loader.cjs");
		if (icons.length > 0 && fs.existsSync(faLoader)) {
			const faRule = {
				condition: {
					all: [
						{ not: "foreign" },
						{
							content: /from\s*["']@fortawesome\/[a-z0-9-]+-svg-icons["']/,
						},
						{ content: /\bexport\s*\{/ },
					],
				},
				loaders: [{ loader: faLoader, options: { packages: icons } }],
			};
			addRule("*.ts", faRule);
			addRule("*.tsx", faRule);
		}

		const turbopack = turbopackRules
			? { ...config.turbopack, rules: turbopackRules }
			: config.turbopack;

		const local = { ...config, modularizeImports, experimental, turbopack };
		const calendar = major === 16 && calendarPackage(config);
		if (calendar) {
			local.transpilePackages = [...(config.transpilePackages ?? []), calendar];
		}
		return local;
	},
};
