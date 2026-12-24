import { msg } from "gt-i18n";
import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { useMessages } from "../../i18n/messages.ts";

import { newChatDraftAtom } from "../../state/newChat.ts";
import { useOptionalAtomValue } from "../../state/optionalAtom.ts";
import { serverEnvironment } from "../../state/server.ts";
import {
  environmentThreadDetails,
  environmentThreadShells,
  projectAtomOrNone,
} from "../../state/threads.ts";
import { sessionPath } from "./sessionPath.ts";

/**
 * The folder a thread works in, its worktree or its project's, and the project's name. A
 * new-thread draft has no thread yet, so its project's folder stands in, as apps/mobile's
 * NewTaskFiles browses it.
 */
export function useThreadWorkspace(threadRef: ScopedThreadRef) {
  const thread = useAtomValue(environmentThreadDetails.threadOutlineAtom(threadRef));
  const shell = useAtomValue(environmentThreadShells.quietThreadShellAtom(threadRef));
  const worktreePath = useAtomValue(environmentThreadDetails.worktreePathAtom(threadRef));
  const draftProjectId = useAtomValue(newChatDraftAtom, (draft) =>
    draft?.environmentId === threadRef.environmentId && draft.threadId === threadRef.threadId
      ? draft.projectId
      : null,
  );
  const projectId =
    shell?.projectId ?? thread?.projection.thread.projectId ?? draftProjectId ?? null;
  const project = useAtomValue(projectAtomOrNone(threadRef.environmentId, projectId));
  const config = useAtomValue(serverEnvironment.configValueAtom(threadRef.environmentId));
  const draft = !shell && !thread && draftProjectId !== null;
  const home = useOptionalAtomValue(
    !draft && config?.sessionWorkspaces
      ? serverEnvironment.sessionHome({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId },
        })
      : null,
  );
  const resolvePath = (path: string | null, file = false) =>
    draft ? path : sessionPath(config, home, path, file);
  const m = useMessages();
  return {
    thread,
    cwd: resolvePath(
      worktreePath ??
        (config?.sessionWorkspaces ? shell?.worktreePath : null) ??
        project?.workspaceRoot ??
        null,
    ),
    resolveFilePath: (path: string) => resolvePath(path, true),
    projectName: project?.title ?? m(msg("Files")),
  };
}
