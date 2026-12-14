import { describe, expect, it } from "bun:test";
import {
	createOutputCaptureScanner,
	joinWrappedUrls,
	looksLikeCompleteUrl,
	normalizeOrigin,
	stripTerminalOutput,
} from "./output-capture";

// What Shopify CLI actually prints: colour codes and a box around the line.
const SHOPIFY_LINE =
	"\u001b[1m│\u001b[22m Using URL: \u001b[36mhttps://abc-def.trycloudflare.com\u001b[39m │\r\n";

describe("stripTerminalOutput", () => {
	it("removes colour codes and box drawing", () => {
		expect(stripTerminalOutput(SHOPIFY_LINE)).toBe(
			"  Using URL: https://abc-def.trycloudflare.com  \n",
		);
	});
});

describe("normalizeOrigin", () => {
	it("keeps only the origin of an http(s) URL", () => {
		expect(normalizeOrigin("https://abc.trycloudflare.com/api/rpc/")).toBe(
			"https://abc.trycloudflare.com",
		);
		expect(normalizeOrigin("ftp://nope")).toBeUndefined();
		expect(normalizeOrigin("not a url")).toBeUndefined();
	});
});

describe("createOutputCaptureScanner", () => {
	const captures = {
		appUrl: {
			pattern: /Using URL:\s*(https:\/\/[^\s|)]+)/,
			as: "publicUrl" as const,
		},
		ready: {
			pattern: /Ready, watching for changes in your app/,
			as: "event" as const,
		},
	};

	it("captures a URL printed inside a TUI frame", () => {
		const scanner = createOutputCaptureScanner(captures);
		expect(scanner.push(SHOPIFY_LINE)).toEqual([
			{
				name: "appUrl",
				value: "https://abc-def.trycloudflare.com",
				as: "publicUrl",
			},
		]);
	});

	it("finds readiness and a wrapped URL after a burst of long JSON lines", () => {
		const scanner = createOutputCaptureScanner(captures);
		const record = JSON.stringify({ manifest: "x".repeat(12_000) });
		const ready = "Ready, watching for changes in your app";
		const burst = `${record}\n`.repeat(8);
		expect(
			scanner.push(`${burst}${ready}\nUsing URL: https://demo.trycloudfl|\n`),
		).toEqual([{ name: "ready", value: ready, as: "event" }]);
		expect(scanner.push("   | are.com/path\n")).toEqual([
			{
				name: "appUrl",
				value: "https://demo.trycloudflare.com",
				as: "publicUrl",
			},
		]);
	});

	it("joins a value split across chunks", () => {
		const scanner = createOutputCaptureScanner(captures);
		// A prefix of the host is a valid URL too, so nothing is reported
		// until the line is complete.
		expect(scanner.push("Using URL: https://abc-de")).toEqual([]);
		expect(scanner.push("f.trycloudflare.com\n")).toEqual([
			{
				name: "appUrl",
				value: "https://abc-def.trycloudflare.com",
				as: "publicUrl",
			},
		]);
	});

	it("reports a value once, and again only when it changes", () => {
		const scanner = createOutputCaptureScanner(captures);
		scanner.push("Using URL: https://one.example\n");
		expect(scanner.push("Using URL: https://one.example/api/rpc\n")).toEqual(
			[],
		);
		expect(scanner.push("Using URL: https://two.example\n")).toEqual([
			{ name: "appUrl", value: "https://two.example", as: "publicUrl" },
		]);
	});

	it("keeps the newest complete URL when the last redraw cuts off its host", () => {
		const scanner = createOutputCaptureScanner(captures);
		const lines = [
			"Using URL: https://one.example",
			"Using URL: https://two.example/api",
			"Using URL: https://three.trycloudfl",
			"",
		];
		expect(scanner.push(lines.join("\n"))).toEqual([
			{ name: "appUrl", value: "https://two.example", as: "publicUrl" },
		]);
		expect(scanner.push("are.com/preview\n")).toEqual([
			{
				name: "appUrl",
				value: "https://three.trycloudflare.com",
				as: "publicUrl",
			},
		]);
	});

	it("advances past empty matches and preserves sticky and indexed captures", () => {
		const scanner = createOutputCaptureScanner({
			lookahead: { pattern: /(?=item (\S+))/gu, as: "value" },
			sticky: { pattern: /item (\S+)\n/y, as: "value" },
			link: { pattern: /link (https?:\/\/\S+) end/d, as: "value" },
		});
		const lines =
			"item 🍒\nitem two\nother\nitem three\nlink http://devbox end\n";
		expect(scanner.push(lines)).toEqual([
			{ name: "lookahead", value: "three", as: "value" },
			{ name: "sticky", value: "two", as: "value" },
			{ name: "link", value: "http://devbox", as: "value" },
		]);
	});

	it("fires an event on every occurrence, not on every chunk", () => {
		const scanner = createOutputCaptureScanner(captures);
		const line = "✅ Ready, watching for changes in your app\n";
		expect(scanner.push(line).map((entry) => entry.name)).toEqual(["ready"]);
		expect(scanner.push("unrelated\n")).toEqual([]);
		expect(scanner.push(line).map((entry) => entry.name)).toEqual(["ready"]);
	});

	it("uses the whole match when the pattern has no group", () => {
		const scanner = createOutputCaptureScanner({
			build: { pattern: /build [0-9]+/, as: "value" },
		});
		expect(scanner.push("started build 42\n")).toEqual([
			{ name: "build", value: "build 42", as: "value" },
		]);
	});
});

