import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import type { DraftSessionState } from "../composerDraftStore";

type StationConfig = EnvironmentServerConfig & {
  readonly sessionProjectId?: ProjectId | undefined;
};

export function sessionProjectId(config: StationConfig | null | undefined) {
  return config?.sessionProjectId;
}

export const sessionWorkspace = {
  branch: null,
  worktreePath: null,
  envMode: "local",
  startFromOrigin: false,
} as const;

// A saved draft can predate the station, or open by URL without going through New thread.
export function sessionDraft(draft: DraftSessionState | null, projectId: ProjectId | undefined) {
  if (!draft || draft.promotedTo || projectId === undefined) return draft;
  return { ...draft, projectId, ...sessionWorkspace };
}

export function stationTarget(
  configs: ReadonlyMap<EnvironmentId, StationConfig>,
  preferred: EnvironmentId | undefined,
  excluded?: ReadonlySet<EnvironmentId>,
) {
  let id = preferred;
  if (id === undefined || excluded?.has(id)) {
    const visible = [...configs.keys()].filter((candidate) => !excluded?.has(candidate));
    if (visible.length !== 1) return null;
    id = visible[0];
  }
  if (id === undefined) return null;
  const projectId = sessionProjectId(configs.get(id));
  return projectId === undefined ? null : scopeProjectRef(id, projectId);
}
