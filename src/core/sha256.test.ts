import { expect, it } from "bun:test";
import { sha256Hex } from "./sha256";

it("is SHA-256 in lowercase hex, for text and bytes alike", () => {
	// FIPS 180-2's "abc" vector: ports, leases and state keys hash with this,
	// so a different digest would move every checkout's identity.
	const abc =
		"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
	expect(sha256Hex("abc")).toBe(abc);
	expect(sha256Hex(new TextEncoder().encode("abc"))).toBe(abc);
});
