import type { SupervisedApp } from "./app-supervision";

/** An essential worker with nothing set: spread it to say what differs. */
export const workerApp: SupervisedApp = {
	optional: false,
	worker: true,
	checked: false,
	attached: false,
	port: undefined,
	extraPorts: [],
	graceMs: undefined,
	stopDescendants: false,
	startAfter: undefined,
};
