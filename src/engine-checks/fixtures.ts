import { readFileSync } from "node:fs";
import { relative } from "node:path";
import {
	collectSourceFiles,
	normalizeRepoPath,
	resolveRoot,
	toPosixPath,
} from "./paths";
import { scanEngineSources } from "./scan";
import type { EngineScanConfig } from "./types";

const EXPECT_COMMENT = /(?:\/\/|\/\*)\s*expect:\s*([a-z-]+(?:\s*,\s*[a-z-]+)*)/;

function parseExpectedAnnotations(
	rootDir: string,
	files: readonly string[],
): Set<string> {
	const expected = new Set<string>();

	for (const file of files) {
		const relFile = toPosixPath(relative(rootDir, file));
		const lines = readFileSync(file, "utf8").split("\n");

		for (let index = 0; index < lines.length; index++) {
			const line = lines[index] ?? "";
			const match = EXPECT_COMMENT.exec(line);
			const ruleList = match?.[1];
			if (!ruleList) continue;

			for (const rawRule of ruleList.split(",")) {
				const rule = rawRule.trim();
				if (rule) expected.add(`${relFile}:${index + 1} ${rule}`);
			}
		}
	}

	return expected;
}

/**
 * Verifies a fixture directory where lines annotated `// expect: <rule>` must produce
 * exactly those findings and no other line produces any (proves every rule still fires).
 */
export async function verifyEngineFixtures(
	root: string,
	fixtureDir: string,
	config: Omit<EngineScanConfig, "paths">,
): Promise<string[]> {
	const rootDir = resolveRoot(root);
	const violations = await scanEngineSources(rootDir, {
		...config,
		paths: [fixtureDir],
	});

	const fixtureFiles = collectSourceFiles(rootDir, [fixtureDir]);
	if (fixtureFiles.length === 0) {
		const displayDir = normalizeRepoPath(fixtureDir);
		return [`No fixture source files found in ${displayDir}`];
	}

	const expected = parseExpectedAnnotations(rootDir, fixtureFiles);
	const actual = new Set(
		violations.map((v) => `${v.file}:${v.line} ${v.rule}`),
	);

	const missing = [...expected]
		.filter((entry) => !actual.has(entry))
		.sort()
		.map((entry) => `expected violation did not fire: ${entry}`);
	const unexpected = [...actual]
		.filter((entry) => !expected.has(entry))
		.sort()
		.map((entry) => `unexpected violation: ${entry}`);

	return [...missing, ...unexpected];
}
