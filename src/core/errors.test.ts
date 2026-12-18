import { describe, expect, it } from "bun:test";
import { CliError } from "../cli/errors";
import { ContainerRuntimeUnavailableError } from "../container-runtime/types";
import { abortError, DeadlineExceededError } from "./deadline";
import {
	CancelledError,
	classifyErrorOutcome,
	isCancellation,
	isTaggedError,
	isTimeoutError,
} from "./errors";
import { FileLockTimeoutError } from "./file-lock";
import { PortBlockExhaustedError } from "./port-exhaustion";
import {
	AppFailure,
	AppStopped,
	RunInterrupted,
} from "./process/app-lifecycle";
import { CommandSignalError } from "./process/exec";
import { PromptInterruptedError } from "./prompt";
import { InfisicalLoginError, SecretsError } from "./secrets/errors";

describe("error outcome taxonomy", () => {
	it("classifies deliberate cancellations as interrupted", () => {
		const cancellations = [
			new CancelledError("stopped"),
			new RunInterrupted("Run interrupted (SIGINT)"),
			new AppStopped("api"),
			new PromptInterruptedError(),
			new CommandSignalError("SIGTERM"),
			new DOMException("aborted", "AbortError"),
		];
		for (const error of cancellations) {
			expect(isCancellation(error)).toBe(true);
			expect(isTimeoutError(error)).toBe(false);
			expect(classifyErrorOutcome(error)).toBe("interrupted");
		}
	});

	it("keeps timeouts out of cancellation so they classify as expected failures", () => {
		const timeouts = [
			new DeadlineExceededError("Operation timed out after 100ms"),
			new FileLockTimeoutError("/tmp/state", 500),
			new DOMException("timed out", "TimeoutError"),
		];
		for (const error of timeouts) {
			expect(isTimeoutError(error)).toBe(true);
			expect(isCancellation(error)).toBe(false);
			expect(classifyErrorOutcome(error)).toBe("expected");

			const controller = new AbortController();
			controller.abort(error);
			expect(isCancellation(error, controller.signal)).toBe(false);
			expect(classifyErrorOutcome(error, controller.signal)).toBe("expected");
		}
	});

	it("keeps domain errors as expected even when carried on an aborted signal", () => {
		const domainErrors = [
			new CliError("bad config", ["fix it"]),
			new SecretsError("missing token", "infisical login"),
			new InfisicalLoginError("HTTP 401", "https://eu.infisical.com"),
			new AppFailure("api", "exited", 'App "api" exited with code 1'),
			new ContainerRuntimeUnavailableError("docker", "Docker", "Start Docker"),
			new PortBlockExhaustedError({
				root: "/repo",
				range: { min: 100, max: 200, hashed: 100 },
				blocked: [],
				claims: {},
				pinnable: undefined,
			}),
		];
		for (const error of domainErrors) {
			expect(isTaggedError(error)).toBe(true);
			expect(isCancellation(error)).toBe(false);
			expect(classifyErrorOutcome(error)).toBe("expected");

			const controller = new AbortController();
			controller.abort(error);
			expect(isCancellation(error, controller.signal)).toBe(false);
		}
	});

	it("classifies unexpected runtime errors as defects even when passed to abort", () => {
		const bug = new TypeError("cannot read property of undefined");
		const controller = new AbortController();
		controller.abort(bug);

		expect(isCancellation(bug)).toBe(false);
		expect(isCancellation(bug, controller.signal)).toBe(false);
		expect(classifyErrorOutcome(bug, controller.signal)).toBe("defect");
		expect(classifyErrorOutcome(new Error("boom"))).toBe("defect");
		expect(classifyErrorOutcome("raw string")).toBe("defect");
	});

	it("recognises custom plain-Error abort reasons when paired with their signal", () => {
		const reason = new Error("caller cancelled");
		const controller = new AbortController();
		controller.abort(reason);

		expect(isCancellation(reason)).toBe(false);
		expect(isCancellation(reason, controller.signal)).toBe(true);
		expect(classifyErrorOutcome(reason, controller.signal)).toBe("interrupted");
	});

	it("wraps non-Error abort reasons as CancelledError via abortError", () => {
		const controller = new AbortController();
		controller.abort("stop now");

		const err = abortError(controller.signal);
		expect(err).toBeInstanceOf(CancelledError);
		expect(err.cause).toBe("stop now");
		expect(isCancellation(err)).toBe(true);
	});
});
