import { relative } from "node:path";
import { childProcessEnv } from "../core/child-env";
import { sharedRead } from "../core/read-scope";
import type { SetupCheck } from "../types";
import { supabaseCli } from "./cli";
import type { SupabaseProject } from "./project";

export function supabaseChecks(state: {
	project: (root: string) => SupabaseProject;
	workdir: (root: string) => string;
}): SetupCheck[] {
	return [
		{
			name: "Supabase CLI is installed",
			check: ({ root }) => supabaseCli.installed([root]),
			fix: "bun add -d supabase",
		},
		{
			name: "supabase/config.toml exists",
			check: ({ root }) => {
				const project = state.project(root);
				if (project.error) {
					return {
						ok: false,
						detail: `${relative(root, project.path)}: ${project.error}`,
					};
				}

				return (
					project.exists || {
						ok: false,
						detail: `No ${relative(root, project.path)}`,
					}
				);
			},
			fix: ({ root }) => {
				const result = Bun.spawnSync(
					[supabaseCli.resolve([root]), "init", "--yes"],
					{
						cwd: state.workdir(root),
						stdout: "inherit",
						stderr: "inherit",
						env: childProcessEnv(),
					},
				);
				if (result.exitCode !== 0) {
					throw new Error("supabase init failed");
				}
			},
			fixDescription: "Run `supabase init`",
		},
		{
			// The CLI drives Docker (or Podman) itself; Apple's runtime would run
			// the project's own services and leave Supabase with no daemon.
			name: "Supabase runs on Docker",
			check: ({ env }) =>
				env.containerRuntime !== "apple" || {
					ok: false,
					detail:
						'The Supabase CLI needs Docker or Podman; set docker.runtime to "docker"',
				},
		},
		{
			name: "Supabase CLI version is tested",
			fast: false,
			severity: "warning",
			check: async ({ root }) => {
				const bin = supabaseCli.resolve([root]);
				const version = await sharedRead(
					`supabase:version:${root}:${bin}`,
					() => supabaseCli.versionAsync(bin, root),
				);
				if (!version) {
					return { ok: false, detail: "`supabase --version` failed" };
				}

				return (
					supabaseCli.isTested(version) || {
						ok: false,
						detail: `Supabase CLI ${version} is outside the tested 2.x range`,
					}
				);
			},
		},
	];
}
