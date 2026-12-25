import { beforeEach, describe, expect, it } from "bun:test";
import {
	barDecline,
	isBarOfferDisabled,
	isBarSupported,
} from "../core/menubar";
import {
	claimFirstRunPrompt,
	isInteractive,
	resetFirstRunPrompt,
} from "../core/prompt";
import { useTempHome } from "../core/test-env.testing";

useTempHome();

beforeEach(() => {
	resetFirstRunPrompt();
});

describe("the menu bar offer's gates", () => {
	it("is macOS only", () => {
		expect(isBarSupported("darwin")).toBe(true);
		expect(isBarSupported("linux")).toBe(false);
		expect(isBarSupported("win32")).toBe(false);
	});

	it("is off in CI and behind BUNCARGO_BAR=0", () => {
		expect(isBarOfferDisabled({ CI: "true" })).toBe(true);
		expect(isBarOfferDisabled({ GITHUB_ACTIONS: "true" })).toBe(true);
		expect(isBarOfferDisabled({ BUNCARGO_BAR: "0" })).toBe(true);
		expect(isBarOfferDisabled({})).toBe(false);
	});

	it("remembers a decline until it is reset", () => {
		expect(barDecline.has()).toBe(false);
		barDecline.persist();
		expect(barDecline.has()).toBe(true);
		barDecline.clear();
		expect(barDecline.has()).toBe(false);
	});

	// A fresh machine can hit the named-hosts setup and this offer in one run.
	// Stacking two setup questions is the onboarding buncargo avoids elsewhere.
	it("lets only one first-run prompt fire per run", () => {
		expect(claimFirstRunPrompt()).toBe(true);
		expect(claimFirstRunPrompt()).toBe(false);
		resetFirstRunPrompt();
		expect(claimFirstRunPrompt()).toBe(true);
	});

	it("needs a terminal on stdin as well as stdout", () => {
		const { stdin, stdout } = process;
		const before = [stdin.isTTY, stdout.isTTY];
		try {
			[stdin.isTTY, stdout.isTTY] = [true, true];
			expect(isInteractive()).toBe(true);
			stdin.isTTY = false;
			expect(isInteractive()).toBe(false);
		} finally {
			[stdin.isTTY, stdout.isTTY] = before;
		}
	});
});
