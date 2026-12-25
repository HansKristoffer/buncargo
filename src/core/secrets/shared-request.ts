import { timeoutSignal } from "hanzio";
import { abortError } from "../deadline";
import { LOAD_TIMEOUT_MS } from "./http";

interface SharedRequest<T> {
	controller: AbortController;
	pending: Promise<T>;
	waiters: number;
	settled: boolean;
	/** Set only once it succeeded. */
	value?: T;
}

/**
 * Successful requests are cached; each caller owns only its wait. A load has a
 * ceiling of its own, so a caller that stops waiting never ends it for another.
 */
export class SharedRequestCache<T> {
	private entries = new Map<string, SharedRequest<T>>();

	get(
		key: string,
		load: (signal: AbortSignal) => Promise<T>,
		signal: AbortSignal,
	): Promise<T> {
		signal.throwIfAborted();
		let entry = this.entries.get(key);
		if (!entry) {
			const controller = new AbortController();
			const pending = Promise.resolve().then(() =>
				load(timeoutSignal(LOAD_TIMEOUT_MS, controller.signal)),
			);
			entry = { controller, pending, waiters: 0, settled: false };
			this.entries.set(key, entry);
			const created = entry;
			void pending.then(
				(value) => {
					created.settled = true;
					created.value = value;
				},
				() => {
					created.settled = true;
					if (this.entries.get(key) === created) this.entries.delete(key);
				},
			);
		}

		const request = entry;
		request.waiters++;
		return new Promise<T>((resolve, reject) => {
			let finished = false;
			const leave = () => {
				finished = true;
				request.waiters--;
				signal.removeEventListener("abort", onAbort);
			};
			const onAbort = () => {
				leave();
				if (!request.settled && request.waiters === 0) {
					// Evict before aborting so a new caller can retry immediately.
					if (this.entries.get(key) === request) this.entries.delete(key);
					request.controller.abort(abortError(signal));
					// The last caller acknowledges cancellation after owned work
					// has drained, including the authentication CLI's file lock.
					const drained = () => reject(abortError(signal));
					void request.pending.then(drained, drained);
				} else {
					reject(abortError(signal));
				}
			};
			signal.addEventListener("abort", onAbort, { once: true });
			void request.pending.then(
				(value) => {
					if (finished) return;
					leave();
					resolve(value);
				},
				(error) => {
					if (finished) return;
					leave();
					reject(error);
				},
			);
		});
	}

	/**
	 * Drop `key`'s cached `value`, which turned out to be no good, so the next
	 * `get` loads again. A newer load another caller already started is kept.
	 */
	forget(key: string, value: T): void {
		if (this.entries.get(key)?.value === value) this.entries.delete(key);
	}

	/** {@link forget} `value` under whichever key it is cached. */
	forgetValue(value: T): void {
		for (const key of this.entries.keys()) this.forget(key, value);
	}

	clear(): void {
		for (const request of this.entries.values()) {
			if (!request.settled)
				request.controller.abort(new Error("Secret request cache cleared"));
		}
		this.entries.clear();
	}
}
