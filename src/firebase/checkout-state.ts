import type { PortAllocationMode, SecretsScopeInput } from "../types";
import type { FirebaseEmulator } from "./emulators";
import type { FunctionsBuildExec } from "./functions-build";
import type { WrittenFunctionsEnv } from "./functions-env";
import type { FirebaseProject } from "./project";
import { FunctionsReloadTracker } from "./reload-tracker";
import type { FunctionsWatchPlan } from "./watch-path";

/** What `config()` settled for a checkout. */
interface FirebaseCheckoutConfig {
	readonly project: FirebaseProject;
	readonly selected: FirebaseEmulator[];
	readonly resolvedProjectId: string;
	readonly configSecrets: SecretsScopeInput | false | undefined;
	readonly portMode?: PortAllocationMode;
	readonly tmpDir: string;
	/** True when running from an external config (artifacts stay out of the checkout). */
	readonly external: boolean;
	/** Symlink beside the external `firebase.buncargo.json` pointing at the repo's `firebase.json` dir. */
	readonly externalProjectLink?: {
		readonly link: string;
		readonly target: string;
	};
	/**
	 * `inspectFunctions`' base port, set when the integration's own
	 * `firebase` app was started with the flag and claims the port.
	 */
	readonly inspectorBase?: number;
	/** How the Functions emulator's watcher sees the source; with `functions` only. */
	readonly watchPlan: FunctionsWatchPlan | undefined;
}

/**
 * One checkout's state in a `firebase()` instance: what `config()` settled,
 * and what its current run holds, which {@link FirebaseCheckouts.endRun}
 * clears.
 */
interface FirebaseCheckout {
	config: FirebaseCheckoutConfig | undefined;
	/**
	 * What runs a functions build after startup (`functionsBuild.watch`):
	 * the `exec` of the run's `beforeServers` context.
	 */
	buildExec: FunctionsBuildExec | undefined;
	/**
	 * The reload after a watch rebuild, told apart from those of the bundle
	 * the build was still writing (see `reload-tracker.ts`). Kept across
	 * runs: the `firebase` app's milestones feed it.
	 */
	readonly reloadTracker: FunctionsReloadTracker;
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
	functionsEnv: WrittenFunctionsEnv | undefined;
	/** Failure line captured if initial Functions discovery failed before `All emulators ready`. */
	functionsLoadFailure: string | undefined;
	/** In-flight early Pub/Sub topic provisioning triggered as soon as Pub/Sub reports ready. */
	earlyPubsub: { abort(): void; promise: Promise<void> } | undefined;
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
				buildExec: undefined,
				reloadTracker: new FunctionsReloadTracker(),
				restartedAfterRebuild: undefined,
				linkProblem: undefined,
				warnedUnfixable: false,
				functionsEnv: undefined,
				functionsLoadFailure: undefined,
				earlyPubsub: undefined,
			};
			this.#byRoot.set(root, checkout);
		}
		return checkout;
	}

	/** The checkout's state, when it has any. */
	get(root: string): FirebaseCheckout | undefined {
		return this.#byRoot.get(root);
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
	 * End the run of the checkout at `root`: `endFunctionsEnv` gets the
	 * `.env` it wrote, its reload tracker is cancelled, and its next run
	 * warns again and reports none of this run's reloads. What `config()`
	 * settled stays.
	 */
	endRun(
		root: string,
		endFunctionsEnv: (written: WrittenFunctionsEnv) => void,
	): void {
		const checkout = this.#byRoot.get(root);
		if (!checkout) return;
		checkout.buildExec = undefined;
		if (checkout.functionsEnv) endFunctionsEnv(checkout.functionsEnv);
		checkout.functionsEnv = undefined;
		checkout.reloadTracker.cancel();
		checkout.restartedAfterRebuild = undefined;
		checkout.linkProblem = undefined;
		checkout.warnedUnfixable = false;
		checkout.functionsLoadFailure = undefined;
		checkout.earlyPubsub?.abort();
		checkout.earlyPubsub = undefined;
	}
}
