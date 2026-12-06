import type { ServiceConfig } from "../../types";
import {
	defineDockerService,
	type PresetServiceSecondaryPortOptions,
} from "./define-docker-service";

export type MailpitServiceOptions = PresetServiceSecondaryPortOptions;

export type MailpitServiceConfig = ServiceConfig<
	{
		MAILPIT_URL: "url";
		SMTP_PORT: "secondaryPort";
	},
	{ SMTP_HOST: string }
> & {
	secondaryPort: number;
} & { port: number };

const SMTP_PORT = 1025;

export const mailpitDockerService = defineDockerService<
	MailpitServiceOptions,
	MailpitServiceConfig
>({
	preset: "mailpit",
	defaults: {
		port: 8025,
		secondaryPort: SMTP_PORT,
		healthCheck: false,
	},
	env: {
		MAILPIT_URL: "url",
		SMTP_PORT: "secondaryPort",
	},
	url: ({ host, port }) => `http://${host}:${port}`,
	enhanceServiceConfig: (base, options): MailpitServiceConfig => ({
		...base,
		secondaryPort: options?.secondaryPort ?? SMTP_PORT,
		staticEnv: {
			SMTP_HOST: "localhost",
		},
	}),
	build: ({ serviceKey, ports, healthcheck }) => ({
		service: {
			image: "axllent/mailpit:v1.33.1",
			restart: "unless-stopped",
			ports,
			volumes: [`${serviceKey}_data:/data`],
			environment: {
				MP_MAX_MESSAGES: 5000,
				MP_DATABASE: "/data/mailpit.db",
				MP_SMTP_AUTH_ACCEPT_ANY: "1",
				MP_SMTP_AUTH_ALLOW_INSECURE: "1",
			},
			healthcheck: healthcheck(),
		},
		volume: `${serviceKey}_data`,
	}),
});
