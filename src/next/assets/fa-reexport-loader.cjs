// Turbopack loader that modularizes FontAwesome `export { fa... } from`
// re-exports, which SWC's `modularizeImports` leaves pointing at the multi-MB
// monolithic `index.mjs` barrel. Driven dynamically by the packages discovered
// in `dev-adapter.mjs` — keep dependency-free.
"use strict";

module.exports = function faReexportLoader(source) {
	const opts =
		this && typeof this.getOptions === "function" ? this.getOptions() : {};
	const allowed = new Set(Array.isArray(opts?.packages) ? opts.packages : []);
	if (allowed.size === 0) return source;

	const reexportRe =
		/export\s*\{([^}]*)\}\s*from\s*(['"])(@fortawesome\/[a-z0-9-]+-svg-icons)\2\s*;?/g;

	let changed = false;
	const out = source.replace(reexportRe, (full, body, quote, pkg) => {
		if (!allowed.has(pkg)) return full;
		const rawSpecs = body
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean);
		if (rawSpecs.length === 0) return full;

		const iconExports = [];
		const remaining = [];
		for (const spec of rawSpecs) {
			// Never touch `type` re-exports or non-icon exports (e.g. `fas`, `prefix`).
			if (/^type\s+/.test(spec)) {
				remaining.push(spec);
				continue;
			}
			const m = /^(fa[A-Z0-9][A-Za-z0-9]*)(?:\s+as\s+([A-Za-z0-9_$]+))?$/.exec(
				spec,
			);
			if (m) {
				const member = m[1];
				const alias = m[2];
				const clause = alias ? `${member} as ${alias}` : member;
				iconExports.push(
					`export { ${clause} } from ${quote}${pkg}/${member}${quote};`,
				);
			} else {
				remaining.push(spec);
			}
		}
		if (iconExports.length === 0) return full;
		changed = true;
		if (remaining.length > 0) {
			iconExports.push(
				`export { ${remaining.join(", ")} } from ${quote}${pkg}${quote};`,
			);
		}
		return iconExports.join("\n");
	});

	return changed ? out : source;
};
