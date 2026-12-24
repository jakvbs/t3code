// oxlint-disable-next-line effecttsgo/node-builtin-import -- FileSystem lacks O_NOFOLLOW and directory-relative opens.
import * as NodeFSP from "node:fs/promises";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { applyEdits, modify } from "jsonc-parser";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { decodeZstdChunks } from "../usage/usageTranscriptReader.ts";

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
const uuid = /^[\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[\da-f]{4}-[\da-f]{12}$/;
const rolloutName =
  /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([^_]+)(?:_([^_]+))?\.jsonl(?:\.zst)?$/;
const historyBase = Schema.Struct({
  thread_id: Schema.String,
  end_byte_offset: Schema.Int,
  end_ordinal_exclusive: Schema.Int,
});
const sessionMeta = Schema.Struct({
  type: Schema.Literal("session_meta"),
  ordinal: Schema.optionalKey(Schema.Int),
  payload: Schema.Struct({
    id: Schema.String,
    session_id: Schema.optionalKey(Schema.String),
    forked_from_id: Schema.optionalKey(Schema.String),
    history_base: Schema.optionalKey(historyBase),
  }),
});
const decodeHeader = Schema.decodeUnknownOption(Schema.fromJsonString(sessionMeta));
const decodeEnd = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("event_msg"),
      ordinal: Schema.optionalKey(Schema.Int),
      payload: Schema.Struct({ type: Schema.Literal("task_complete"), turn_id: Schema.String }),
    }),
  ),
);

const decodeBoundary = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ ordinal: Schema.Int, type: Schema.String })),
);

interface Rollout {
  readonly parts: string[];
  readonly name: string;
  readonly threadId: string;
  readonly segmentId: string | undefined;
}

// A revert can land on any later day. Index names only and never fall back from
// the newest segment to an earlier one containing discarded turns.
async function indexRollouts(home: string, sourceId: string) {
  if (!uuid.test(sourceId)) throw new Error("Invalid Codex thread id");
  const files = new Map<string, Rollout[]>();
  let latestSegment: string | undefined;
  let remaining = 100_000;
  const dates = [/^\d{4}$/, /^(?:0[1-9]|1[0-2])$/, /^(?:0[1-9]|[12]\d|3[01])$/];
  async function visit(parts: string[], depth = dates.length) {
    try {
      await using folder = await directory(home, parts);
      for await (const { name } of await NodeFSP.opendir(fdPath(folder))) {
        if (--remaining < 0) throw new Error("Too many Codex rollout entries");
        if (depth < dates.length) {
          if (dates[depth]!.test(name)) await visit([...parts, name], depth + 1);
          continue;
        }
        const match = rolloutName.exec(name);
        if (!match) continue;
        const threadId = match[1]!;
        const segmentId = match[2];
        if (!uuid.test(threadId) || (segmentId !== undefined && !uuid.test(segmentId))) continue;
        const id = segmentId ?? threadId;
        if (
          parts !== forkDirectory &&
          threadId === sourceId &&
          segmentId &&
          (!latestSegment || segmentId > latestSegment)
        )
          latestSegment = segmentId;
        const entries = files.get(id) ?? [];
        entries.push({ parts, name, threadId, segmentId });
        files.set(id, entries);
      }
    } catch (error) {
      if (!isCode(error, "ENOENT")) throw error;
    }
  }
  await visit(forkDirectory);
  await visit([".codex", "sessions"], 0);
  await visit([".codex", "archived_sessions"]);
  return { head: latestSegment ?? sourceId, files };
}

interface ForkSource {
  readonly sourceHome: string;
  readonly targetHome: string;
  readonly nativeThreadId: string;
  readonly lastTurnId: string;
}

