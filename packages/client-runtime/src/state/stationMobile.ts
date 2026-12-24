import type { EnvironmentProject } from "./shell.ts";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";

export function sessionProjectId(
  config:
    | (Pick<ServerConfig, "sessionWorkspaces"> & { readonly sessionProjectId?: ProjectId })
    | null
    | undefined,
) {
  return config?.sessionProjectId;
}

// Persisted drafts and the offline outbox may predate the station's project.
export function stationWorkspace(config: ServerConfig | null | undefined) {
  const projectId = sessionProjectId(config);
  return projectId === undefined
    ? undefined
    : {
        projectId,
        workspaceMode: "local" as const,
        branch: null,
        worktreePath: null,
        startFromOrigin: false,
      };
}

export function stationProject(
  config: ServerConfig | undefined,
  project: EnvironmentProject,
  projects: ReadonlyArray<EnvironmentProject>,
) {
  const rootId = sessionProjectId(config);
  if (!rootId) return undefined;
  // Do not redirect to another machine while the station's shell is loading.
  return (
    projects.find(
      (entry) => entry.environmentId === project.environmentId && entry.id === rootId,
    ) ?? project
  );
}

export function singleStationProject(
  environments: ReadonlyArray<{
    readonly isEnabled: boolean;
    readonly environmentId: EnvironmentId;
  }>,
  configs: ReadonlyMap<EnvironmentId, ServerConfig>,
  projects: ReadonlyArray<EnvironmentProject>,
) {
  const enabled = environments.filter((entry) => entry.isEnabled);
  const target = enabled.length === 1 ? enabled[0] : undefined;
  if (!target) return undefined;
  const rootId = sessionProjectId(configs.get(target.environmentId));
  return (
    rootId &&
    projects.find((entry) => entry.environmentId === target.environmentId && entry.id === rootId)
  );
}
