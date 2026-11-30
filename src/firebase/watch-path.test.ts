import { afterEach, describe, expect, it } from "bun:test";
import {
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "../core/test-env.testing";
import {
	ensureProjectLink,
	isIgnoredByFirebaseWatch,
	planFunctionsWatch,
} from "./watch-path";

describe("planFunctionsWatch", () => {
	const plain = (path: string) => path;

	it("starts the CLI directly when no folder on the way starts with a dot", () => {
		expect(
			planFunctionsWatch({
				projectDir: "/work/shop",
				sources: ["dist/apps/functions"],
				linkDirs: ["/tmp/bcfb-1"],
				realpath: plain,
			}),
		).toEqual({ kind: "direct" });
	});

	it("links the project directory from the first place with no hidden folder", () => {
		expect(
			planFunctionsWatch({
				projectDir: "/home/me/.t3/worktrees/shop",
				sources: ["./dist/apps/functions"],
				linkDirs: ["/home/me/.cache/tmp/bcfb-1", "/tmp/bcfb-1"],
				realpath: plain,
			}),
		).toEqual({
			kind: "link",
			link: "/tmp/bcfb-1/project",
			projectDir: "/home/me/.t3/worktrees/shop",
		});
	});

	it("passes over a place whose real path has a hidden folder", () => {
		// macOS: `/var/folders/…` is `/private/var/folders/…`; a TMPDIR may
		// itself be a link into a hidden folder.
		const realpath = (path: string) =>
			path.startsWith("/var/") ? `/Users/me/.tmp${path}` : `/private${path}`;
		expect(
			planFunctionsWatch({
				projectDir: "/Users/me/.t3/worktrees/shop",
				sources: ["functions"],
				linkDirs: ["/var/folders/x/T/bcfb-1", "/tmp/bcfb-1"],
				realpath,
			}),
		).toMatchObject({ kind: "link", link: "/tmp/bcfb-1/project" });
	});

	it("says why when every place has a hidden folder", () => {
		const plan = planFunctionsWatch({
			projectDir: "/home/me/.t3/shop",
			sources: ["functions"],
			linkDirs: ["/home/me/.tmp/bcfb-1"],
			realpath: plain,
		});
		expect(plan.kind).toBe("unfixable");
	});

	it("cannot fix a hidden folder inside the project, under any codebase", () => {
		const plan = planFunctionsWatch({
			projectDir: "/work/shop",
			sources: ["functions", ".output/functions"],
			linkDirs: ["/tmp/bcfb-1"],
			realpath: plain,
		});
		expect(plan).toEqual({
			kind: "unfixable",
			reason:
				'functions.source ".output/functions" has a folder starting with a dot inside the project',
		});
	});

	it("leaves a source outside the project to firebase-tools, which refuses it", () => {
		expect(
			planFunctionsWatch({
				projectDir: "/work/shop/app",
				sources: ["../functions"],
				linkDirs: ["/tmp/bcfb-1"],
				realpath: plain,
			}),
		).toEqual({ kind: "direct" });
	});

	it("matches firebase-tools' rule, on either separator", () => {
		expect(isIgnoredByFirebaseWatch("/a/.t3/b")).toBe(true);
		expect(isIgnoredByFirebaseWatch("C:\\Users\\me\\.t3\\b")).toBe(true);
		expect(isIgnoredByFirebaseWatch("/a/b.c/d")).toBe(false);
	});
});

describe("ensureProjectLink", () => {
	let dir = "";
	afterEach(() => removeTempDir(dir));

	it("makes the link, keeps a right one, and replaces one that points elsewhere", () => {
		dir = mkdtempSync(join(tmpdir(), "buncargo-project-link-"));
		const project = join(dir, "project-real");
		const other = join(dir, "other");
		mkdirSync(project);
		mkdirSync(other);
		writeFileSync(join(project, "firebase.json"), "{}");
		const link = join(dir, "links", "project");

		ensureProjectLink(link, project);
		expect(readlinkSync(link)).toBe(project);
		const made = lstatSync(link).ino;
		ensureProjectLink(link, project);
		expect(lstatSync(link).ino).toBe(made);

		ensureProjectLink(link, other);
		expect(readlinkSync(link)).toBe(other);
		// The old target is left alone.
		expect(lstatSync(join(project, "firebase.json")).isFile()).toBe(true);
	});

	it("throws when the link cannot be made", () => {
		dir = mkdtempSync(join(tmpdir(), "buncargo-project-link-"));
		const file = join(dir, "a-file");
		writeFileSync(file, "");
		// Its parent is a file.
		expect(() =>
			ensureProjectLink(join(dir, "a-file", "project"), dir),
		).toThrow();
	});
});
