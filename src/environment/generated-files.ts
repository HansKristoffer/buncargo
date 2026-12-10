import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getErrorMessage } from "hanzio";
import { markCheckoutTempDir } from "../core/checkout-temp-dirs";
import { toPortMap, toUrlMap } from "../core/ports";
import { writeFileAtomicSync } from "../core/registry-file";
import {
	getProjectStateDir,
	isUnderExternalStateDir,
} from "../core/state-paths";
import type { GeneratedFileContext } from "../types";
import type { DevEnvContext } from "./context";
import type { DevEnvVarsApi } from "./env-vars";

/**
 * Write a file atomically, and only when its content changed.
 *
 * Unchanged content is not written at all, so a watcher on the file does not
 * rebuild on every render. The temp file sits beside the target so the rename
 * never crosses a filesystem.
 */
export function writeIfChanged(path: string, content: string): boolean {
	if (existsSync(path) && readFileSync(path, "utf8") === content) return false;

	writeFileAtomicSync(path, content);
	return true;
}

/** What rendering the generated files reads of its environment. */
export type GeneratedFilesContext = Pick<
	DevEnvContext,
	| "root"
	| "projectName"
	| "ports"
	| "urls"
	| "loopbackUrls"
	| "publicUrls"
	| "captured"
	| "links"
> & { readonly config: Pick<DevEnvContext["config"], "generatedFiles"> };

function generatedFileContext(
	ctx: GeneratedFilesContext,
	envVars: DevEnvVarsApi,
): GeneratedFileContext {
	const liveLinks = ctx.links;
	return {
		root: ctx.root,
		projectName: ctx.projectName,
		ports: toPortMap(ctx.ports),
		urls: toUrlMap(ctx.urls),
		loopbackUrls: toUrlMap(ctx.loopbackUrls),
		publicUrls: { ...ctx.publicUrls },
		captured: { ...ctx.captured },
		links: { ...liveLinks },
		// The process environment underneath, so CI can hand in a value that
		// no run captured: `BASE_URL=https://… bunx buncargo generate`.
		env: { ...process.env, ...envVars.buildEnvVars(false, liveLinks) },
	};
}

/** Render every configured file; returns the paths (relative) that changed. */
export function renderGeneratedFiles(
	ctx: GeneratedFilesContext,
	envVars: DevEnvVarsApi,
): string[] {
	const files = ctx.config.generatedFiles ?? [];
	if (files.length === 0) return [];

	const renderCtx = generatedFileContext(ctx, envVars);

	return files.flatMap((file) => {
		let content: string;
		try {
			content = file.render(renderCtx);
		} catch (error) {
			throw new Error(
				`Rendering ${file.path} failed: ${getErrorMessage(error)}`,
			);
		}

		const targetPath = resolve(ctx.root, file.path);
		const changed = writeIfChanged(targetPath, content);
		if (isUnderExternalStateDir(targetPath)) {
			markCheckoutTempDir({
				path: getProjectStateDir(ctx.root),
				root: ctx.root,
				owner: "external",
				pidFiles: [],
			});
		}
		return changed ? [file.path] : [];
	});
}
