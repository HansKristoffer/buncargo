// Loaded only by the external Next dev command. Turbopack starts separate
// PostCSS child processes, each of which otherwise reloads Tailwind + Autoprefixer,
// rescans the entire workspace, regenerates utilities and re-prefixes every CSS
// file on cold starts and cross-worktree seeded starts.
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const Module = require("node:module");
const path = require("node:path");
const v8 = require("node:v8");
const { createHash, randomUUID } = require("node:crypto");

const digest = (value) => createHash("sha256").update(value).digest("hex");

function tailwindCacheRoot() {
	const custom = process.env.BUNCARGO_TAILWIND_CACHE_DIR;
	if (custom) return ensureSafeDir(path.dirname(custom), path.basename(custom));
	return ensureSafeDir(os.homedir(), ".buncargo", "cache", "tailwind");
}

const MAX_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_LEGACY_BYTES = 16 * 1024 * 1024;
const MAX_CSS_ENTRIES = 200;
const MAX_BY_FILE_ENTRIES = 15000;

// Create nested directories under `base` without ever traversing a symlink.
function ensureSafeDir(base, ...segments) {
	let dir = base;
	for (const segment of segments) {
		dir = path.join(dir, segment);
		const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
		if (stat) {
			if (!stat.isDirectory()) return null;
			continue;
		}
		try {
			fs.mkdirSync(dir, { mode: 0o700 });
		} catch {
			const after = fs.lstatSync(dir, { throwIfNoEntry: false });
			if (!after || !after.isDirectory()) return null;
		}
	}
	return dir;
}

function writeAtomic(file, buf) {
	try {
		const tmp = file + "." + randomUUID();
		fs.writeFileSync(tmp, buf, { mode: 0o600, flag: "wx" });
		try {
			fs.renameSync(tmp, file);
		} finally {
			fs.rmSync(tmp, { force: true });
		}
	} catch {
		// Read-only cache or another worker won the race. Stylesheet still builds.
	}
}

function readVerifiedText(file) {
	try {
		const stat = fs.lstatSync(file);
		if (!stat.isFile() || stat.size < 64 || stat.size > MAX_CACHE_BYTES)
			return null;
		const raw = fs.readFileSync(file, "utf8");
		const body = raw.slice(64);
		if (raw.slice(0, 64) !== digest(body)) return null;
		return body;
	} catch {
		return null;
	}
}

function writeVerifiedText(file, text) {
	try {
		const payload = digest(text) + text;
		if (Buffer.byteLength(payload) > MAX_CACHE_BYTES) return;
		writeAtomic(file, Buffer.from(payload, "utf8"));
	} catch {}
}

function readBinCache(file, expectedKey) {
	try {
		const stat = fs.lstatSync(file);
		if (!stat.isFile() || stat.size < 128 || stat.size > MAX_CACHE_BYTES)
			return null;
		const buf = fs.readFileSync(file);
		const key = buf.subarray(0, 64).toString("ascii");
		const checksum = buf.subarray(64, 128).toString("ascii");
		if (key !== expectedKey) return null;
		const payload = buf.subarray(128);
		if (digest(payload) !== checksum) return null;
		const obj = v8.deserialize(payload);
		if (!obj || typeof obj !== "object") return null;
		return obj;
	} catch {
		return null;
	}
}

function saveBinCache(file, key, data) {
	try {
		const payload = v8.serialize(data);
		if (payload.byteLength + 128 > MAX_CACHE_BYTES) return;
		const header = Buffer.from(key + digest(payload), "ascii");
		writeAtomic(file, Buffer.concat([header, payload]));
	} catch {}
}

function pruneCssDir(cssDir) {
	try {
		const names = fs
			.readdirSync(cssDir)
			.filter((name) => name.endsWith(".css"));
		if (names.length <= MAX_CSS_ENTRIES) return;
		const entries = names
			.map((name) => {
				const full = path.join(cssDir, name);
				const st = fs.lstatSync(full, { throwIfNoEntry: false });
				return st?.isFile() ? { full, mtimeMs: st.mtimeMs } : null;
			})
			.filter(Boolean)
			.sort((a, b) => b.mtimeMs - a.mtimeMs);
		for (const stale of entries.slice(MAX_CSS_ENTRIES)) {
			fs.rmSync(stale.full, { force: true });
		}
	} catch {}
}

