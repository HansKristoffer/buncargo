import { beforeEach, describe, expect, it } from "bun:test";
import { barDecline, isBarOfferDisabled } from "../core/menubar";
import {
	claimFirstRunPrompt,
	isInteractive,
	resetFirstRunPrompt,
} from "../core/prompt";
import { NOT_CI, useTempHome, withEnv } from "../core/test-env.testing";

useTempHome();

beforeEach(() => {
	resetFirstRunPrompt();
});

describe("the menu bar offer's gates", () => {
	it("is off in CI and behind BUNCARGO_BAR=0", () => {
		const disabledIn = (env: Record<string, string>) =>
			withEnv(
				{ ...NOT_CI, BUNCARGO_BAR: undefined, ...env },
				isBarOfferDisabled,
			);
		expect(disabledIn({ CI: "true" })).toBe(true);
		expect(disabledIn({ BUNCARGO_BAR: "0" })).toBe(true);
		expect(disabledIn({})).toBe(false);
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
