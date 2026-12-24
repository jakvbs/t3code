import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { createContext } from "react";

import { type FilePreviewSource, useRightPanelStore } from "../../rightPanelStore";

type FileLinkOpener = (
  threadRef: ScopedThreadRef,
  relativePath: string,
  line: number | undefined,
  source?: FilePreviewSource,
) => void;

/** The side panel, unless the surface hosts the file dialog: a link elsewhere would open nothing. */
export const FileLinkOpenerContext = createContext<FileLinkOpener>(
  (threadRef, relativePath, line, source) =>
    source
      ? useRightPanelStore.getState().openFile(threadRef, relativePath, line, undefined, source)
      : useRightPanelStore.getState().openFile(threadRef, relativePath, line),
);