describe("hyperlinks split across chunks", () => {
	it("reads the target wherever a pty cuts the link, BEL or ST terminated", () => {
		for (const end of ["\u0007", "\u001b\\"]) {
			const line = `Preview URL: \u001b]8;;https://a.example/p${end}Open\u001b]8;;${end}\n`;
			for (let cut = 1; cut < line.length; cut++) {
				const scanner = createOutputCaptureScanner({
					preview: { pattern: /Preview URL:\s*(https?:\/\/\S+)/, as: "value" },
				});
				const found = [
					...scanner.push(line.slice(0, cut)),
					...scanner.push(line.slice(cut)),
				];
				expect({ cut, value: found[0]?.value }).toEqual({
					cut,
					value: "https://a.example/p",
				});
			}
		}
	});
});

describe("looksLikeCompleteUrl", () => {
	it("accepts whole hosts", () => {
		for (const url of [
			"https://manufacturing-analytical-specifications-hamburg.trycloudflare.com",
			"https://abc.trycloudflare.com/api/proxy",
			"http://localhost:3457/graphiql?key=k",
			"http://127.0.0.1:8080",
			"https://admin.shopify.com/store/s/apps/x",
			"https://my-tunnel.example.dev",
			"http://[::1]:3000",
		])
			expect({ url, complete: looksLikeCompleteUrl(url) }).toEqual({
				url,
				complete: true,
			});
	});

	it("rejects hosts a wrap cut off", () => {
		for (const url of [
			"https://foo-bar.trycloudflare",
			"https://foo-bar.trycloudflare.co",
			"https://foo-bar.trycloudfl",
			"https://manufacturing-analytical-spec",
			"https://foo-bar.",
			"https://foo-",
			"http://localhost:",
			"http://127.0.0",
			"https://abc.c",
			"https://",
		])
			expect({ url, complete: looksLikeCompleteUrl(url) }).toEqual({
				url,
				complete: false,
			});
	});
});

describe("joinWrappedUrls", () => {
	it("joins a URL's tail from the next row, through frames and log columns", () => {
		expect(
			joinWrappedUrls(
				[
					"12:34:56   app-home         Using URL: https://manufacturing-analytical-spec  ",
					"                             ifications-hamburg.trycloudflare.com",
					"12:34:57   app-home         Ready",
					"",
				].join("\n"),
			),
		).toBe(
			[
				"12:34:56   app-home         Using URL: https://manufacturing-analytical-specifications-hamburg.trycloudflare.com",
				"12:34:57   app-home         Ready",
				"",
			].join("\n"),
		);
	});

	it("joins across pipe-separated columns and more than one row", () => {
		expect(
			joinWrappedUrls(
				[
					"app | Using URL: https://manufacturing-",
					"    | analytical-specifications-",
					"    | hamburg.trycloudflare.com",
				].join("\n"),
			),
		).toBe(
			"app | Using URL: https://manufacturing-analytical-specifications-hamburg.trycloudflare.com",
		);
	});

	it("leaves a whole URL and the prose after it alone", () => {
		const text = [
			"  Using URL: https://a-b.trycloudflare.com  ",
			"  Preview URL: https://admin.shopify.com/store/s/apps/x",
			"  Ready",
			"  (p) Preview in your browser",
			"",
		].join("\n");
		expect(joinWrappedUrls(text)).toBe(text);
	});

	it("does not join two URLs", () => {
		const text = "https://a.example.com\nhttps://b.example.com\n";
		expect(joinWrappedUrls(text)).toBe(text);
	});

	it("distinguishes a long URL token from a word containing a capital", () => {
		const url = "https://example.com/data/";
		const token = `${"A".repeat(8192)}1`;
		expect(joinWrappedUrls(`${url}\n${token}\nreStarted`)).toBe(
			`${url}${token}\nreStarted`,
		);
	});

	it("leaves a partial scheme or a URL followed by another column alone", () => {
		const text = "htt|\nps://example.com\nhttps://example.com|status\nnext";
		expect(joinWrappedUrls(text)).toBe(text);
	});

	it("joins a URL wrapped inside its scheme", () => {
		for (const cut of ["h", "htt", "https", "https:", "https:/"])
			expect(
				joinWrappedUrls(
					[
						`app | Using URL: ${cut}`,
						`    | ${"https://manufacturing-analytical".slice(cut.length)}`,
						"    | -specifications-hamburg.trycloudflare.com",
					].join("\n"),
				),
			).toBe(
				"app | Using URL: https://manufacturing-analytical-specifications-hamburg.trycloudflare.com",
			);
	});

	it("leaves prose that ends in the start of a scheme alone", () => {
		const text = "Install with\nhttps://example.com\nor ht\ntp\n";
		expect(joinWrappedUrls(text)).toBe(text);
	});
});

