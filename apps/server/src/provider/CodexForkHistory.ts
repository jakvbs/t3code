// oxlint-disable-next-line effecttsgo/node-builtin-import -- FileSystem lacks O_NOFOLLOW and directory-relative opens.
import * as NodeFSP from "node:fs/promises";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { applyEdits, modify } from "jsonc-parser";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

class CodexForkHistoryError extends Schema.TaggedError<CodexForkHistoryError>()(
  "CodexForkHistoryError",
  { cause: Schema.Defect() },
) {}

const failure = (cause: unknown) => new CodexForkHistoryError({ cause });
const { O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = NodeFSP.constants;
const fdPath = (file: NodeFSP.FileHandle) => `/proc/self/fd/${file.fd}`;
const isCode = (error: unknown, code: string) =>
  Predicate.hasProperty(error, "code") && error.code === code;

// The manager owns the home alias. Pin every directory below it before opening the next component.
async function directory(
  home: string,
  parts: readonly string[],
  create = false,
): Promise<NodeFSP.FileHandle> {
  const path = home + "/" + parts[0];
  if (create) {
    try {
      await NodeFSP.mkdir(path, { mode: 0o700 });
    } catch (error) {
      if (!isCode(error, "EEXIST")) throw error;
    }
  }
  const handle = await NodeFSP.open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  if (parts.length === 1) return handle;
  try {
    return await directory(fdPath(handle), parts.slice(1), create);
  } finally {
    await handle.close();
  }
}

const forkDirectory = [".codex", "sessions", "t3-forks"];
const rolloutName = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-(.+)\.jsonl$/;
const historyBase = Schema.Struct({
  thread_id: Schema.String,
  end_byte_offset: Schema.Int,
  end_ordinal_exclusive: Schema.Int,
});
const decodeHeader = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("session_meta"),
      payload: Schema.Struct({
        id: Schema.String,
        session_id: Schema.optionalKey(Schema.String),
        forked_from_id: Schema.optionalKey(Schema.String),
        history_base: Schema.optionalKey(historyBase),
      }),
    }),
  ),
);
const decodeEnd = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("event_msg"),
      ordinal: Schema.optionalKey(Schema.Int),
      payload: Schema.Struct({ type: Schema.Literal("task_complete"), turn_id: Schema.String }),
    }),
  ),
);

