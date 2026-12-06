import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { findDocProblems, formatDocProblem, markdownFiles } from "./docs";

/**
 * buncargo's own Markdown, held to `buncargo check docs` with backticked paths
 * on, plus the one thing that check leaves out: a link's `#anchor` naming a
 * heading of the file it points at.
 */
const ROOT = resolve(import.meta.dir, "..", "..", "..", "..");

// A vendored upstream skill, kept word for word.
const VENDORED = ".agents/skills/improve-codebase-architecture/**";

const LINK = /\]\(([^)\s]+)\)/g;

/** GitHub's anchor for a heading: lowercased, punctuation dropped, spaces as dashes. */
function headingAnchor(heading: string): string {
	return heading
		.trim()
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\s_-]/gu, "")
		.replace(/\s/g, "-");
}

/** Every anchor a Markdown file's headings produce, duplicates numbered as GitHub does. */
function anchorsOf(path: string): Set<string> {
	const anchors = new Set<string>();
	const seen = new Map<string, number>();
	let inCodeFence = false;

	for (const line of readFileSync(path, "utf8").split("\n")) {
		if (line.trimStart().startsWith("```")) inCodeFence = !inCodeFence;
		const heading = /^#{1,6}\s+(.*)$/.exec(line)?.[1];
		if (inCodeFence || heading === undefined) continue;

		const anchor = headingAnchor(heading);
		const count = seen.get(anchor) ?? 0;
		seen.set(anchor, count + 1);
		anchors.add(count === 0 ? anchor : `${anchor}-${count}`);
	}

	return anchors;
}

describe("the repository's own docs", () => {
	const files = markdownFiles(ROOT).filter(
		(file) => !new Bun.Glob(VENDORED).match(file),
	);

	it("pass `buncargo check docs` with paths checked", () => {
		const problems = findDocProblems(ROOT, files, {}).map(formatDocProblem);

		expect(problems).toEqual([]);
	});

	it("link only to headings that exist", () => {
		const broken: string[] = [];
		const anchorCache = new Map<string, Set<string>>();

		for (const file of files) {
			const path = join(ROOT, file);
			if (!existsSync(path)) continue;

			let inCodeFence = false;
			for (const [index, text] of readFileSync(path, "utf8")
				.split("\n")
				.entries()) {
				if (text.trimStart().startsWith("```")) inCodeFence = !inCodeFence;
				if (inCodeFence) continue;

				for (const [, target = ""] of text.matchAll(LINK)) {
					const [linked = "", anchor] = target.split("#");
					const isLocal = !/^[a-z][a-z0-9+.-]*:/i.test(target);
					if (!isLocal || anchor === undefined) continue;

					const targetPath = linked ? resolve(dirname(path), linked) : path;
					if (!targetPath.endsWith(".md") || !existsSync(targetPath)) continue;

					const anchors = anchorCache.get(targetPath) ?? anchorsOf(targetPath);
					anchorCache.set(targetPath, anchors);
					if (anchors.has(anchor)) continue;

					broken.push(
						`${file}:${index + 1}: #${anchor} is not a heading of ${relative(ROOT, targetPath)}`,
					);
				}
			}
		}

		expect(broken).toEqual([]);
	});
});
