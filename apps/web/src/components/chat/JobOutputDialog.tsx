import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { SandboxJob } from "@t3tools/contracts/resourceTelemetry";
import {
  normalizeTerminalOutput,
  TERMINAL_PALETTES,
  terminalOutputPlainText,
  terminalOutputSpans,
} from "@t3tools/shared/terminalOutput";
import { useGT } from "gt-react";
import { useLayoutEffect, useRef, useState } from "react";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useTheme } from "../../hooks/useTheme";
import { formatBytes, formatFixed } from "../../lib/formatBytes";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogTitle, DialogDescription } from "../ui/dialog";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";
import type { JobRow } from "./ThreadJobsPanel";
import { JobPorts } from "./JobPorts";

// This viewer never opens a terminal, writes to stdin, or sends a signal. A copy shortcut
// operates on the selection, including while a command is still producing output.
export function JobOutputDialog({
  environmentId,
  threadId,
  selection,
  row,
  connected,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly selection: { readonly id: string; readonly label: string };
  readonly row: JobRow | undefined;
  readonly connected: boolean;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const output = useEnvironmentQuery(
    serverEnvironment.sessionJobOutput({ environmentId, input: { threadId, jobId: selection.id } }),
  );
  const [stream, setStream] = useState<"all" | "stdout" | "stderr">("all");
  const [query, setQuery] = useState("");
  const [following, follow] = useState(true);
  const scroll = useRef<HTMLDivElement>(null);
  const { resolvedTheme } = useTheme();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    onError: () => toastManager.add({ type: "error", title: gt`Could not copy output` }),
  });
  const raw =
    output.data?.chunks
      .filter((c) => stream === "all" || c.stream === stream)
      .map((c) => c.text)
      .join("") ?? "";
  const normalized = normalizeTerminalOutput(raw, 131072);
  const plain = terminalOutputPlainText(normalized.text);
  const term = query.trim().toLocaleLowerCase();
  const filtered = term
    ? plain
        .split("\n")
        .filter((line) => line.toLocaleLowerCase().includes(term))
        .join("\n")
    : plain;
  const spans = term
    ? null
    : terminalOutputSpans(normalized.text, TERMINAL_PALETTES[resolvedTheme]);
  const io = row?.job.load.ioBytesPerSecond;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep the read-only viewport pinned only while the user follows
  useLayoutEffect(() => {
    const el = scroll.current;
    if (el && following) el.scrollTop = el.scrollHeight;
  });
  const labels = { all: gt`All`, stdout: "stdout", stderr: "stderr" };
  const message = output.error
    ? gt`Could not read job output`
    : output.data === null
      ? gt`Loading output…`
      : term
        ? gt`No matching lines`
        : row
          ? gt`Waiting for output…`
          : gt`No retained output`;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="flex h-[min(45rem,85dvh)] w-full max-w-3xl flex-col">
        <div className="flex min-h-0 flex-1 flex-col gap-3 p-4 sm:p-5">
          <div className="min-w-0 pe-8">
            <DialogTitle>{selection.label}</DialogTitle>
            <DialogDescription>
              {connected ? (row ? gt`Running` : gt`Ended`) : gt`Reconnecting…`} ·{" "}
              {gt`Read-only output`} · <code>{selection.id.slice(0, 8)}</code>
            </DialogDescription>
          </div>
          {row ? (
            <div className="max-h-[22dvh] space-y-1 overflow-y-auto text-xs">
              {row.command ? (
                <pre className="whitespace-pre-wrap wrap-anywhere">{row.command}</pre>
              ) : null}
              <div className="flex flex-wrap gap-3 text-muted-foreground">
                <JobUsage job={row.job} />
                {io != null ? (
                  <span>
                    {gt`Disk I/O`} {formatBytes(io)}/s
                  </span>
                ) : null}
              </div>
              <div className="flex flex-wrap gap-x-3 gap-y-1">
                {row.processes.map((p) => (
                  <span className="font-mono" key={p.pid}>
                    {p.name} · {gt`PID`} {p.pid}
                  </span>
                ))}
              </div>
              {row.ports.length ? (
                <JobPorts
                  environmentId={environmentId}
                  threadId={threadId}
                  servers={row.ports}
                  managed
                />
              ) : null}
            </div>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center rounded-md bg-muted p-0.5">
              {(["all", "stdout", "stderr"] as const).map((s) => (
                <Button
                  key={s}
                  size="xs"
                  variant={stream === s ? "outline" : "ghost"}
                  aria-pressed={stream === s}
                  onClick={() => setStream(s)}
                >
                  {labels[s]}
                </Button>
              ))}
            </div>
            <div className="min-w-32 flex-1">
              <Input
                type="search"
                size="sm"
                aria-label={gt`Search output`}
                placeholder={gt`Search output`}
                value={query}
                onChange={(event) => setQuery(event.currentTarget.value)}
              />
            </div>
            <Button
              size="xs"
              variant="outline"
              disabled={!filtered}
              onClick={() => copyToClipboard(filtered)}
            >
              {isCopied ? gt`Copied` : term ? gt`Copy matches` : gt`Copy`}
            </Button>
          </div>
          <div
            ref={scroll}
            role="region"
            aria-label={gt`Job output`}
            tabIndex={0}
            dir="ltr"
            onScroll={(event) => {
              const el = event.currentTarget;
              follow(el.scrollHeight - el.scrollTop - el.clientHeight <= 8);
            }}
            className="min-h-24 flex-1 overflow-auto rounded-lg border border-border/70 bg-muted/40 p-3 font-mono text-xs leading-5 break-words whitespace-pre-wrap select-text focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            {filtered ? (
              spans ? (
                spans.map((s, i) =>
                  s.style === null ? (
                    s.text
                  ) : (
                    // oxlint-disable-next-line react/no-array-index-key -- terminal spans are immutable and carry no state
                    <span key={i} style={s.style}>
                      {s.text}
                    </span>
                  ),
                )
              ) : (
                filtered
              )
            ) : (
              <span className="text-muted-foreground">{message}</span>
            )}
          </div>
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>
              {output.data?.truncated || normalized.truncated
                ? gt`Earlier output omitted`
                : gt`Saved output`}
            </span>
            <Button
              size="xs"
              variant="ghost"
              aria-pressed={following}
              onClick={() => follow(!following)}
            >
              {following ? gt`Following` : gt`Follow latest`}
            </Button>
          </div>
        </div>
      </DialogPopup>
    </Dialog>
  );
}

export function JobUsage({ job }: { readonly job: SandboxJob }) {
  const gt = useGT();
  const cores = job.load.usedCores;
  return (
    <span className="flex flex-wrap gap-x-3 text-xs text-muted-foreground tabular-nums">
      <span>
        {cores === null ? gt`Measuring CPU` : gt`CPU ${{ cpu: formatFixed(cores * 100, 1) }}%`}
      </span>
      <span>{gt`RAM ${{ size: formatBytes(job.load.memory) }}`}</span>
    </span>
  );
}
