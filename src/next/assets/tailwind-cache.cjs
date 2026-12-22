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

// --- Full lazy PostCSS (Tailwind + Autoprefixer) cache ---

function hasAnyTailwindSyntax(root) {
	let found = false;
	root.walkAtRules(/^(?:tailwind|apply|screen|layer|config)$/, () => {
		found = true;
		return false;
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

/** Whether these `@tailwind` directives make Tailwind read the content files. */
function readsContent(directives) {
	return ["utilities", "components", "variants", "screens"].some((name) =>
		directives.has(name),
	);
}

/** The class candidates in a file, each distinct line scanned once. */
function extractTokens(content, scan) {
	const lines = new Set(content.split("\n").map((line) => line.trim()));
	const found = new Set();
	for (const line of lines) for (const token of scan(line)) found.add(token);
	return [...found];
}

/** Run Tailwind on `tokens` alone, in place of the content files they are from. */
async function withTokens(context, tokens, run) {
	const { changedContent, tailwindConfig } = context;
	context.changedContent = [{ content: "cached", extension: "tsx" }];
	context.tailwindConfig = {
		...tailwindConfig,
		content: {
			...tailwindConfig.content,
			extract: { DEFAULT: () => tokens },
		},
	};
	try {
		return await run();
	} finally {
		context.tailwindConfig = tailwindConfig;
		context.changedContent = changedContent;
	}
}

const hashTokens = (tokens) => digest([...tokens].sort().join("\n"));
const cssKey = (...parts) => digest(JSON.stringify(parts));
const inputHashOf = (root) =>
	digest(root.source?.input?.css ?? root.toString());
const isEmptyOptions = (options) =>
	!options ||
	(typeof options === "object" && Object.keys(options).length === 0);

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

/** `dir` and the directories above it, up to `top`. */
function dirsUpTo(dir, top) {
	const parent = path.dirname(dir);
	const isLast = dir === top || parent === dir;
	return isLast ? [dir] : [dir, ...dirsUpTo(parent, top)];
}

/** Everything Browserslist takes Autoprefixer's browsers from. */
function computeBrowserslistKey(cwd, wsRoot) {
	const { BROWSERSLIST, BROWSERSLIST_CONFIG, BROWSERSLIST_ENV } = process.env;
	const names = [".browserslistrc", "browserslist", "package.json"];
	const files = dirsUpTo(path.resolve(cwd), wsRoot).flatMap((dir) =>
		names.map((name) => path.join(dir, name)),
	);
	if (BROWSERSLIST_CONFIG) files.push(path.resolve(cwd, BROWSERSLIST_CONFIG));

	const h = createHash("sha256");
	h.update(JSON.stringify([BROWSERSLIST, BROWSERSLIST_ENV]));
	for (const file of files) {
		h.update("\0");
		try {
			const raw = fs.readFileSync(file, "utf8");
			const { browserslist = null } = file.endsWith("package.json")
				? JSON.parse(raw)
				: { browserslist: raw };
			h.update(JSON.stringify(browserslist));
		} catch {}
	}
	return h.digest("hex");
}

/** The names of the PostCSS plugins in this run, `""` for one without a name. */
function pluginNames(result) {
	return result.processor.plugins.map((plugin) => plugin.postcssPlugin || "");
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

	const twEntry = local.resolve("tailwindcss");
	let apVersion = "";
	let apEntry = null;
	try {
		apVersion = local("autoprefixer/package.json").version;
		apEntry = local.resolve("autoprefixer");
	} catch {
		// Autoprefixer is optional; Tailwind-only PostCSS configs still work.
	}

	const cssDir = ensureSafeDir(cacheDir, "css");
	if (!cssDir) return;

	const wsRoot = findWorkspaceRoot(cwd);
	const appRel = path.relative(wsRoot, cwd) || ".";
	const appId = digest(appRel);
	const metaFile = path.join(cacheDir, appId + ".meta.json");
	const tokenFile = path.join(cacheDir, appId + ".tokens.v8");

	const browsersKey = computeBrowserslistKey(cwd, wsRoot);
	// v2 of these two holds stylesheets Autoprefixer never ran on.
	const apEnvKey = cssKey("ap-v3", apVersion, browsersKey);
	const twApEnvKey = cssKey("tw-ap-v3", twVersion, apVersion, browsersKey);
	const twOnlyEnvKey = cssKey("tw-only-v2", twVersion);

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
		if (memTokKey === key) return;
		const loaded = readBinCache(tokenFile, key);
		memTokKey = key;
		memByFile = loaded?.byFile instanceof Map ? loaded.byFile : new Map();
		memByHash = loaded?.byHash instanceof Map ? loaded.byHash : new Map();
	}
	function persistTokens(byHash) {
		if (memByFile.size > MAX_BY_FILE_ENTRIES) {
			const prefix = wsRoot + path.sep;
			memByFile = new Map(
				[...memByFile].filter(([file]) => file.startsWith(prefix)),
			);
		}
		memByHash = byHash;
		saveBinCache(tokenFile, memTokKey, { byFile: memByFile, byHash });
	}

	/**
	 * The class candidates in `files`, from the cache by a file's mtime and size,
	 * else by its content. Tailwind's extractor is loaded only for content never
	 * seen. With `prune`, what none of `files` holds leaves the cache.
	 */
	function collectTokens(files, { prefix, separator }, prune) {
		loadTokens(digest(JSON.stringify([twVersion, prefix, separator])));
		let scan;
		const extract = (content) => {
			scan ??= local("tailwindcss/lib/lib/defaultExtractor").defaultExtractor({
				tailwindConfig: { prefix, separator },
			});
			return extractTokens(content, scan);
		};

		const tokens = new Set();
		const seen = new Map();
		let dirty = false;
		for (const file of files) {
			let st;
			try {
				st = fs.statSync(file);
			} catch {
				continue;
			}
			const prev = memByFile.get(file);
			const untouched =
				prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size;
			let hash = untouched ? prev.hash : undefined;
			let matches = memByHash.get(hash);
			if (!matches) {
				const content = fs.readFileSync(file, "utf8");
				hash = digest(content);
				matches = memByHash.get(hash) ?? extract(content);
				memByHash.set(hash, matches);
				memByFile.set(file, { mtimeMs: st.mtimeMs, size: st.size, hash });
				dirty = true;
			}
			seen.set(hash, matches);
			for (const token of matches) tokens.add(token);
		}

		if (dirty || (prune && seen.size !== memByHash.size)) {
			persistTokens(prune ? seen : memByHash);
		}
		return [...tokens];
	}

	// Lazy loaders for real tailwindcss & autoprefixer (only triggered on cache MISS).
	let realTwFactory = null;
	let realApFactory = null;

	function loadRealTailwind() {
		if (realTwFactory) return realTwFactory;
		const expandEntry = local.resolve(
			"tailwindcss/lib/lib/expandTailwindAtRules",
		);
		const ptfEntry = local.resolve("tailwindcss/lib/processTailwindFeatures");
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
					const inputs = context.changedContent;
					if (!readsContent(dirs)) {
						context.changedContent = [];
						try {
							return await run(root, result);
						} finally {
							context.changedContent = inputs;
						}
					}

					const { content, prefix, separator } = context.tailwindConfig;
					const canFastScan =
						Object.keys(content?.extract || {}).length === 0 &&
						Object.keys(content?.transform || {}).length === 0 &&
						typeof prefix === "string" &&
						typeof separator === "string" &&
						Array.isArray(inputs) &&
						inputs.length > 0 &&
						inputs.every(
							(item) => item.file && /^(?:jsx?|tsx?)$/.test(item.extension),
						);
					if (!canFastScan) {
						result.__kanplaMetaUpdate = { canFastScan: false };
						return run(root, result);
					}

					// Already extracted by the wrapper when it looked for a cached build.
					let tokens = result.__kanplaTokens;
					if (!tokens) {
						const files = inputs.map((item) => item.file);
						// Fewer may be only what changed since the last run: drop nothing then.
						const prune = files.length >= 100;
						tokens = collectTokens(files, { prefix, separator }, prune);
						result.__kanplaMetaUpdate = {
							canFastScan: true,
							prefix,
							separator,
							tokensHash: hashTokens(tokens),
						};
					}
					return withTokens(context, tokens, () => run(root, result));
				};
			},
		};

		// Skip registering 6,000+ content file dependencies on base-only CSS files.
		const origPtf = local(ptfEntry).default;
		require.cache[ptfEntry].exports = {
			__esModule: true,
			default(setupContext) {
				const run = origPtf((opts) => {
					const dirs = opts.tailwindDirectives;
					return dirs.size > 0 && !readsContent(dirs)
						? setupContext({ ...opts, tailwindDirectives: new Set() })
						: setupContext(opts);
				});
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
			canFastScan: extra?.canFastScan ?? prevMeta?.canFastScan ?? false,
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

	const cssFile = (key) => path.join(cssDir, key + ".css");
	function saveCss(key, root) {
		writeVerifiedText(cssFile(key), root.toString());
		pruneCssDir(cssDir);
	}
	/** Put the build cached under `key` in the stylesheet's place, if there is one. */
	function serveCached(key, root, helper) {
		const css = readVerifiedText(cssFile(key));
		if (css === null) return false;
		const { from } = helper.result.opts;
		const { nodes } = helper.postcss.parse(css, { from });
		root.removeAll();
		root.append(nodes);
		return true;
	}

	// Install lazy wrapper for `tailwindcss` in require.cache.
	const twMod = new Module(twEntry);
	twMod.filename = twEntry;
	twMod.loaded = true;
	const twWrapper = function kanplaTailwindWrapper(configOrPath) {
		let realPlugin = null;
		const runTailwind = async (root, helper) => {
			realPlugin ??= loadRealTailwind()(configOrPath);
			for (const plugin of realPlugin.plugins ?? [realPlugin]) {
				if (typeof plugin === "function") await plugin(root, helper.result);
				else await plugin.Once?.(root, helper);
			}
		};

		return {
			postcssPlugin: "tailwindcss",
			async Once(root, helper) {
				const { result } = helper;
				if (!hasAnyTailwindSyntax(root)) return;
				// Its input no longer names what this stylesheet holds.
				result.__kanplaBuilt = true;

				const names = pluginNames(result).join();
				const withAutoprefixer =
					names === "tailwindcss,autoprefixer" &&
					result.processor.plugins[1].cacheable;
				const cacheable =
					isEmptyOptions(configOrPath) &&
					(withAutoprefixer || names === "tailwindcss");
				if (!cacheable) return runTailwind(root, helper);

				const envKey = withAutoprefixer ? twApEnvKey : twOnlyEnvKey;
				const inputHash = inputHashOf(root);
				const needsScan = readsContent(tailwindDirectivesIn(root));
				const meta = loadMeta();
				const configHash =
					meta?.twVersion === twVersion
						? hashRelFiles(wsRoot, meta.configFiles)
						: null;

				let key = null;
				if (configHash && !needsScan) {
					// Base-only / @apply-only CSS (no @tailwind utilities/components).
					key = cssKey("tw-base", envKey, configHash, inputHash);
				} else if (configHash && meta.canFastScan && meta.contentGlobs.length) {
					// Full @tailwind utilities CSS (standard default extractor).
					const files = resolveContentFiles(
						wsRoot,
						meta.contentGlobs,
						Module.createRequire(twEntry),
					);
					const allJsTs =
						files.length > 0 &&
						files.every((file) => /\.(?:jsx?|tsx?)$/i.test(file));
					if (allJsTs) {
						const tokens = collectTokens(files, meta, false);
						const tokensHash = hashTokens(tokens);
						key = cssKey("tw-full", envKey, configHash, inputHash, tokensHash);
						result.__kanplaTokens = tokens;
					}
				}
				if (key && serveCached(key, root, helper)) {
					emitDepMessages(result, meta, needsScan);
					result.__kanplaPrefixed = withAutoprefixer;
					return;
				}

				await runTailwind(root, helper);

				// If config changed, start fresh dep list instead of carrying stale paths.
				const update = result.__kanplaMetaUpdate;
				const updatedMeta = extractMetaFromMessages(
					result.messages,
					configHash ? meta : null,
					update,
				);
				if (updatedMeta.configFiles.length > 0) {
					saveMeta(updatedMeta);
					const newConfigHash = hashRelFiles(wsRoot, updatedMeta.configFiles);
					if (newConfigHash && !key && !needsScan) {
						key = cssKey("tw-base", envKey, newConfigHash, inputHash);
					} else if (newConfigHash && !key && update?.tokensHash) {
						key = cssKey(
							"tw-full",
							envKey,
							newConfigHash,
							inputHash,
							update.tokensHash,
						);
					}
				}
				if (!key) return;
				// Autoprefixer's turn comes later; its wrapper saves what both made.
				if (withAutoprefixer) result.__kanplaSaveKey = key;
				else saveCss(key, root);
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
		const runAutoprefixer = async (root, helper) => {
			realApPlugin ??= loadRealAutoprefixer()(opts);
			// Autoprefixer 10 does its work in the `OnceExit` that `prepare()` returns.
			const hooks = realApPlugin.prepare?.(helper.result) ?? realApPlugin;
			await hooks.Once?.(root, helper);
			await hooks.OnceExit?.(root, helper);
		};
		// The options are no part of a key, so only a run without any is cached.
		const cacheable = isEmptyOptions(opts);

		return {
			postcssPlugin: "autoprefixer",
			cacheable,
			async OnceExit(root, helper) {
				const { result } = helper;
				if (result.__kanplaPrefixed) return;

				let key = result.__kanplaSaveKey;
				// A stylesheet Tailwind leaves alone (fontawesome.css, emoji-mart.css) is
				// named by its input.
				const isStatic =
					cacheable &&
					!result.__kanplaBuilt &&
					pluginNames(result).every(
						(name) => name === "tailwindcss" || name === "autoprefixer",
					);
				if (isStatic) {
					key = cssKey("ap-only", apEnvKey, inputHashOf(root));
					if (serveCached(key, root, helper)) return;
				}
				await runAutoprefixer(root, helper);
				if (key) saveCss(key, root);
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
