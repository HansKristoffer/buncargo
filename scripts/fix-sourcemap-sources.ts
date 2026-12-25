import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

interface SourceMap {
	sources?: string[];
	sourcesContent?: unknown;
}

/**
 * The map a build output ships with: right source paths and no source text,
 * which was more than twice the size of the JavaScript. `sourcesContent` stays
 * as one `null` per source: Bun rejects a map without it.
 *
 * `bun build` writes `sources` relative to the output directory, wrong for any
 * map below its top level, so each path is made relative to its own map.
 */
export function shippedSourceMap(
	map: SourceMap,
	mapPath: string,
	outdir: string,
): SourceMap {
	const sources = map.sources ?? [];
	return {
		...map,
		sources: sources.map((source) =>
			relative(dirname(mapPath), resolve(outdir, source)),
		),
		sourcesContent: sources.map(() => null),
	};
}

function mapsUnder(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true, recursive: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith(".js.map"))
		.map((entry) => join(entry.parentPath, entry.name));
}

if (import.meta.main) {
	const outdir = resolve(process.argv[2] ?? "dist");

	for (const path of mapsUnder(outdir)) {
		const map = JSON.parse(readFileSync(path, "utf8"));
		writeFileSync(path, JSON.stringify(shippedSourceMap(map, path, outdir)));
	}
}
