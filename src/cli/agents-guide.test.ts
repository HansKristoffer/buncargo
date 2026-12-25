import { describe, expect, it } from "bun:test";
import { withEnv } from "../core/test-env.testing";
import {
	AGENTS_BLOCK,
	AGENTS_GUIDE_TOPICS,
	agentsGuide,
	upsertAgentsBlock,
} from "./agents-guide";
import type { RestartStepJson } from "./json-documents";

describe("upsertAgentsBlock", () => {
	it("appends to an AGENTS.md without one, and replaces it in place after", () => {
		const first = upsertAgentsBlock("# Project\n\nRules.\n");
		expect(first).toBe(`# Project\n\nRules.\n\n${AGENTS_BLOCK}\n`);

		const edited = first.replace("## Dev environment", "## Old heading");
		const again = upsertAgentsBlock(`${edited}\nAfter.\n`);
		expect(again).toBe(`# Project\n\nRules.\n\n${AGENTS_BLOCK}\n\nAfter.\n`);
		expect(upsertAgentsBlock(again)).toBe(again);
	});

	it("creates the file's content from nothing", () => {
		expect(upsertAgentsBlock("")).toBe(`${AGENTS_BLOCK}\n`);
	});
});

describe("agentsGuide", () => {
	it("keeps the core short enough to survive `| head -40`, rules and failure recipes first", () => {
		const core = agentsGuide();
		expect(core.split("\n").length).toBeLessThanOrEqual(40);
		expect(core.indexOf("docker run")).toBeLessThan(core.indexOf("Use:"));
		expect(core.indexOf("Could not allocate")).toBeLessThan(
			core.indexOf("help agents <topic>"),
		);
		for (const topic of AGENTS_GUIDE_TOPICS) expect(core).toContain(topic);
	});

	it("prints one topic by its name or an alias, or all of them, and names the topics for an unknown one", () => {
		expect(agentsGuide("runs")).toContain("watchdog");
		const all = agentsGuide("all");
		for (const topic of AGENTS_GUIDE_TOPICS)
			expect(all).toContain(agentsGuide(topic));
		expect(agentsGuide("sql")).toBe(agentsGuide("db"));
		expect(agentsGuide("prisma")).toBe(agentsGuide("db"));
		expect(() => agentsGuide("nope")).toThrow(
			'No agents guide topic named "nope"',
		);
	});

	it("names a wrapper CLI in its commands", () => {
		const guide = withEnv({ BUNCARGO_CLI_NAME: "acme-dev" }, () =>
			agentsGuide(),
		);
		expect(guide).toContain("acme-dev dev --detach");
		expect(guide).not.toContain("bunx buncargo");
	});
});

// An agent waiting on `restart --wait --json` reads the steps from the
// document, and must know stdout stays one document while they print.
it("names what `restart --wait` reports on the way and where it goes with --json", () => {
	const start = agentsGuide("start").replace(/\s+/g, " ");
	expect(start).toContain("prints each step as it sees it");
	// Every step the document can carry, and no other: a new one fails to
	// compile here until the guide names it.
	const steps: Record<RestartStepJson["step"], true> = {
		spawned: true,
		milestone: true,
		ready: true,
		"seed-started": true,
		"seed-ended": true,
		warmed: true,
	};
	for (const step of Object.keys(steps)) expect(start).toContain(`\`${step}\``);
	expect(start).toContain("the steps print to stderr as they happen");
	expect(start).toContain("does not rerun Firebase's `functionsBuild`");
});