// --- Legacy direct expandTailwindAtRules cache (fallback when top-level
//     `tailwindcss` / `autoprefixer` packages are not present, e.g. unit tests) ---

function readLegacy(file, key) {
	try {
		const stat = fs.lstatSync(file);
		if (!stat.isFile() || stat.size > MAX_LEGACY_BYTES) return;
		const raw = fs.readFileSync(file, "utf8");
		if (
			raw.slice(0, 64) !== key ||
			raw.slice(64, 128) !== digest(raw.slice(128))
		)
			return;
		const entries = new Map(JSON.parse(raw.slice(128)));
		for (const [hash, tokens] of entries) {
			if (
				typeof hash !== "string" ||
				!Array.isArray(tokens) ||
				!tokens.every((s) => typeof s === "string")
			)
				return;
		}
		return entries;
	} catch {
		// First run or unusable cache.
	}
}

function saveLegacy(file, key, entries) {
	try {
		const data = JSON.stringify([...entries]);
		if (Buffer.byteLength(data) + 128 > MAX_LEGACY_BYTES) return;
		writeAtomic(file, Buffer.from(key + digest(data) + data, "utf8"));
	} catch {}
}

function prepareLegacy(context, version, defaultExtractor, file) {
	const { changedContent: inputs, tailwindConfig: config } = context;
	const { extract, transform } = config.content;
	if (
		!Array.isArray(inputs) ||
		inputs.length < 100 ||
		Object.keys(extract).length ||
		Object.keys(transform).length ||
		typeof config.prefix !== "string" ||
		typeof config.separator !== "string" ||
		inputs.some((item) => !item.file || !/^(?:jsx?|tsx?)$/.test(item.extension))
	)
		return;

	const key = digest(
		JSON.stringify([version, config.prefix, config.separator]),
	);
	const cached = readLegacy(file, key);
	const current = new Map();
	const scan = defaultExtractor(context);
	let changed = false;
	const tokens = new Set();
	for (const { file: src } of inputs) {
		const content = fs.readFileSync(src, "utf8");
		const hash = digest(content);
		if (current.has(hash)) continue;
		let matches = cached?.get(hash);
		if (!matches) {
			const lines = new Set(content.split("\n").map((line) => line.trim()));
			const found = new Set();
			for (const line of lines)
				for (const token of scan(line)) found.add(token);
			matches = [...found];
			changed = true;
		}
		current.set(hash, matches);
		for (const token of matches) tokens.add(token);
	}
	return {
		sources: [{ content: "cached", extension: inputs[0].extension }],
		extractor: () => [...tokens],
		publish() {
			if (changed || current.size !== cached?.size)
				saveLegacy(file, key, current);
		},
	};
}

function installExpandFallback(local, version, dir) {
	const entry = local.resolve("tailwindcss/lib/lib/expandTailwindAtRules");
	const { defaultExtractor } = local("tailwindcss/lib/lib/defaultExtractor");
	const expand = local(entry).default;
	if (typeof expand !== "function" || typeof defaultExtractor !== "function")
		return;
	const file = path.join(dir, digest(path.basename(process.cwd())));
	require.cache[entry].exports = {
		__esModule: true,
		default(context) {
			const run = expand(context);
			return async (root, result) => {
				let batch;
				try {
					batch = prepareLegacy(context, version, defaultExtractor, file);
				} catch {}
				if (!batch) return run(root, result);
				const { changedContent, tailwindConfig } = context;
				context.changedContent = batch.sources;
				context.tailwindConfig = {
					...tailwindConfig,
					content: {
						...tailwindConfig.content,
						extract: { DEFAULT: batch.extractor },
					},
				};
				try {
					const output = await run(root, result);
					batch.publish();
					return output;
				} finally {
					context.tailwindConfig = tailwindConfig;
					if (context.changedContent === batch.sources)
						context.changedContent = changedContent;
				}
			};
		},
	};
}

// --- Full lazy PostCSS (Tailwind + Autoprefixer) cache ---

function hasAnyTailwindSyntax(root) {
	let found = false;
	root.walkAtRules((rule) => {
		if (
			rule.name === "tailwind" ||
			rule.name === "apply" ||
			rule.name === "screen" ||
			rule.name === "layer" ||
			rule.name === "config"
		) {
			found = true;
			return false;
		}
	});
	if (found) return true;
	root.walkDecls((decl) => {
		if (decl.value.includes("theme(") || decl.value.includes("screen(")) {
			found = true;
			return false;
		}
	});
	return found;
}