describe("URLs a terminal wrapped", () => {
	const appUrl = {
		appUrl: {
			pattern: /Using URL:\s*(https?:\/\/[^\s│|)]+)/,
			as: "publicUrl" as const,
		},
	};

	it("waits for the row that completes a cut-off public URL", () => {
		const scanner = createOutputCaptureScanner(appUrl);
		// The chunk ends exactly where Ink wrapped the line.
		expect(
			scanner.push("│ Using URL: https://foo-bar.trycloudflare      │\r\n"),
		).toEqual([]);
		expect(
			scanner.push("│ .com                                     │\r\n"),
		).toEqual([
			{
				name: "appUrl",
				value: "https://foo-bar.trycloudflare.com",
				as: "publicUrl",
			},
		]);
	});

	it("never reports a public URL whose host was cut off", () => {
		const scanner = createOutputCaptureScanner(appUrl);
		expect(
			scanner.push(
				"Using URL: https://foo-bar.trycloudflare\n\nsomething else\n",
			),
		).toEqual([]);
	});

	it("keeps the next labelled link separate from a cut-off host", () => {
		const cut = "│ Using URL: https://foo-bar.trycloudfl │\r\n";
		const link = "http://localhost:3457/graphiql";
		for (const row of [
			`│ GraphiQL URL (Admin API): ${link} │\r\n`,
			`│ Preview URL: ${link} │\r\n`,
			`│ Preview URL: │\r\n│ ${link} │\r\n`,
			`│ Preview URL: htt │\r\n│ ${link.slice(3)} │\r\n`,
		]) {
			for (const chunks of [[cut + row], [cut, row]]) {
				const scanner = createOutputCaptureScanner({
					...appUrl,
					next: { pattern: /^\s*\w+ URL[^:]*:\s*(http:\/\/\S+)/m, as: "value" },
				});
				expect(chunks.flatMap((chunk) => scanner.push(chunk))).toEqual([
					{ name: "next", value: link, as: "value" },
				]);
			}
		}
	});

	it("still joins a host fragment followed by another column with a link", () => {
		for (const text of [
			"Using URL: https://demo.trycloudfl\n  are.com/path | Docs: https://example.com\n",
			"│ Using URL: https://demo.trycloudflare. │\n│ com │ URL: http://localhost:3457 │\n",
		]) {
			const scanner = createOutputCaptureScanner(appUrl);
			expect(scanner.push(text)).toEqual([
				{
					name: "appUrl",
					value: "https://demo.trycloudflare.com",
					as: "publicUrl",
				},
			]);
		}
	});

	it("replaces a URL that looked whole once its wrapped tail arrives", () => {
		const scanner = createOutputCaptureScanner({
			link: { pattern: /Link:\s*(https?:\/\/\S+)/, as: "value" },
		});
		expect(scanner.push("Link: https://example.co\n")).toEqual([
			{ name: "link", value: "https://example.co", as: "value" },
		]);
		expect(scanner.push("m/some/path?x=1\n")).toEqual([
			{ name: "link", value: "https://example.com/some/path?x=1", as: "value" },
		]);
	});

	it("reports a value URL that cannot be whole once the next line shows it ends there", () => {
		const scanner = createOutputCaptureScanner({
			link: { pattern: /Link:\s*(https?:\/\/\S+)/, as: "value" },
		});
		expect(scanner.push("Link: http://devbox:8080\n")).toEqual([]);
		expect(scanner.push("\n")).toEqual([
			{ name: "link", value: "http://devbox:8080", as: "value" },
		]);
	});

	it("keeps a URL row that follows an event for its tail", () => {
		const scanner = createOutputCaptureScanner({
			...appUrl,
			ready: { pattern: /Ready, watching/, as: "event" },
		});
		expect(
			scanner
				.push("Ready, watching\nUsing URL: https://a-b.trycloudfl\n")
				.map((entry) => entry.name),
		).toEqual(["ready"]);
		expect(scanner.push("are.com\n")).toEqual([
			{
				name: "appUrl",
				value: "https://a-b.trycloudflare.com",
				as: "publicUrl",
			},
		]);
	});

	it("keeps a preceding label line when a wrapped URL arrives across three chunks", () => {
		const scanner = createOutputCaptureScanner({
			preview: { pattern: /Preview URL:\s*(https?:\/\/\S+)/, as: "publicUrl" },
		});
		expect(scanner.push("│ Preview URL: │\r\n")).toEqual([]);
		expect(scanner.push("│ https://foo-bar.trycloudfl │\r\n")).toEqual([]);
		expect(scanner.push("│ are.com/path │\r\n")).toEqual([
			{
				name: "preview",
				value: "https://foo-bar.trycloudflare.com",
				as: "publicUrl",
			},
		]);
	});
});
