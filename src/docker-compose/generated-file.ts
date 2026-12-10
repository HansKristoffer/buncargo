import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { markCheckoutTempDir } from "../core/checkout-temp-dirs";
import { writeFileAtomicSync } from "../core/registry-file";
import {
	getProjectStateDir,
	isUnderExternalStateDir,
	projectStateFilePath,
} from "../core/state-paths";
import type {
	ComposeDocument,
	ContainerRuntimeName,
	DockerComposeGenerationOptions,
	ResolvedService,
} from "../types";
import { buildComposeModel, type ComposeIdentity } from "./model";
import { composeToYaml } from "./yaml";

const GENERATED_COMPOSE_FILENAME = "docker-compose.generated.yml";
export const DEFAULT_GENERATED_COMPOSE_FILE = `.buncargo/${GENERATED_COMPOSE_FILENAME}`;

export function getGeneratedComposePath(
	root: string,
	docker?: DockerComposeGenerationOptions,
): { absolutePath: string; composeFileArg: string } {
	const generatedFile = docker?.generatedFile;
	const absolutePath =
		generatedFile !== undefined
			? isAbsolute(generatedFile)
				? generatedFile
				: resolve(root, generatedFile)
			: projectStateFilePath(root, GENERATED_COMPOSE_FILENAME);

	const relativePath = relative(root, absolutePath);
	const composeFileArg =
		relativePath && !relativePath.startsWith("..") && !isAbsolute(relativePath)
			? relativePath
			: absolutePath;

	return { absolutePath, composeFileArg };
}

export function writeGeneratedComposeFile(
	root: string,
	services: Readonly<Record<string, ResolvedService>>,
	docker?: DockerComposeGenerationOptions,
	identity?: ComposeIdentity,
	runtime?: ContainerRuntimeName,
	model?: ComposeDocument,
): string {
	const { absolutePath, composeFileArg } = getGeneratedComposePath(
		root,
		docker,
	);
	const yaml = composeToYaml(
		model ?? buildComposeModel(services, docker, identity, runtime),
	);

	const existing = existsSync(absolutePath)
		? readFileSync(absolutePath, "utf-8")
		: undefined;
	if (existing === yaml) return composeFileArg;

	if (existing !== undefined && docker?.writeStrategy === "if-missing") {
		const message = `Generated Compose file ${absolutePath} differs from the current config. Set docker.writeStrategy to "always" to regenerate it; move customizations into service.docker. An existing file cannot be reconciled against a different model.`;
		throw new Error(message);
	}

	// A temporary file renamed into place: a concurrent run never reads a
	// half-written file.
	writeFileAtomicSync(absolutePath, yaml, { mode: 0o600 });
	if (isUnderExternalStateDir(absolutePath)) {
		markCheckoutTempDir({
			path: getProjectStateDir(root),
			root,
			owner: "external",
			pidFiles: [],
		});
	}

	return composeFileArg;
}
