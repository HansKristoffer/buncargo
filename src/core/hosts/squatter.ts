import { getPortOwner } from "../process";

export function describePortSquatter(
	port: number,
	options: { ignorePids?: number[] } = {},
): string | undefined {
	const owner = getPortOwner(port, options);
	if (!owner) return undefined;

	const command = owner.kind === "process" ? owner.command : undefined;
	const name = owner.kind === "container" ? owner.container.name : command;

	if (name?.toLowerCase().includes("portless")) {
		return `Portless is serving :${port}. Run \`portless proxy stop\`, or keep using Portless and set hosts: false.`;
	}
	if (owner.kind === "container") {
		return `Docker container ${name} is publishing :${port}. Stop it or set hosts: false.`;
	}
	if (name) {
		return `${name} is serving :${port}. Stop it or set hosts: false.`;
	}
	return `Port ${port} is already in use.`;
}