async function openRollout(home: string, id: string, ancestor: boolean) {
  if (!/^[\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[\da-f]{4}-[\da-f]{12}$/.test(id))
    throw new Error("Invalid Codex thread id");
  // Codex dates the directory in local time. UUIDv7 records the creation time in UTC.
  const date = DateTime.makeUnsafe(Number.parseInt(id.slice(0, 13).replace("-", ""), 16));
  const candidates = [
    ...(ancestor ? [forkDirectory] : []),
    ...[0, -1, 1].map((days) => [
      ".codex",
      "sessions",
      ...DateTime.formatIsoDateUtc(DateTime.add(date, { days })).split("-"),
    ]),
    [".codex", "archived_sessions"],
  ];
  for (const parts of candidates) {
    try {
      await using folder = await directory(home, parts);
      const path = fdPath(folder);
      const name = (await NodeFSP.readdir(path)).find(
        (entry) => rolloutName.exec(entry)?.[1] === id,
      );
      if (name)
        return {
          name,
          file: await NodeFSP.open(path + "/" + name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK),
        };
    } catch (error) {
      if (!isCode(error, "ENOENT")) throw error;
    }
  }
  throw new Error("Missing Codex rollout");
}

interface ForkSource {
  readonly sourceHome: string;
  readonly targetHome: string;
  readonly nativeThreadId: string;
  readonly lastTurnId: string;
}

// Codex resolves paginated bases by UUID even on restart. A migrated child may already
// index an older rollout for that UUID. Only edit identity fields, preserving byte offsets.
function privateHeader(
  line: string,
  id: string,
  sessionId: string | undefined,
  parentId: string | undefined,
) {
  const edits = modify(line, ["payload", "id"], id, {});
  if (sessionId !== undefined) edits.push(...modify(line, ["payload", "session_id"], id, {}));
  if (parentId !== undefined) {
    edits.push(...modify(line, ["payload", "forked_from_id"], parentId, {}));
    edits.push(...modify(line, ["payload", "history_base", "thread_id"], parentId, {}));
  }
  const updated = applyEdits(line, edits);
  const header = decodeHeader(updated);
  if (
    Buffer.byteLength(updated) !== Buffer.byteLength(line) ||
    header._tag === "None" ||
    header.value.payload.id !== id ||
    (sessionId !== undefined && header.value.payload.session_id !== id) ||
    (parentId !== undefined &&
      (header.value.payload.forked_from_id !== parentId ||
        header.value.payload.history_base?.thread_id !== parentId))
  )
    throw new Error("Invalid Codex fork identity");
  return updated;
}

async function prefixes(input: ForkSource) {
  const history = new Map<string, { name: string; lines: Buffer[] }>();
  const forkId = SecureRandom.uuidV7Unsafe();
  let privateId = forkId;
  let id = input.nativeThreadId;
  let base: typeof historyBase.Type | undefined;
  // Bound memory while validating the complete lineage before exposing any bytes to the child.
  let remaining = 256 * 1024 * 1024;
  while (!history.has(id)) {
    const rollout = await openRollout(input.sourceHome, id, base !== undefined);
    await using file = rollout.file;
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("Expected a private Codex rollout");
    const limit = base?.end_byte_offset ?? Math.min(remaining, stat.size);
    if (limit <= 0 || limit > remaining || limit > stat.size) break;
    const lines: Buffer[] = [];
    let size = 0;
    let parent: typeof historyBase.Type | undefined;
    let parentId: string | undefined;
    for await (let line of file.readLines({ end: limit - 1 })) {
      if (!line.startsWith("{")) break;
      if (lines.length === 0) {
        const header = decodeHeader(line);
        if (header._tag === "None") break;
        const { payload } = header.value;
        parent = payload.history_base;
        if (
          payload.id !== id ||
          (payload.session_id !== undefined && payload.session_id !== id) ||
          (parent && parent.thread_id !== payload.forked_from_id)
        )
          break;
        parentId = parent ? SecureRandom.uuidV7Unsafe() : undefined;
        line = privateHeader(line, privateId, payload.session_id, parentId);
      }
      const bytes = Buffer.from(line + "\n");
      size += bytes.length;
      if (size > limit) break;
      lines.push(bytes);
      if (base ? size !== limit : !line.includes("task_complete")) continue;
      const end = decodeEnd(line);
      if (end._tag === "None") continue;
      if (
        base
          ? end.value.ordinal !== base.end_ordinal_exclusive - 1
          : end.value.payload.turn_id !== input.lastTurnId
      )
        continue;
      history.set(id, { name: rollout.name.replace(id, privateId), lines });
      remaining -= size;
      break;
    }
    if (!history.has(id)) break;
    if (!parent || !parentId) return { forkId, rollouts: [...history.values()].reverse() };
    privateId = parentId;
    base = parent;
    id = parent.thread_id;
  }
  throw new Error("Invalid Codex fork boundary or history base");
}

// A paginated fork references its source by id and byte offset even after a restart.
export const withCodexForkHistory = <A, E, R>(
  input: ForkSource,
  fork: (id: string) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.tryPromise({
      try: async () => ({
        folder: await directory(input.targetHome, forkDirectory, true),
        created: new Map<string, bigint>(),
      }),
      catch: failure,
    }),
    ({ folder, created }) =>
      Effect.tryPromise({
        try: async () => {
          const { forkId, rollouts } = await prefixes(input);
          for (const { name, lines } of rollouts) {
            const path = fdPath(folder) + "/" + name;
            await using file = await NodeFSP.open(path, "wx", 0o600);
            created.set(path, (await file.stat({ bigint: true })).ino);
            await NodeFSP.writeFile(file, lines);
          }
          return forkId;
        },
        catch: failure,
      }).pipe(Effect.uninterruptible, Effect.flatMap(fork)),
    ({ folder, created }, exit) =>
      Effect.tryPromise({
        try: async () => {
          try {
            if (Exit.isFailure(exit)) {
              for (const [path, inode] of created) {
                try {
                  if ((await NodeFSP.lstat(path, { bigint: true })).ino === inode) {
                    await NodeFSP.unlink(path);
                  }
                } catch (error) {
                  if (!isCode(error, "ENOENT")) throw error;
                }
              }
            }
          } finally {
            await folder.close();
          }
        },
        catch: failure,
      }),
  );
