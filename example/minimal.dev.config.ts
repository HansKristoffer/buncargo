// In a project: import { defineDevConfig, service } from "buncargo";
import { defineDevConfig, service } from "../src";

export default defineDevConfig({
	projectPrefix: "myapp",

	services: {
		postgres: service.postgres({ database: "myapp", expose: true }),
	},
});
