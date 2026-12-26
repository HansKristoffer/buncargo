import { stateFilePath } from "../state-paths";

export const ROUTES_FILENAME = "routes.json";
export const HOSTS_SERVICE_LOG = "/var/log/buncargo-hosts.log";

export function getRoutesPath(): string {
	return stateFilePath(ROUTES_FILENAME);
}

/** Every Tailscale Serve entry buncargo added (`BUNCARGO_HOSTS=tailscale`). */
export function getTailscaleServePath(): string {
	return stateFilePath("tailscale-serve.json");
}

export function getPidfilePath(): string {
	return stateFilePath("hosts.pid");
}

export function getServiceManifestPath(): string {
	return stateFilePath("hosts-service.json");
}

export function getCertPath(): string {
	return stateFilePath("certs/hosts.pem");
}

export function getKeyPath(): string {
	return stateFilePath("certs/hosts-key.pem");
}
