import { urlHostOverride } from "./runtime-flags";

/**
 * The one URL "open" means for an app (`openUrl` in the run registry): its
 * public tunnel, else its named host once that is served (opened earlier, it is
 * our own proxy's 404), else loopback, unless `BUNCARGO_URL_HOST` is set.
 */
export function preferredAppUrl(
	app: {
		url?: string;
		loopbackUrl?: string;
		publicUrl?: string;
		/** The app's `entryPath`: where people actually start, e.g. `/app/`. */
		entryPath?: string;
	},
	hostsActive: boolean,
	urlHostSet: boolean = urlHostOverride() !== undefined,
): string | undefined {
	const url =
		app.publicUrl ??
		(hostsActive || urlHostSet ? app.url : app.loopbackUrl) ??
		app.url;
	return withEntryPath(url, app.entryPath);
}

/** The parts of a live environment {@link environmentOpenUrl} reads. */
export interface OpenUrlSource {
	readonly urls: object;
	readonly loopbackUrls?: object;
	readonly publicUrls: object;
	readonly apps?: object;
	readonly hosts?: { readonly active: boolean } | null;
}

export interface OpenUrlOptions {
	urlHostSet: boolean;
	/** An explicit `url --local` also overrides active named hosts and tunnels. */
	local?: boolean;
}

/** {@link preferredAppUrl} for one app of an environment. */
export function environmentOpenUrl(
	env: OpenUrlSource,
	app: string,
	options?: OpenUrlOptions,
): string | undefined {
	const read = (urls: object | undefined) =>
		(urls as Record<string, string | undefined> | undefined)?.[app];
	const loopbackUrl = read(env.loopbackUrls);
	const entryPath = appEntryPath(
		(env.apps as Record<string, unknown> | undefined)?.[app],
	);
	if (options?.local && loopbackUrl)
		return withEntryPath(loopbackUrl, entryPath);

	return preferredAppUrl(
		{
			url: read(env.urls),
			loopbackUrl,
			publicUrl: read(env.publicUrls),
			entryPath,
		},
		env.hosts?.active === true,
		options?.urlHostSet,
	);
}

/** `url` with `entryPath` as its path. Only "open" URLs get it: env vars stay origins. */
export function withEntryPath(
	url: string | undefined,
	entryPath: string | undefined,
): string | undefined {
	if (!url || !entryPath) return url;
	try {
		return new URL(entryPath, url).toString();
	} catch {
		return url;
	}
}

/** An app config's `entryPath`, read from wherever an untyped config sits. */
export function appEntryPath(app: unknown): string | undefined {
	const entryPath = (app as { entryPath?: unknown } | undefined)?.entryPath;
	return typeof entryPath === "string" ? entryPath : undefined;
}

const LOOPBACK_HOST = /^(localhost|.+\.localhost|127(\.\d+){3}|\[::1\])$/;

/**
 * A plain `http://` URL on a host other than this machine. A browser gives a
 * page there no secure context: no `crypto.randomUUID`, clipboard or service
 * workers. `BUNCARGO_URL_HOST` makes every app URL one of these.
 */
export function isInsecureRemoteUrl(url: string): boolean {
	const parsed = URL.parse(url);
	if (!parsed) return false;
	const { protocol, hostname } = parsed;
	return protocol === "http:" && !LOOPBACK_HOST.test(hostname);
}