async function readPrefix(
  input: ForkSource,
  rollout: Rollout,
  base: typeof historyBase.Type | undefined,
  budget: { remaining: number },
) {
  await using folder = await directory(input.sourceHome, rollout.parts);
  await using file = await NodeFSP.open(
    fdPath(folder) + "/" + rollout.name,
    O_RDONLY | O_NOFOLLOW | O_NONBLOCK,
  );
  const stat = await file.stat();
  if (!stat.isFile() || stat.nlink !== 1) throw new Error("Expected a private Codex rollout");
  const compressed = rollout.name.endsWith(".zst");
  const limit = base?.end_byte_offset ?? budget.remaining;
  if (
    stat.size === 0 ||
    limit <= 0 ||
    limit > budget.remaining ||
    (!compressed && base && limit > stat.size)
  )
    return;
  const lines: Buffer[] = [];
  let size = 0;
  let header: typeof sessionMeta.Type | undefined;
  let selected = 0;
  // Offsets always count uncompressed JSONL. Stop at the requested byte boundary
  // even when a Zstandard frame spans the selected and subsequent turns.
  const stop = new Error("Reached Codex prefix boundary");
  let valid = false;
  const consume = (bytes: Buffer) => {
    budget.remaining -= bytes.length;
    size += bytes.length;
    if (size > limit || bytes[0] !== 0x7b) throw stop;
    const line = bytes.toString("utf8", 0, bytes.length - 1);
    if (!header) {
      const decoded = decodeHeader(line);
      if (decoded._tag === "None") throw stop;
      header = decoded.value;
      const { id, session_id, history_base, forked_from_id } = header.payload;
      if (
        id !== rollout.threadId ||
        (session_id !== undefined && !uuid.test(session_id)) ||
        (history_base &&
          (header.ordinal !== history_base.end_ordinal_exclusive ||
            (!rollout.segmentId && !forked_from_id)))
      )
        throw stop;
    }
    lines.push(bytes);
    if (line.includes("task_complete")) {
      const end = decodeEnd(line);
      if (end._tag === "Some" && end.value.payload.turn_id === input.lastTurnId)
        selected = lines.length;
    }
    // A revert may retain a settings change or an aborted turn after the last completion.
    if (base && size === limit) {
      const boundary = decodeBoundary(line);
      valid = boundary._tag === "Some" && boundary.value.ordinal === base.end_ordinal_exclusive - 1;
      throw stop;
    }
    if (!base && selected) {
      valid = true;
      throw stop;
    }
  };
  try {
    if (compressed) {
      const pending: Buffer[] = [];
      let buffered = 0;
      await decodeZstdChunks(file, stat.size, (chunk) => {
        let start = 0;
        while (start < chunk.length) {
          const newline = chunk.indexOf(0x0a, start);
          const end = newline < 0 ? chunk.length : newline + 1;
          buffered += end - start;
          if (size + buffered > limit) throw stop;
          pending.push(chunk.subarray(start, end));
          if (newline >= 0) {
            consume(Buffer.concat(pending, buffered));
            pending.length = 0;
            buffered = 0;
          }
          start = end;
        }
      });
      if (buffered) return;
    } else {
      for await (const line of file.readLines({ end: Math.min(limit, stat.size) - 1 })) {
        consume(Buffer.from(line + "\n"));
      }
      if (size !== stat.size) return;
    }
    // The selected turn may have survived a revert in the inherited prefix.
    valid = !base && !!header?.payload.history_base;
  } catch (error) {
    if (error !== stop) throw error;
  }
  if (valid && header) return { rollout, header, lines, selected };
}

type Prefix = NonNullable<Awaited<ReturnType<typeof readPrefix>>>;

// Keep UUID widths and original JSON bytes so inherited offsets stay valid.
function privateRollouts(history: Prefix[]) {
  const aliases = new Map<string, string>();
  function alias(id: string) {
    const value = aliases.get(id) ?? SecureRandom.uuidV7Unsafe();
    aliases.set(id, value);
    return value;
  }
  const fork = history[0]!.rollout.threadId;
  const rollouts = history.reverse().map(({ rollout, header, lines }) => {
    const { id, session_id, forked_from_id, history_base } = header.payload;
    const line = lines[0]!.toString();
    const edits = modify(line, ["payload", "id"], alias(id), {});
    if (session_id) edits.push(...modify(line, ["payload", "session_id"], alias(session_id), {}));
    if (history_base) {
      if (forked_from_id)
        edits.push(...modify(line, ["payload", "forked_from_id"], alias(forked_from_id), {}));
      edits.push(
        ...modify(
          line,
          ["payload", "history_base", "thread_id"],
          alias(history_base.thread_id),
          {},
        ),
      );
    }
    const updated = applyEdits(line, edits);
    const check = decodeHeader(updated);
    if (
      Buffer.byteLength(updated) !== lines[0]!.length ||
      check._tag === "None" ||
      check.value.payload.id !== alias(id) ||
      (session_id && check.value.payload.session_id !== alias(session_id)) ||
      (history_base &&
        (check.value.payload.history_base?.thread_id !== alias(history_base.thread_id) ||
          (forked_from_id && check.value.payload.forked_from_id !== alias(forked_from_id))))
    )
      throw new Error("Invalid Codex fork identity");
    lines[0] = Buffer.from(updated);
    let name = rollout.name.replace(/\.zst$/, "").replace(id, alias(id));
    if (rollout.segmentId) name = name.replace(rollout.segmentId, alias(rollout.segmentId));
    return { name, lines };
  });
  return { forkId: alias(fork), rollouts };
}

async function prefixes(input: ForkSource) {
  const { head, files } = await indexRollouts(input.sourceHome, input.nativeThreadId);
  const visited = new Set<string>();
  const history: Prefix[] = [];
  let id = head;
  let child: Prefix | undefined;
  const budget = { remaining: 256 * 1024 * 1024 };
  while (!visited.has(id)) {
    visited.add(id);
    const base = child?.header.payload.history_base;
    let prefix: Prefix | undefined;
    for (const rollout of files.get(id) ?? []) {
      if (child) {
        // A fork names its parent thread, but a revert can inherit its own earlier segment.
        const sameThread = child.rollout.segmentId && rollout.threadId === child.rollout.threadId;
        if (!sameThread && rollout.threadId !== child.header.payload.forked_from_id) continue;
      } else if (rollout.parts === forkDirectory || rollout.threadId !== input.nativeThreadId) {
        continue;
      }
      prefix = await readPrefix(input, rollout, base, budget);
      if (prefix) break;
    }
    if (!prefix) break;
    if (history.length || prefix.selected) {
      if (!history.length) prefix.lines.length = prefix.selected;
      history.push(prefix);
    }
    const parent = prefix.header.payload.history_base;
    if (!parent) {
      if (history.length) return privateRollouts(history);
      break;
    }
    child = prefix;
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