function tailwindDirectivesIn(root) {
	const dirs = new Set();
	root.walkAtRules("tailwind", (rule) => {
		dirs.add(rule.params.trim());
	});
	return dirs;
}

function findWorkspaceRoot(cwd) {
	let dir = path.resolve(cwd);
	for (let i = 0; i < 6; i++) {
		if (
			fs.existsSync(path.join(dir, "pnpm-workspace.yaml")) ||
			fs.existsSync(path.join(dir, ".git"))
		) {
			return dir;
		}
		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return path.resolve(cwd);
}

// Single-pass grouped directory walk for `dir/**/*.ext` and `dir/**/*.{ext1,ext2}`,
// falling back to Tailwind's own `fast-glob` for any complex glob pattern.
function resolveContentFiles(wsRoot, relGlobs, twRequire) {
	const simpleExtRe =
		/^([^*?[\]{}]+)\/\*\*\/\*\.(?:\{([a-z0-9,]+)\}|([a-z0-9]+))$/i;
	const byDir = new Map();
	const complexGlobs = [];
	for (const glob of relGlobs) {
		const m = simpleExtRe.exec(glob);
		if (m) {
			const baseDir = path.resolve(wsRoot, m[1]);
			let exts = byDir.get(baseDir);
			if (!exts) {
				exts = new Set();
				byDir.set(baseDir, exts);
			}
			const list = m[2] ? m[2].split(",") : [m[3]];
			for (const ext of list) exts.add("." + ext.toLowerCase());
		} else {
			complexGlobs.push(path.resolve(wsRoot, glob));
		}
	}

	const files = new Set();
	for (const [baseDir, exts] of byDir) {
		const stack = [baseDir];
		while (stack.length) {
			const cur = stack.pop();
			let entries;
			try {
				entries = fs.readdirSync(cur, { withFileTypes: true });
			} catch {
				continue;
			}
			for (const entry of entries) {
				const name = entry.name;
				if (name === "node_modules" || name === ".next" || name === ".git")
					continue;
				const full = path.join(cur, name);
				if (entry.isDirectory()) {
					stack.push(full);
				} else if (entry.isFile()) {
					const dot = name.lastIndexOf(".");
					if (dot !== -1 && exts.has(name.slice(dot).toLowerCase())) {
						files.add(full);
					}
				}
			}
		}
	}

	if (complexGlobs.length > 0) {
		const fg = twRequire("fast-glob");
		for (const file of fg.sync(complexGlobs, {
			onlyFiles: true,
			ignore: ["**/node_modules/**", "**/.next/**"],
		})) {
			files.add(path.resolve(file));
		}
	}
	return [...files].sort();
}

function hashRelFiles(wsRoot, relFiles) {
	if (!Array.isArray(relFiles) || relFiles.length === 0) return null;
	const h = createHash("sha256");
	for (const rel of relFiles) {
		const abs = path.resolve(wsRoot, rel);
		try {
			const buf = fs.readFileSync(abs);
			h.update(rel);
			h.update("\0");
			h.update(buf);
			h.update("\0");
		} catch {
			return null;
		}
	}
	return h.digest("hex");
}

function computeBrowserslistKey(cwd, wsRoot) {
	const candidates = [
		path.join(cwd, ".browserslistrc"),
		path.join(wsRoot, ".browserslistrc"),
		path.join(cwd, "package.json"),
		path.join(wsRoot, "package.json"),
	];
	const h = createHash("sha256");
	for (const file of candidates) {
		try {
			const raw = fs.readFileSync(file, "utf8");
			if (file.endsWith("package.json")) {
				const pkg = JSON.parse(raw);
				h.update(JSON.stringify(pkg.browserslist ?? null));
			} else {
				h.update(raw);
			}
		} catch {}
		h.update("\0");
	}
	return h.digest("hex");
}

// Inspect the active PostCSS processor pipeline so we never skip or corrupt
// third-party PostCSS plugins if an app adds them alongside Tailwind/Autoprefixer.
function inspectPipeline(result) {
	const plugins = Array.isArray(result?.processor?.plugins)
		? result.processor.plugins
		: [];
	const names = plugins.map((p) => p?.postcssPlugin || "");
	const twIdx = names.indexOf("tailwindcss");
	const apIdx = names.indexOf("autoprefixer");
	const onlyKnown = names.every(
		(n) => n === "tailwindcss" || n === "autoprefixer",
	);
	return {
		onlyKnown,
		twFirst: twIdx === 0,
		hasApAfterTw: twIdx !== -1 && apIdx === twIdx + 1 && names.length === 2,
		twOnly: twIdx === 0 && names.length === 1,
		apOnlySafe: onlyKnown && apIdx !== -1,
	};
}

function install() {
	const cwd = process.cwd();
	const local = Module.createRequire(path.join(cwd, "package.json"));

	let twVersion;
	try {
		twVersion = local("tailwindcss/package.json").version;
	} catch {
		return;
	}
	if (!/^3\.4\.\d+$/.test(twVersion)) return;

	const cacheDir = tailwindCacheRoot();
	if (!cacheDir) return;

	// Check whether top-level `tailwindcss` is installed. Minimal fixtures that only
	// provide `tailwindcss/lib/lib/expandTailwindAtRules` use the fallback hook.
	let twEntry;
	try {
		twEntry = local.resolve("tailwindcss");
	} catch {
		installExpandFallback(local, twVersion, cacheDir);
		return;
	}

	let apVersion = "";
	let apEntry = null;
	try {
		apVersion = local("autoprefixer/package.json").version;
		apEntry = local.resolve("autoprefixer");
	} catch {
		// Autoprefixer is optional; Tailwind-only PostCSS configs still work.
	}

	const cssRoot = tailwindCacheRoot();
	const cssDir = cssRoot ? ensureSafeDir(cssRoot, "css") : null;
	if (!cssDir) return;

	const wsRoot = findWorkspaceRoot(cwd);
	const appRel = path.relative(wsRoot, cwd) || ".";
	const appId = digest(appRel);
	const metaFile = path.join(cacheDir, appId + ".meta.json");
	const tokenFile = path.join(cacheDir, appId + ".tokens.v8");

	const browsersKey = computeBrowserslistKey(cwd, wsRoot);
	const apEnvKey = digest(JSON.stringify(["ap-v2", apVersion, browsersKey]));
	const twApEnvKey = digest(
		JSON.stringify(["tw-ap-v2", twVersion, apVersion, browsersKey]),
	);
	const twOnlyEnvKey = digest(JSON.stringify(["tw-only-v2", twVersion]));

	let memMeta = null;
	function loadMeta() {
		if (memMeta) return memMeta;
		const raw = readVerifiedText(metaFile);
		if (!raw) return null;
		try {
			const parsed = JSON.parse(raw);
			if (parsed && typeof parsed === "object") {
				memMeta = parsed;
				return memMeta;
			}
		} catch {}
		return null;
	}
	function saveMeta(meta) {
		memMeta = meta;
		writeVerifiedText(metaFile, JSON.stringify(meta));
	}

	let memTokKey = null;
	let memByFile = null; // absFile -> { mtimeMs, size, hash }
	let memByHash = null; // contentHash -> string[]
	function loadTokens(key) {
		if (memTokKey === key && memByFile && memByHash) return;
		memTokKey = key;
		memByFile = new Map();
		memByHash = new Map();
		const loaded = readBinCache(tokenFile, key);
		if (loaded) {
			if (loaded.byFile instanceof Map) memByFile = loaded.byFile;
			if (loaded.byHash instanceof Map) memByHash = loaded.byHash;
		}
	}
	function persistTokens(key, byFile, byHash) {
		let trimmedByFile = byFile;
		if (byFile.size > MAX_BY_FILE_ENTRIES) {
			trimmedByFile = new Map();
			const prefix = wsRoot + path.sep;
			for (const [k, v] of byFile) {
				if (k.startsWith(prefix)) trimmedByFile.set(k, v);
			}
		}
		memByFile = trimmedByFile;
		memByHash = byHash;
		saveBinCache(tokenFile, key, { byFile: trimmedByFile, byHash });
	}

	// Lazy loaders for real tailwindcss & autoprefixer (only triggered on cache MISS).
	let realTwFactory = null;
	let realDefaultExtractor = null;
	let realApFactory = null;

	function loadRealTailwind() {
		if (realTwFactory) return realTwFactory;
		const expandEntry = local.resolve(
			"tailwindcss/lib/lib/expandTailwindAtRules",
		);
		const ptfEntry = local.resolve("tailwindcss/lib/processTailwindFeatures");
		realDefaultExtractor = local(
			"tailwindcss/lib/lib/defaultExtractor",
		).defaultExtractor;
		const origExpand = local(expandEntry).default;

		// Patch expandTailwindAtRules BEFORE loading processTailwindFeatures so
		// processTailwindFeatures binds our patched export.
		require.cache[expandEntry].exports = {
			__esModule: true,
			default(context) {
				const run = origExpand(context);
				return async (root, result) => {
					const dirs = tailwindDirectivesIn(root);
					if (dirs.size === 0) return root;
					const needsScan =
						dirs.has("utilities") ||
						dirs.has("components") ||
						dirs.has("variants") ||
						dirs.has("screens");
					if (!needsScan) {
						const saved = context.changedContent;
						context.changedContent = [];
						try {
							return await run(root, result);
						} finally {
							context.changedContent = saved;
						}
					}

					const config = context.tailwindConfig;
					const extractKeys = Object.keys(config.content?.extract || {});
					const transformKeys = Object.keys(config.content?.transform || {});
					const inputs = context.changedContent;
					const standardFiles =
						Array.isArray(inputs) &&
						inputs.length > 0 &&
						inputs.every(
							(item) => item.file && /^(?:jsx?|tsx?)$/.test(item.extension),
						);
					const canFastScan =
						extractKeys.length === 0 &&
						transformKeys.length === 0 &&
						typeof config.prefix === "string" &&
						typeof config.separator === "string" &&
						standardFiles;

					// If the wrapper already extracted all tokens for this run, hand them straight in.
					if (result.__kanplaTokens && canFastScan) {
						const { changedContent, tailwindConfig } = context;
						const toks = result.__kanplaTokens;
						context.changedContent = [{ content: "cached", extension: "tsx" }];
						context.tailwindConfig = {
							...tailwindConfig,
							content: {
								...tailwindConfig.content,
								extract: { DEFAULT: () => toks },
							},
						};
						try {
							return await run(root, result);
						} finally {
							context.tailwindConfig = tailwindConfig;
							if (context.changedContent !== changedContent)
								context.changedContent = changedContent;
						}
					}

					if (!canFastScan) {
						result.__kanplaMetaUpdate = { canFastScan: false };
						return run(root, result);
					}

					const tokKey = digest(
						JSON.stringify([twVersion, config.prefix, config.separator]),
					);
					loadTokens(tokKey);
					const scan = realDefaultExtractor(context);
					let dirty = false;
					const tokens = new Set();
					const nextByHash = inputs.length >= 100 ? new Map() : memByHash;
					const nextByFile = memByFile;

					for (const { file } of inputs) {
						let st;
						try {
							st = fs.statSync(file);
						} catch {
							continue;
						}
						const prev = nextByFile.get(file);
						let hash;
						let matches;
						if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) {
							hash = prev.hash;
							matches = memByHash.get(hash);
						}
						if (!matches) {
							const content = fs.readFileSync(file, "utf8");
							hash = digest(content);
							matches = memByHash.get(hash);
							if (!matches) {
								const lines = new Set(
									content.split("\n").map((line) => line.trim()),
								);
								const found = new Set();
								for (const line of lines)
									for (const tok of scan(line)) found.add(tok);
								matches = [...found];
							}
							dirty = true;
						}
						nextByHash.set(hash, matches);
						nextByFile.set(file, {
							mtimeMs: st.mtimeMs,
							size: st.size,
							hash,
						});
						for (const tok of matches) tokens.add(tok);
					}

					const { changedContent, tailwindConfig } = context;
					const tokList = [...tokens];
					context.changedContent = [
						{ content: "cached", extension: inputs[0].extension },
					];
					context.tailwindConfig = {
						...tailwindConfig,
						content: {
							...tailwindConfig.content,
							extract: { DEFAULT: () => tokList },
						},
					};
					try {
						const output = await run(root, result);
						if (
							dirty ||
							(inputs.length >= 100 && nextByHash.size !== memByHash.size)
						) {
							persistTokens(tokKey, nextByFile, nextByHash);
						}
						result.__kanplaMetaUpdate = {
							canFastScan: true,
							prefix: config.prefix,
							separator: config.separator,
							tokensHash: digest(tokList.slice().sort().join("\n")),
						};
						return output;
					} finally {
						context.tailwindConfig = tailwindConfig;
						if (context.changedContent !== changedContent)
							context.changedContent = changedContent;
					}
				};
			},
		};

		// Skip registering 6,000+ content file dependencies on base-only CSS files.
		const origPtf = local(ptfEntry).default;
		require.cache[ptfEntry].exports = {
			__esModule: true,
			default(setupContext) {
				const wrappedSetup = (opts) => {
					const dirs = opts.tailwindDirectives;
					const needsScan =
						dirs.has("utilities") ||
						dirs.has("components") ||
						dirs.has("variants") ||
						dirs.has("screens");
					if (dirs.size > 0 && !needsScan) {
						return setupContext({ ...opts, tailwindDirectives: new Set() });
					}
					return setupContext(opts);
				};
				const run = origPtf(wrappedSetup);
				return async (root, result) => {
					if (!hasAnyTailwindSyntax(root)) return;
					return run(root, result);
				};
			},
		};

		delete require.cache[twEntry];
		realTwFactory = local(twEntry);
		return realTwFactory;
	}

	function loadRealAutoprefixer() {
		if (realApFactory) return realApFactory;
		delete require.cache[apEntry];
		realApFactory = local(apEntry);
		return realApFactory;
	}

	function extractMetaFromMessages(messages, prevMeta, extra) {
		const configDeps = new Set(prevMeta?.configFiles || []);
		const dirGlobs = new Set(prevMeta?.contentGlobs || []);
		for (const msg of messages) {
			if (msg.type === "dependency" && msg.file) {
				const rel = path.relative(wsRoot, msg.file);
				if (
					rel &&
					!rel.startsWith("..") &&
					!rel.startsWith("node_modules" + path.sep) &&
					!/\.(?:css|tsx|jsx)$/.test(rel)
				) {
					configDeps.add(rel.split(path.sep).join("/"));
				}
			} else if (msg.type === "dir-dependency" && msg.dir && msg.glob) {
				const relDir = path.relative(wsRoot, msg.dir);
				if (!relDir.startsWith("..")) {
					dirGlobs.add(
						path.posix.join(relDir.split(path.sep).join("/"), msg.glob),
					);
				}
			}
		}
		return {
			twVersion,
			canFastScan:
				extra?.canFastScan !== undefined
					? extra.canFastScan
					: (prevMeta?.canFastScan ?? false),
			prefix: extra?.prefix ?? prevMeta?.prefix ?? "",
			separator: extra?.separator ?? prevMeta?.separator ?? ":",
			configFiles: [...configDeps].sort(),
			contentGlobs: [...dirGlobs].sort(),
		};
	}

	function emitDepMessages(result, meta, includeContentDirs) {
		for (const rel of meta.configFiles) {
			result.messages.push({
				type: "dependency",
				plugin: "tailwindcss",
				file: path.resolve(wsRoot, rel),
				parent: result.opts.from,
			});
		}
		if (includeContentDirs) {
			for (const relGlob of meta.contentGlobs) {
				const idx = relGlob.indexOf("/*");
				const dirRel = idx === -1 ? relGlob : relGlob.slice(0, idx);
				const glob = idx === -1 ? "**/*" : relGlob.slice(idx + 1);
				result.messages.push({
					type: "dir-dependency",
					plugin: "tailwindcss",
					dir: path.resolve(wsRoot, dirRel),
					glob,
					parent: result.opts.from,
				});
			}
		}
	}

	function saveCss(cacheKey, cssText) {
		writeVerifiedText(path.join(cssDir, cacheKey + ".css"), cssText);
		pruneCssDir(cssDir);
	}

	// Install lazy wrapper for `tailwindcss` in require.cache.
	const twMod = new Module(twEntry);
	twMod.filename = twEntry;
	twMod.loaded = true;
	const twWrapper = function kanplaTailwindWrapper(configOrPath) {
		let realPlugin = null;
		const getRealPlugin = () => {
			if (!realPlugin) {
				realPlugin = loadRealTailwind()(configOrPath);
			}
			return realPlugin;
		};

		const isDefaultCfg =
			!configOrPath ||
			(typeof configOrPath === "object" &&
				Object.keys(configOrPath).length === 0);

		return {
			postcssPlugin: "tailwindcss",
			async Once(root, helper) {
				const { result } = helper;
				if (!hasAnyTailwindSyntax(root)) {
					return;
				}

				const pipeline = inspectPipeline(result);
				const canCacheCombined = isDefaultCfg && pipeline.hasApAfterTw;
				const canCacheTwOnly = isDefaultCfg && pipeline.twOnly;
				const canCacheCss = canCacheCombined || canCacheTwOnly;
				const envKey = canCacheCombined ? twApEnvKey : twOnlyEnvKey;

				const rawCss = root.source?.input?.css ?? root.toString();
				const inputHash = digest(rawCss);
				const dirs = tailwindDirectivesIn(root);
				const needsScan =
					dirs.has("utilities") ||
					dirs.has("components") ||
					dirs.has("variants") ||
					dirs.has("screens");

				const meta = canCacheCss ? loadMeta() : null;
				const configHash =
					meta && meta.twVersion === twVersion && meta.configFiles?.length
						? hashRelFiles(wsRoot, meta.configFiles)
						: null;

				// Fast path 1: base-only / @apply-only CSS (no @tailwind utilities/components).
				if (canCacheCss && configHash && !needsScan) {
					const cacheKey = digest(
						JSON.stringify(["tw-base", envKey, configHash, inputHash]),
					);
					const cachedCss = readVerifiedText(
						path.join(cssDir, cacheKey + ".css"),
					);
					if (cachedCss !== null) {
						const parsed = helper.postcss.parse(cachedCss, {
							from: result.opts.from,
						});
						root.removeAll();
						root.append(parsed.nodes);
						emitDepMessages(result, meta, false);
						if (canCacheCombined) result.__kanplaSkipAp = true;
						return;
					}
					result.__kanplaSaveKey = cacheKey;
				}

				// Fast path 2: full @tailwind utilities CSS (standard default extractor).
				if (
					canCacheCss &&
					configHash &&
					needsScan &&
					meta.canFastScan === true &&
					meta.contentGlobs?.length
				) {
					const tokKey = digest(
						JSON.stringify([twVersion, meta.prefix, meta.separator]),
					);
					loadTokens(tokKey);
					const contentFiles = resolveContentFiles(
						wsRoot,
						meta.contentGlobs,
						Module.createRequire(twEntry),
					);
					const allJsTs =
						contentFiles.length > 0 &&
						contentFiles.every((f) => /\.(?:jsx?|tsx?)$/i.test(f));

					if (allJsTs) {
						const tokens = new Set();
						const missingFiles = [];
						let dirtyByFile = false;

						for (const file of contentFiles) {
							let st;
							try {
								st = fs.statSync(file);
							} catch {
								continue;
							}
							const prev = memByFile.get(file);
							let matches;
							if (
								prev &&
								prev.mtimeMs === st.mtimeMs &&
								prev.size === st.size
							) {
								matches = memByHash.get(prev.hash);
							}
							if (!matches) {
								const content = fs.readFileSync(file, "utf8");
								const hash = digest(content);
								matches = memByHash.get(hash);
								if (matches) {
									memByFile.set(file, {
										mtimeMs: st.mtimeMs,
										size: st.size,
										hash,
									});
									dirtyByFile = true;
								} else {
									missingFiles.push({ file, st, content, hash });
								}
							}
							if (matches) {
								for (const tok of matches) tokens.add(tok);
							}
						}

						if (missingFiles.length > 0) {
							if (!realDefaultExtractor) {
								realDefaultExtractor = local(
									"tailwindcss/lib/lib/defaultExtractor",
								).defaultExtractor;
							}
							const scan = realDefaultExtractor({
								tailwindConfig: { separator: meta.separator },
							});
							for (const item of missingFiles) {
								const lines = new Set(
									item.content.split("\n").map((line) => line.trim()),
								);
								const found = new Set();
								for (const line of lines)
									for (const tok of scan(line)) found.add(tok);
								const matches = [...found];
								memByHash.set(item.hash, matches);
								memByFile.set(item.file, {
									mtimeMs: item.st.mtimeMs,
									size: item.st.size,
									hash: item.hash,
								});
								for (const tok of matches) tokens.add(tok);
							}
							persistTokens(tokKey, memByFile, memByHash);
						} else if (dirtyByFile) {
							persistTokens(tokKey, memByFile, memByHash);
						}

						const tokList = [...tokens];
						const tokensHash = digest(tokList.slice().sort().join("\n"));
						const cacheKey = digest(
							JSON.stringify([
								"tw-full",
								envKey,
								configHash,
								inputHash,
								tokensHash,
							]),
						);
						const cachedCss = readVerifiedText(
							path.join(cssDir, cacheKey + ".css"),
						);
						if (cachedCss !== null) {
							const parsed = helper.postcss.parse(cachedCss, {
								from: result.opts.from,
							});
							root.removeAll();
							root.append(parsed.nodes);
							emitDepMessages(result, meta, true);
							if (canCacheCombined) result.__kanplaSkipAp = true;
							return;
						}
						result.__kanplaTokens = tokList;
						result.__kanplaSaveKey = cacheKey;
					}
				}

				// Cache miss: run real Tailwind.
				const plugin = getRealPlugin();
				const plugins = Array.isArray(plugin.plugins)
					? plugin.plugins
					: [plugin];
				for (const p of plugins) {
					if (typeof p === "function") {
						await p(root, result);
					} else if (p && typeof p.Once === "function") {
						await p.Once(root, helper);
					}
				}

				if (canCacheCss) {
					// If config changed, start fresh dep list instead of carrying stale paths.
					const baseMeta = configHash ? meta : null;
					const updatedMeta = extractMetaFromMessages(
						result.messages,
						baseMeta,
						result.__kanplaMetaUpdate,
					);
					if (updatedMeta.configFiles.length > 0) {
						saveMeta(updatedMeta);
						const newConfigHash = hashRelFiles(wsRoot, updatedMeta.configFiles);
						if (newConfigHash && !result.__kanplaSaveKey) {
							if (!needsScan) {
								result.__kanplaSaveKey = digest(
									JSON.stringify(["tw-base", envKey, newConfigHash, inputHash]),
								);
							} else if (
								updatedMeta.canFastScan &&
								result.__kanplaMetaUpdate?.tokensHash
							) {
								result.__kanplaSaveKey = digest(
									JSON.stringify([
										"tw-full",
										envKey,
										newConfigHash,
										inputHash,
										result.__kanplaMetaUpdate.tokensHash,
									]),
								);
							}
						}
					}
					if (canCacheTwOnly && result.__kanplaSaveKey) {
						saveCss(result.__kanplaSaveKey, root.toString());
					}
				}
			},
		};
	};
	twWrapper.postcss = true;
	twMod.exports = twWrapper;
	require.cache[twEntry] = twMod;

	if (!apEntry) return;

	// Install lazy wrapper for `autoprefixer` in require.cache.
	const apMod = new Module(apEntry);
	apMod.filename = apEntry;
	apMod.loaded = true;
	const apWrapper = function kanplaAutoprefixerWrapper(opts) {
		let realApPlugin = null;
		const getRealAp = () => {
			if (!realApPlugin) {
				realApPlugin = loadRealAutoprefixer()(opts);
			}
			return realApPlugin;
		};

		const isDefaultOpts =
			!opts || (typeof opts === "object" && Object.keys(opts).length === 0);

		return {
			postcssPlugin: "autoprefixer",
			async Once(root, helper) {
				const { result } = helper;
				if (result.__kanplaSkipAp) {
					return;
				}
				if (result.__kanplaSaveKey) {
					const p = getRealAp();
					if (typeof p.Once === "function") await p.Once(root, helper);
					else if (typeof p === "function") await p(root, result);
					saveCss(result.__kanplaSaveKey, root.toString());
					return;
				}
				// Static non-Tailwind CSS file (e.g. fontawesome.css, emoji-mart.css).
				const pipeline = inspectPipeline(result);
				if (isDefaultOpts && pipeline.apOnlySafe) {
					const rawCss = root.source?.input?.css ?? root.toString();
					const cacheKey = digest(
						JSON.stringify(["ap-only", apEnvKey, digest(rawCss)]),
					);
					const cachedCss = readVerifiedText(
						path.join(cssDir, cacheKey + ".css"),
					);
					if (cachedCss !== null) {
						const parsed = helper.postcss.parse(cachedCss, {
							from: result.opts.from,
						});
						root.removeAll();
						root.append(parsed.nodes);
						return;
					}
					const p = getRealAp();
					if (typeof p.Once === "function") await p.Once(root, helper);
					else if (typeof p === "function") await p(root, result);
					saveCss(cacheKey, root.toString());
					return;
				}
				const p = getRealAp();
				if (typeof p.Once === "function") await p.Once(root, helper);
				else if (typeof p === "function") await p(root, result);
			},
		};
	};
	apWrapper.postcss = true;
	apMod.exports = apWrapper;
	require.cache[apEntry] = apMod;
}

if (path.basename(process.argv[1] || "").includes("transforms_postcss")) {
	try {
		install();
	} catch {
		// Tailwind is optional and its integration points can change on upgrade.
	}
}
