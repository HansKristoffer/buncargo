import type { PortAllocationMode, SecretsScopeInput } from "../types";
import type { FirebaseEmulator } from "./emulators";
import type { FunctionsBuildPlan } from "./functions-build";
import type { RunFunctionsEnv } from "./functions-env";
import type { FirebaseProject } from "./project";
import { FunctionsReloadTracker } from "./reload-tracker";
import type { FunctionsWatchPlan } from "./watch-path";

/** What `config()` settled for a checkout. */
export interface FirebaseCheckoutConfig {
	readonly project: FirebaseProject;
	readonly selected: readonly FirebaseEmulator[];
	readonly resolvedProjectId: string;
	readonly configSecrets: SecretsScopeInput | false | undefined;
	readonly portMode: PortAllocationMode | undefined;
	/** True when running from an external config (artifacts stay out of the checkout). */
	readonly external: boolean;
	/** Symlink beside the external `firebase.buncargo.json` pointing at the repo's `firebase.json` dir. */
	readonly externalProjectLink:
		{ readonly link: string; readonly target: string } | undefined;
	/**
	 * `inspectFunctions`' base port, set when the integration's own
	 * `firebase` app was started with the flag and claims the port.
	 */
	readonly inspectorBase: number | undefined;
	/** How the Functions emulator's watcher sees the source; with `functions` only. */
	readonly watchPlan: FunctionsWatchPlan | undefined;
}

/** What a checkout's current run holds; {@link FirebaseCheckouts.endRun} clears it. */
interface FirebaseRun {
	/** `functionsBuild` with the run's `exec`, for `functionsBuild.watch`. */
	functionsBuild: FunctionsBuildPlan | undefined;
	/**
	 * A rebuild that restarted the suite (`reloadProblem`): its new process
	 * reports the reload, from its first load.
	 */
	restartedAfterRebuild: string | undefined;
	/** Why the link to the project could not be made, once it could not. */
	linkProblem: string | undefined;
	/** Warned that no link helps; once per run, not per restart. */
	warnedUnfixable: boolean;
	/** The Functions `.env` the run wrote. */
	functionsEnv: RunFunctionsEnv | undefined;
	/** Failure line captured if initial Functions discovery failed before `All emulators ready`. */
	functionsLoadFailure: string | undefined;
	/** In-flight early Pub/Sub topic provisioning triggered as soon as Pub/Sub reports ready. */
	earlyPubsub: { abort(): void; promise: Promise<void> } | undefined;
}

const newRun = (): FirebaseRun => ({
	functionsBuild: undefined,
	restartedAfterRebuild: undefined,
	linkProblem: undefined,
	warnedUnfixable: false,
	functionsEnv: undefined,
	functionsLoadFailure: undefined,
	earlyPubsub: undefined,
});

/** One checkout's state in a `firebase()` instance: what `config()` settled, and its run. */
interface FirebaseCheckout extends FirebaseRun {
	config: FirebaseCheckoutConfig | undefined;
	/**
	 * The reload after a watch rebuild, told apart from those of the bundle
	 * the build was still writing (see `reload-tracker.ts`). Kept across
	 * runs: the `firebase` app's milestones feed it.
	 */
	readonly reloadTracker: FunctionsReloadTracker;
}

/**
 * Every checkout's state, keyed by checkout root, so one `firebase()`
 * instance shared across `withProfile()`, `withSuffix()` or several
 * checkouts never clobbers another's.
 */
export class FirebaseCheckouts {
	readonly #byRoot = new Map<string, FirebaseCheckout>();
	/**
	 * The root `config()` last ran for: what a caller handed no root means
	 * (`secretScopes`, a setup check). Never a fallback for a given root.
	 */
	lastRoot: string | undefined;

	/** The checkout's state, made on first use. */
	of(root: string): FirebaseCheckout {
		let checkout = this.#byRoot.get(root);
		if (!checkout) {
			checkout = {
				config: undefined,
				reloadTracker: new FunctionsReloadTracker(),
				...newRun(),
			};
			this.#byRoot.set(root, checkout);
		}
		return checkout;
	}

	/**
	 * What `config()` settled for this checkout; never another's, whose
	 * temp dir or project would be the wrong one.
	 */
	configOf(root: string): FirebaseCheckoutConfig | undefined {
		return this.#byRoot.get(root)?.config;
	}

	all(): IterableIterator<FirebaseCheckout> {
		return this.#byRoot.values();
	}

	/**
	 * End the run of the checkout at `root`, its Functions `.env` restored (or
	 * kept, with `keepFunctionsEnv`). What `config()` settled stays.
	 */
	endRun(root: string, keepFunctionsEnv: boolean): void {
		const checkout = this.of(root);
		checkout.functionsEnv?.end(keepFunctionsEnv);
		checkout.reloadTracker.cancel();
		checkout.earlyPubsub?.abort();
		Object.assign(checkout, newRun());
	}
}
