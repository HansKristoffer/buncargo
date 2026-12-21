import { expect, it } from "bun:test";
import { nssTrust } from "./browser-trust";

it("checks both TLS server trust and the matching mkcert root in NSS", () => {
	const list =
		"mkcert development CA 123        C,,\nmkcert obsolete         ,,C";
	expect(nssTrust("root", (name) => (name === undefined ? list : "old"))).toBe(
		"untrusted",
	);
	expect(
		nssTrust("root", (name) => (name === undefined ? list : "root\n")),
	).toBe("trusted");
	expect(
		nssTrust("root", (name) => (name === undefined ? list : undefined)),
	).toBe("unknown");
	expect(nssTrust("root", () => undefined)).toBe("unknown");
	expect(
		nssTrust("root", (name) =>
			name === undefined ? "mkcert CA     ,,C" : "root",
		),
	).toBe("untrusted");
});
