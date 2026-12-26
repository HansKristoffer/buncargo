import { afterEach, expect, it } from "bun:test";
import { warmUp } from "./warm-up";

let server: ReturnType<typeof Bun.serve> | undefined;
afterEach(() => server?.stop(true));

/** A dev server whose pages answer as `pages` says, recording what was asked. */
function serve(pages: Record<string, () => Response | Promise<Response>>) {
	const asked: string[] = [];
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request) => {
			const path = new URL(request.url).pathname;
			asked.push(path);
			return pages[path]?.() ?? new Response("missing", { status: 404 });
		},
	});
	return { origin: `http://127.0.0.1:${server.port}`, asked };
}

function collect() {
	const steps: { text: string; failed: boolean }[] = [];
	return {
		steps,
		report: (text: string, failed: boolean) => steps.push({ text, failed }),
	};
}

// Admin's first page compiled its shell for 18s inside an agent's first step.
it("requests each path in order and reports each as a step", async () => {
	const { origin, asked } = serve({
		"/login": () => new Response("ok"),
		"/": () => Response.redirect("/login", 307),
	});
	const { steps, report } = collect();
	await warmUp({
		origin,
		paths: ["/login", "/"],
		signal: new AbortController().signal,
		report,
	});
	expect(asked).toEqual(["/login", "/"]);
	expect(steps.map((step) => step.failed)).toEqual([false, false]);
	expect(steps[0]?.text).toMatch(/^warmed \/login in \d+\.\ds$/);
	expect(steps[1]?.text).toMatch(/^warmed \/ in/);
});

it("reports a page that errors or cannot be reached as a failed step, and goes on", async () => {
	const { origin } = serve({
		"/boom": () => new Response("x", { status: 500 }),
		"/ok": () => new Response("ok"),
	});
	const { steps, report } = collect();
	await warmUp({
		origin,
		paths: ["/boom", "/missing", "/ok"],
		signal: new AbortController().signal,
		report,
	});
	expect(steps[0]).toMatchObject({ failed: true });
	expect(steps[0]?.text).toContain("answered 500");
	// 404 is an answer: the route compiled.
	expect(steps[1]?.failed).toBe(false);
	expect(steps[2]).toEqual({
		text: expect.stringContaining("warmed /ok"),
		failed: false,
	});

	const closed = collect();
	server?.stop(true);
	await warmUp({
		origin,
		paths: ["/ok"],
		signal: new AbortController().signal,
		report: closed.report,
	});
	expect(closed.steps[0]?.failed).toBe(true);
	expect(closed.steps[0]?.text).toContain("warming /ok failed");
});

it("stops, reporting nothing more, once the process is replaced", async () => {
	const replaced = new AbortController();
	const { origin, asked } = serve({
		"/a": () => {
			replaced.abort();
			return new Response("ok");
		},
		"/b": () => new Response("ok"),
	});
	const { steps, report } = collect();
	await warmUp({
		origin,
		paths: ["/a", "/b"],
		signal: replaced.signal,
		report,
	});
	expect(asked).toEqual(["/a"]);
	expect(steps).toEqual([]);
});

it("defers requests until `after` resolves, and skips quietly when `after` rejects", async () => {
	const { origin, asked } = serve({
		"/login": () => new Response("ok"),
	});
	const gate = Promise.withResolvers<void>();
	const { steps, report } = collect();
	const warming = warmUp({
		origin,
		paths: ["/login"],
		signal: new AbortController().signal,
		report,
		after: gate.promise,
	});
	await Promise.resolve();
	expect(asked).toEqual([]);

	gate.resolve();
	await warming;
	expect(asked).toEqual(["/login"]);
	expect(steps).toHaveLength(1);

	const rejected = Promise.reject(new Error("seed failed"));
	void rejected.catch(() => {});
	const skipped = collect();
	await warmUp({
		origin,
		paths: ["/login"],
		signal: new AbortController().signal,
		report: skipped.report,
		after: rejected,
	});
	expect(asked).toEqual(["/login"]);
	expect(skipped.steps).toEqual([]);
});

it("runs warm requests inside an optional gate", async () => {
	const { origin } = serve({
		"/a": () => new Response("ok"),
		"/b": () => new Response("ok"),
		"/c": () => new Response("ok"),
	});
	const events: string[] = [];
	const { steps, report } = collect();
	await warmUp({
		origin,
		paths: ["/a", "/b", "/c"],
		signal: new AbortController().signal,
		report,
		gate: async (work) => {
			events.push("enter");
			try {
				return await work();
			} finally {
				events.push("leave");
			}
		},
	});
	expect(events).toEqual(["enter", "leave"]);
	expect(steps).toHaveLength(3);
});
