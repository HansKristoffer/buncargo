import { isRecord } from "hanzio";
import type { ComposeDocument, DockerComposeNode } from "../types";

type Scalar = string | number | boolean | null;

function isScalar(node: DockerComposeNode): node is Scalar {
	return typeof node !== "object" || node === null;
}

function formatScalar(value: Scalar): string {
	return typeof value === "string" ? JSON.stringify(value) : String(value);
}

function formatKey(key: string): string {
	return /^[A-Za-z_][A-Za-z0-9_-]*$/.test(key) ? key : JSON.stringify(key);
}

function sortNode(node: DockerComposeNode): DockerComposeNode {
	if (Array.isArray(node)) {
		return node.map(sortNode);
	}
	if (isRecord(node)) {
		const sorted: Record<string, DockerComposeNode | undefined> = {};
		for (const key of Object.keys(node).sort()) {
			const value = node[key];
			if (value !== undefined) {
				sorted[key] = sortNode(value);
			}
		}
		return sorted;
	}
	return node;
}

function stringifyNode(node: DockerComposeNode, indent = 0): string {
	const prefix = " ".repeat(indent);

	if (isScalar(node)) return `${prefix}${formatScalar(node)}`;

	if (Array.isArray(node)) {
		if (node.length === 0) return `${prefix}[]`;
		return node
			.map((item) =>
				isScalar(item)
					? `${prefix}- ${formatScalar(item)}`
					: `${prefix}-\n${stringifyNode(item, indent + 2)}`,
			)
			.join("\n");
	}

	const lines = Object.entries(node).flatMap(([key, value]) => {
		if (value === undefined) return [];
		const label = `${prefix}${formatKey(key)}:`;
		return isScalar(value)
			? [`${label} ${formatScalar(value)}`]
			: [`${label}\n${stringifyNode(value, indent + 2)}`];
	});
	return lines.length === 0 ? `${prefix}{}` : lines.join("\n");
}

export function composeToYaml(document: ComposeDocument): string {
	return `${stringifyNode(sortNode(document))}\n`;
}
