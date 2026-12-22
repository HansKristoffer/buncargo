import { describe, expect, it } from "bun:test";
import {
	highlightColumns,
	highlightMatches,
	joinRows,
	layoutOverview,
	layoutSidebar,
	renderHeaderRule,
	renderInfo,
	wrapJoint,
} from "./render";

describe("renderHeaderRule", () => {
	it("crosses the sidebar divider and spans the terminal", () => {
		const rule = Bun.stripANSI(renderHeaderRule(4, 10));
		expect(rule).toBe("────┼─────");
		expect(Bun.stringWidth(rule)).toBe(10);
	});

	it("is one plain rule without a sidebar", () => {
		expect(Bun.stripANSI(renderHeaderRule(0, 6))).toBe("──────");
	});
});

describe("highlightColumns", () => {
	// An app row as `renderScreenRow` draws it, with concealed text (SGR 8).
	const row = "visible \u001b[0;8mSECRET\u001b[0m suffix";
	// biome-ignore lint/suspicious/noControlCharactersInRegex: SGR sequences
	const concealed = /\u001b\[(?:[0-9;]*;)?8m[^\u001b]*SE/;

	it("keeps concealed text concealed outside the selection", () => {
		const out = highlightColumns(row, 0, 4, 30);
		expect(out).toStartWith("\u001b[7mvisi");
		expect(out).toMatch(concealed);
	});

	it("keeps concealed text concealed inside the selection", () => {
		const out = highlightColumns(row, 6, 12, 30);
		// biome-ignore lint/suspicious/noControlCharactersInRegex: SGR sequences
		expect(out).toMatch(/\u001b\[(?:[0-9;]*;)?8m(\u001b\[7m)?SEC/);
		expect(Bun.stringWidth(out)).toBe(30);
	});
});

describe("wrapJoint", () => {
	// Rows of a 30-column pane, as an app that wraps itself draws them.
	const cols = 30;

	it("joins a row whose next word did not fit", () => {
		const row = " Shopify CLI could not reach";
		const next = " the dev store.";
		expect(wrapJoint(row, next, cols)).toBe(" ");
		expect(joinRows(row, " ", next)).toBe(
			" Shopify CLI could not reach the dev store.",
		);
	});

	it("joins a cut word without a space", () => {
		const row = " URL: https://example.com/abc";
		const next = " def?x=1";
		expect(wrapJoint(row, next, cols)).toBe("");
		expect(joinRows(row, "", next)).toBe(
			" URL: https://example.com/abcdef?x=1",
		);
	});

	it("joins through a box's border and padding", () => {
		const row = "│ Shopify CLI could not    │";
		const next = "│ reach the dev store.     │";
		expect(wrapJoint(row, next, cols)).toBe(" ");
		expect(joinRows(row, " ", next)).toBe(
			"│ Shopify CLI could not reach the dev store.     │",
		);
	});

	it("keeps a line break the next word would have fit before", () => {
		expect(
			wrapJoint(" Preview ready", " GraphiQL ready", cols),
		).toBeUndefined();
		expect(wrapJoint(" Shopify CLI could not reach", "", cols)).toBeUndefined();
	});

	it("keeps a line break before a long word when the line ends short", () => {
		// A wrapper would have moved a 24-column timestamp down, but a line
		// ending 19 columns from the edge is more likely just a line.
		expect(
			wrapJoint("GET /health", "2026-10-05T12:00:00.000Z up", cols),
		).toBeUndefined();
	});
});

describe("layoutSidebar", () => {
	it("groups reactive tasks under a non-clickable Tasks divider and maps hit testing", () => {
		const layout = layoutSidebar(
			[
				{ name: "api", state: "ready", unread: false, kind: "app" },
				{ name: "web", state: "ready", unread: false, kind: "app" },
				{
					name: "gen:client",
					state: "stopped",
					detail: "idle",
					unread: false,
					kind: "task",
				},
			],
			3,
			22,
			10,
			0,
		);
		const plain = layout.rows.map((r) => Bun.stripANSI(r));
		expect(plain[0]).toContain("Overview");
		expect(plain[2]).toContain("api");
		expect(plain[3]).toContain("web");
		expect(plain[4]).toContain("Tasks");
		expect(plain[5]).toContain("gen:client");
		expect(layout.hitAt(0)).toBe(0);
		expect(layout.hitAt(1)).toBeUndefined();
		expect(layout.hitAt(2)).toBe(1);
		expect(layout.hitAt(3)).toBe(2);
		expect(layout.hitAt(4)).toBeUndefined(); // Tasks divider
		expect(layout.hitAt(5)).toBe(3);
	});

	it("scrolls to keep the selected app in view and preserves hit coordinates", () => {
		const entries = Array.from({ length: 10 }, (_, i) => ({
			name: `app-${i + 1}`,
			state: "ready" as const,
			unread: false,
			kind: "app" as const,
		}));
		// Height 6 => Overview + rule + 4 list rows (last row reserved for `▼` when more sit below).
		const middle = layoutSidebar(entries, 5, 20, 6, 0);
		expect(middle.nextOffset).toBeGreaterThan(0);
		const middlePlain = middle.rows.map((r) => Bun.stripANSI(r));
		expect(middlePlain[1]).toContain("▲");
		expect(middlePlain[5]).toContain("▼");
		expect(middle.hitAt(5)).toBeUndefined();
		const app5Row = middlePlain.findIndex((row) => row.includes("app-5"));
		expect(app5Row).toBeGreaterThanOrEqual(2);
		expect(middle.hitAt(app5Row)).toBe(5);

		// Reaching the last page hides `▼` so the final app uses the bottom row cleanly.
		const bottom = layoutSidebar(entries, 8, 20, 6, middle.nextOffset);
		const bottomPlain = bottom.rows.map((r) => Bun.stripANSI(r));
		expect(bottomPlain[1]).toContain("▲");
		expect(bottomPlain[5]).toContain("app-10");
		expect(bottom.hitAt(5)).toBe(10);
		const app8Row = bottomPlain.findIndex((row) => row.includes("app-8"));
		expect(bottom.hitAt(app8Row)).toBe(8);
	});

	it("truncates long app names and long failure details without clipping the unread badge", () => {
		const layout = layoutSidebar(
			[
				{
					name: "very-long-firebase-functions-app",
					state: "failed",
					detail: "exit 1",
					unread: true,
					kind: "app",
				},
				{
					name: "web",
					state: "failed",
					detail: "web did not respond within 120s",
					unread: true,
					kind: "app",
				},
			],
			0,
			20,
			6,
			0,
		);
		const row1 = Bun.stripANSI(layout.rows[2] ?? "");
		expect(Bun.stringWidth(row1)).toBe(20);
		expect(row1).toContain("exit 1!");
		expect(row1).toContain("…");

		const row2 = Bun.stripANSI(layout.rows[3] ?? "");
		expect(Bun.stringWidth(row2)).toBe(20);
		expect(row2).toContain("web");
		expect(row2.endsWith("!")).toBe(true);
	});

	it("pins a sidebar notice box at the bottom with exact width and action hit-testing", () => {
		const notice = {
			tone: "connected" as const,
			title: "Connected",
			lines: ["Already running", "other term · pid 42"],
			action: { key: "t", label: "Restart here" },
		};
		const entries = [
			{
				name: "api",
				state: "ready" as const,
				unread: false,
				kind: "app" as const,
			},
			{
				name: "web",
				state: "ready" as const,
				unread: false,
				kind: "app" as const,
			},
		];

		const layout = layoutSidebar(entries, 0, 24, 14, 0, notice);
		const plain = layout.rows.map((r) => Bun.stripANSI(r));
		expect(layout.rows).toHaveLength(14);
		for (const row of layout.rows) {
			expect(Bun.stringWidth(row)).toBe(24);
		}
		expect(plain[2]).toContain("api");
		expect(plain[3]).toContain("web");
		expect(layout.hitAt(2)).toBe(1);
		expect(layout.hitAt(3)).toBe(2);

		const actionRow = plain.findIndex((r) => r.includes("[t] Restart here"));
		expect(actionRow).toBeGreaterThan(3);
		expect(layout.hitAction(actionRow)).toBe(true);
		expect(layout.hitAt(actionRow)).toBeUndefined();
		expect(layout.hitAction(actionRow - 1)).toBe(false);
		expect(layout.hitAction(0)).toBe(false);
		expect(plain.some((r) => r.includes("Connected"))).toBe(true);
		expect(plain.some((r) => r.includes("Already running"))).toBe(true);

		// Compact box on a short terminal (height 8 => budget 5 => 4-row compact box).
		const compact = layoutSidebar(entries, 0, 24, 8, 0, notice);
		const compactPlain = compact.rows.map((r) => Bun.stripANSI(r));
		expect(compact.rows).toHaveLength(8);
		for (const row of compact.rows) expect(Bun.stringWidth(row)).toBe(24);
		expect(compactPlain.some((r) => r.includes("Connected"))).toBe(true);
		const compactAction = compactPlain.findIndex((r) =>
			r.includes("[t] Restart here"),
		);
		expect(compactAction).toBeGreaterThan(1);
		expect(compact.hitAction(compactAction)).toBe(true);

		// Tiny terminal omits the box rather than hiding the list completely.
		const tiny = layoutSidebar(entries, 0, 24, 5, 0, notice);
		expect(tiny.rows).toHaveLength(5);
		expect(tiny.rows.some((r) => Bun.stripANSI(r).includes("Connected"))).toBe(
			false,
		);
		expect(tiny.hitAt(2)).toBe(1);
	});
});

describe("highlightMatches, layoutOverview wrap & renderInfo", () => {
	it("highlights case-insensitive matches without changing row width and keeps concealed text hidden", () => {
		const row = "12:00:00 api       GET /Users/42 200    ";
		const out = highlightMatches(row, "users", 40);
		expect(out).toContain("\u001b[43;30mUsers\u001b[49;39m");
		expect(Bun.stringWidth(out)).toBe(40);

		const concealed = "\u001b[8msecret-token\u001b[28m       ";
		const highlightedConcealed = highlightMatches(concealed, "secret", 20);
		expect(highlightedConcealed).toContain("\u001b[8m");
		expect(Bun.stringWidth(highlightedConcealed)).toBe(20);
	});

	it("soft-wraps long Overview lines onto indented continuation rows", () => {
		const time = new Date("2026-11-27T10:00:00.000Z");
		const { rows } = layoutOverview(
			[
				{
					app: "api",
					raw: "",
					text: "alpha-0123456789 beta-0123456789 gamma-end",
					time,
					event: false,
				},
			],
			{
				width: 36,
				height: 6,
				scroll: 0,
				nameWidth: 8,
				wrap: true,
				query: "",
			},
		);
		const nonBlank = rows.map((r) => Bun.stripANSI(r).trim()).filter(Boolean);
		expect(nonBlank.length).toBeGreaterThan(1);
		expect(nonBlank.join("")).toContain("gamma-end");
	});

	it("keeps the original selection columns when only the last wraps fit", () => {
		const line = { app: "api", raw: "", time: new Date(), event: false };
		// 19 columns of prefix, 5 of body on row one, then 22 per wrap.
		const text = `first${"x".repeat(2200)}${"y".repeat(22)}END`;
		const { rows, rowMap } = layoutOverview(
			[
				{ ...line, text },
				{ ...line, text: "next" },
			],
			{
				width: 24,
				height: 3,
				scroll: 0,
				nameWidth: 8,
				wrap: true,
				query: "end",
			},
		);
		expect(rows.map((row) => Bun.stripANSI(row).trim()).slice(0, 2)).toEqual([
			"y".repeat(22),
			"END",
		]);
		expect(rows[1]).toContain("\u001b[43;30mEND");
		expect(rowMap).toEqual([
			{ lineIndex: 0, plainStart: 2224, plainEnd: 2246, visualIndent: 2 },
			{ lineIndex: 0, plainStart: 2246, plainEnd: 2249, visualIndent: 2 },
			{ lineIndex: 1, plainStart: 0, plainEnd: 23, visualIndent: 0 },
		]);
	});

	it("keeps the continuation indent when only the prefix is hidden", () => {
		const line = { app: "api", raw: "", time: new Date(), event: false };
		for (const text of ["abcdef", "表表e\u0301!"]) {
			const { rows, rowMap } = layoutOverview([{ ...line, text }], {
				width: 8,
				height: 1,
				scroll: 0,
				nameWidth: 8,
				wrap: true,
				query: "",
			});
			expect(Bun.stripANSI(rows[0])).toBe(`  ${text}`);
			expect(rowMap).toEqual([
				{ lineIndex: 0, plainStart: 19, plainEnd: 25, visualIndent: 2 },
			]);
		}
	});

	it("keeps Unicode wraps and selection spans when earlier rows are hidden", () => {
		const options = {
			width: 24,
			scroll: 0,
			nameWidth: 8,
			wrap: true,
			query: "表",
		};
		const line = { app: "api", raw: "", time: new Date(), event: false };
		for (const text of [
			"👩🏽‍💻 表 e\u0301cran 1234".repeat(40),
			"進捗表示".repeat(80),
			"👩🏽‍💻\u200b".repeat(40),
			"ab\t表\u0301".repeat(40),
		]) {
			const lines = [{ ...line, text }];
			const full = layoutOverview(lines, { ...options, height: 100 });
			const visible = layoutOverview(lines, { ...options, height: 2 });
			expect(visible.rows).toEqual(full.rows.slice(-2));
			expect(visible.rowMap).toEqual(full.rowMap.slice(-2));
		}
	});

	it("renders scrollable info rows at exact width", () => {
		const rows = renderInfo(["line 0", "line 1", "line 2"], 20, 2, 1);
		expect(rows.map((r) => Bun.stripANSI(r).trim())).toEqual([
			"line 1",
			"line 2",
		]);
		expect(Bun.stringWidth(rows[0] ?? "")).toBe(20);
	});
});
