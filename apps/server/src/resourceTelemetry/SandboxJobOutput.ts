import * as NodeSqlite from "node:sqlite";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { SandboxJobOutput } from "@t3tools/contracts/resourceTelemetry";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { scopeOwner } from "../process/outerSandbox.ts";

const decode = Schema.decodeUnknownSync(SandboxJobOutput);
const empty: SandboxJobOutput = {
  recent: [],
  chunks: [],
  truncated: false,
  found: false,
  cursor: 0,
};

// Keep output out of telemetry, event replay, broadcasts and diagnostics. Read the selected job
// only after checking both the authenticated scopes and the owner of the saved job.
export const readJobOutput = (stateDir: string, threadId: ThreadId, jobId?: string, after = 0) =>
  Effect.try({
    try: (): SandboxJobOutput => {
      if (jobId !== undefined && !/^[a-f0-9]{32}$/.test(jobId)) return empty;
      const owner = scopeOwner(threadId);
      const db = new NodeSqlite.DatabaseSync(stateDir + "/job-output.sqlite", {
        readOnly: true,
        allowExtension: false,
      });
      try {
        db.exec("PRAGMA trusted_schema = OFF; PRAGMA query_only = ON; BEGIN");
        if (jobId === undefined) {
          const recent = db
            .prepare(`SELECT id,agent, NULLIF(call_id,'_') AS callId,started,total,name,pid
            FROM jobs WHERE owner=? AND total>0 ORDER BY updated DESC LIMIT 40`)
            .all(owner);
          return decode({ ...empty, recent });
        }
        const job = db
          .prepare("SELECT total,dropped FROM jobs WHERE id=? AND owner=?")
          .get(jobId, owner);
        if (!job) return empty;
        const rows = db
          .prepare(`SELECT seq,stream,substr(body,1,98304) AS body
          FROM chunks WHERE job=? AND seq>? ORDER BY seq LIMIT 256`)
          .all(jobId, after);
        const cursorLost =
          after > 0 && !db.prepare("SELECT 1 FROM chunks WHERE job=? AND seq=?").get(jobId, after);
        const decoder = new TextDecoder();
        let size = 0;
        const chunks = rows.map((row) => {
          const body = row.body;
          if (
            !(body instanceof Uint8Array) ||
            (row.stream !== "stdout" && row.stream !== "stderr") ||
            (size += body.length) > 131072
          )
            throw new Error("Invalid job log");
          return {
            seq: row.seq,
            stream: row.stream,
            text: decoder.decode(body),
          };
        });
        const cursor = rows.at(-1)?.seq ?? after;
        return decode({
          recent: [],
          chunks,
          cursor,
          found: true,
          truncated:
            cursorLost || Number(job.dropped) > 0 || (after === 0 && Number(job.total) > size),
        });
      } finally {
        db.close();
      }
    },
    catch: () => "LogUnavailable" as const,
  }).pipe(Effect.orElseSucceed(() => empty));
