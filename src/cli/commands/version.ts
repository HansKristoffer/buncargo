import { buncargoVersion } from "../../core/version";
import { BASE_EXITS, defineCommand } from "../command-spec";

export const versionCommand = defineCommand({
	spec: { name: "version", summary: "Show version", flags: {} },
	exits: BASE_EXITS,
	run: () => {
		console.log(`buncargo v${buncargoVersion() ?? "of unknown version"}`);
		return 0;
	},
});
