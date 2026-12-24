import * as NodeZlib from "node:zlib";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { withCodexForkHistory } from "./CodexForkHistory.ts";

const nativeThreadId = "01a2a784-652e-7692-9e29-90c05bd2f330";
const parentId = "01a2a783-6148-7a33-abbd-1a263b17afb2";
const lastTurnId = "01a2a784-6534-70a3-a823-c539c123c929";
const name = (id: string) => `rollout-2026-12-24T11-06-41-${id}.jsonl`;
const row = (ordinal: number, type: string, payload: object) =>
  JSON.stringify({ ordinal, type, payload }) + "\n";
const complete = (ordinal: number, turn_id: string) =>
  row(ordinal, "event_msg", { type: "task_complete", turn_id });

const decodeSavedHeader = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      payload: Schema.Struct({ history_base: Schema.Struct({ thread_id: Schema.String }) }),
    }),
  ),
);

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped();
  const sourceHome = root + "/source";
  const targetHome = root + "/target";
  const day = root + "/volume/.codex/sessions/2026/12/24";
  const sessions = targetHome + "/.codex/sessions";
  yield* fs.makeDirectory(day, { recursive: true });
  yield* fs.symlink(root + "/volume", sourceHome);
  yield* fs.makeDirectory(sessions, { recursive: true });
  const source = day + "/" + name(nativeThreadId);
  const target = sessions + "/t3-forks/" + name(nativeThreadId);
  const prefix = row(0, "session_meta", { id: nativeThreadId }) + complete(1, lastTurnId);
  yield* fs.writeFileString(source, prefix + complete(2, "later"));
  return {
    fs,
    source,
    day,
    target,
    prefix,
    sessions,
    input: { sourceHome, targetHome, nativeThreadId, lastTurnId },
  };
});

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("Codex workspace forks", () => {
  it.effect.each(["thread_settings_applied", "turn_aborted"])(
    "keeps the exact inherited boundary after %s, even in a compressed ancestor",
    (type) =>
      Effect.gen(function* () {
        const { fs, input, day, source, sessions, prefix } = yield* fixture;
        const retained =
          prefix + row(2, "event_msg", { type, thread_id: nativeThreadId, turn_id: "interrupted" });
        const segment = "01a2aa18-2a2c-7870-8685-797851895bc4";
        const path = day + "/" + name(nativeThreadId + "_" + segment);
        const reverted = (end_ordinal_exclusive: number) =>
          row(3, "session_meta", {
            id: nativeThreadId,
            history_base: {
              thread_id: nativeThreadId,
              end_ordinal_exclusive,
              end_byte_offset: Buffer.byteLength(retained),
            },
          }) + complete(4, "new");
        const fork = () => withCodexForkHistory({ ...input, lastTurnId: "new" }, Effect.succeed);
        yield* fs.writeFileString(path, reverted(3));
        yield* fs.writeFileString(source, retained + complete(3, "discarded"));
        yield* fork();
        yield* fs.remove(source);
        yield* fs.writeFile(
          source + ".zst",
          NodeZlib.zstdCompressSync(retained + complete(3, "discarded")),
        );
        const id = yield* fork();
        const saved = yield* fs.readFileString(sessions + "/t3-forks/" + name(id));
        assert.equal(saved, retained.replace(nativeThreadId, id));
        yield* fs.writeFileString(path, reverted(4).replace('"ordinal":3', '"ordinal":4'));
        yield* Effect.flip(fork());
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reads a multi-frame .jsonl.zst source and publishes a plain, bounded private prefix",
    () =>
      Effect.gen(function* () {
        const { fs, input, source, sessions, prefix } = yield* fixture;
        const compressed = Buffer.concat([
          NodeZlib.zstdCompressSync(prefix.slice(0, 29)),
          NodeZlib.zstdCompressSync(prefix.slice(29) + complete(2, "later")),
        ]);
        yield* fs.remove(source);
        yield* fs.writeFile(source + ".zst", compressed);
        const id = yield* withCodexForkHistory(input, Effect.succeed);
        assert.equal(
          yield* fs.readFileString(sessions + "/t3-forks/" + name(id)),
          prefix.replace(nativeThreadId, id),
        );
        yield* fs.writeFile(source + ".zst", compressed.subarray(0, -1));
        yield* Effect.flip(withCodexForkHistory(input, Effect.succeed));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["sessions/t3-forks", "sessions/2026/12/24", "archived_sessions"])(
    "keeps the selected turn prefix and its paginated ancestry from %s after the fork",
    (location) =>
      Effect.gen(function* () {
        const { fs, source, sessions, input } = yield* fixture;
        const base = (id: string) =>
          row(0, "session_meta", { id, session_id: id }) + complete(1, "wcześniej");
        const history = input.sourceHome + "/.codex/" + location;
        yield* fs.makeDirectory(history, { recursive: true });
        yield* fs.writeFileString(
          history + "/" + name(parentId),
          base(parentId) + complete(2, "unrelated"),
        );
        if (location !== "sessions/t3-forks") {
          const stale = input.sourceHome + "/.codex/sessions/t3-forks";
          yield* fs.makeDirectory(stale);
          const old = base(parentId);
          yield* fs.writeFileString(
            stale + "/" + name(parentId),
            location === "archived_sessions"
              ? old.replace('"ordinal":1', '"ordinal":3')
              : old.slice(0, -5),
          );
        }
        const prefix = (id: string, ancestor: string) =>
          row(2, "session_meta", {
            id,
            session_id: id,
            instructions: { id: nativeThreadId, text: parentId },
            forked_from_id: ancestor,
            history_base: {
              thread_id: ancestor,
              end_ordinal_exclusive: 2,
              end_byte_offset: Buffer.byteLength(base(parentId)),
            },
          }).replace('"id":', '"id" : ') +
          row(3, "response_item", { text: nativeThreadId }) +
          complete(4, lastTurnId);
        yield* fs.writeFileString(source, prefix(nativeThreadId, parentId) + complete(5, "later"));
        yield* fs.writeFileString(input.sourceHome + "/.codex/auth.json", "private");
        const folder = sessions + "/t3-forks/";
        const childId = yield* withCodexForkHistory(input, Effect.succeed);
        const saved = yield* fs.readFileString(folder + name(childId));
        const header = yield* decodeSavedHeader(saved.split("\n", 1)[0]);
        const ancestorId = header.payload.history_base.thread_id;
        assert.notEqual(ancestorId, parentId);
        assert.equal(saved, prefix(childId, ancestorId));
        assert.equal(yield* fs.readFileString(folder + name(ancestorId)), base(ancestorId));
        assert.deepEqual(yield* fs.readDirectory(input.targetHome + "/.codex"), ["sessions"]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("follows the current revert segment, including a fork based on the segment", () =>
    Effect.gen(function* () {
      const { fs, input, source, sessions, day, prefix } = yield* fixture;
      const segment = "01a2aa18-2a2c-7870-8685-797851895bc4";
      const laterDay = input.sourceHome + "/.codex/sessions/2026/12/29";
      yield* fs.makeDirectory(laterDay, { recursive: true });
      const base = (thread_id: string, text: string, ordinal: number) => ({
        thread_id,
        end_byte_offset: Buffer.byteLength(text),
        end_ordinal_exclusive: ordinal,
      });
      const afterRevert =
        row(2, "session_meta", {
          id: nativeThreadId,
          session_id: nativeThreadId,
          history_base: base(nativeThreadId, prefix, 2),
        }) + complete(3, "four");
      yield* fs.writeFileString(
        laterDay + "/" + name(nativeThreadId + "_" + segment),
        afterRevert + complete(4, "five"),
      );
      const fork = (lastTurnId: string, id = nativeThreadId) =>
        withCodexForkHistory({ ...input, nativeThreadId: id, lastTurnId }, Effect.succeed);
      yield* Effect.flip(fork("later"));
      const retained = yield* fork(lastTurnId);
      assert.equal(
        yield* fs.readFileString(sessions + "/t3-forks/" + name(retained)),
        prefix.replace(nativeThreadId, retained),
      );
      const privateId = yield* fork("four");
      const child =
        row(4, "session_meta", {
          id: parentId,
          session_id: parentId,
          forked_from_id: nativeThreadId,
          history_base: base(segment, afterRevert, 4),
        }) + complete(5, "six");
      yield* fs.writeFileString(day + "/" + name(parentId), child);
      const childId = yield* fork("six", parentId);
      const folder = sessions + "/t3-forks/";
      const saved = yield* fs.readFileString(folder + name(childId));
      const savedHeader = yield* decodeSavedHeader(saved.split("\n", 1)[0]);
      const segmentId = savedHeader.payload.history_base.thread_id;
      const entries = yield* fs.readDirectory(folder);
      assert.isTrue(entries.some((file) => file.includes(privateId + "_")));
      const inherited = entries.find((file) => file.endsWith("_" + segmentId + ".jsonl"))!;
      const inheritedText = yield* fs.readFileString(folder + inherited);
      const owner = (yield* decodeSavedHeader(inheritedText.split("\n", 1)[0])).payload.history_base
        .thread_id;
      assert.equal(inherited, name(owner + "_" + segmentId));
      assert.equal(
        saved,
        child
          .replaceAll(parentId, childId)
          .replace(nativeThreadId, owner)
          .replace(segment, segmentId),
      );
      assert.equal(inheritedText, afterRevert.replaceAll(nativeThreadId, owner));
      assert.equal(
        yield* fs.readFileString(folder + name(owner)),
        prefix.replace(nativeThreadId, owner),
      );
      const path = laterDay + "/" + name(nativeThreadId + "_" + segment);
      const settings =
        afterRevert.split("\n", 1)[0] +
        "\n" +
        row(3, "event_msg", { type: "thread_settings_applied", thread_id: nativeThreadId });
      yield* fs.writeFileString(path, settings + complete(4, "four"));
      const next = "01a2aa18-2a5c-7ba3-8866-85aa1d19593e";
      yield* fs.writeFileString(
        laterDay + "/" + name(nativeThreadId + "_" + next),
        row(4, "session_meta", { id: nativeThreadId, history_base: base(segment, settings, 4) }) +
          complete(5, "seven"),
      );
      yield* fork("seven");
      yield* Effect.flip(fork("four"));
      yield* fs.writeFileString(path, afterRevert.replace(nativeThreadId, parentId));
      yield* Effect.flip(fork("six", parentId));
      yield* Effect.flip(fork("later"));
      assert.equal(yield* fs.readFileString(source), prefix + complete(2, "later"));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("gives a subagent a private session without reading its session owner's history", () =>
    Effect.gen(function* () {
      const { fs, source, sessions, input } = yield* fixture;
      yield* fs.writeFileString(
        source,
        row(0, "session_meta", { id: nativeThreadId, session_id: parentId }) +
          complete(1, lastTurnId),
      );
      const id = yield* withCodexForkHistory(input, Effect.succeed);
      const saved = yield* fs.readFileString(sessions + "/t3-forks/" + name(id));
      assert.include(saved, id);
      assert.notInclude(saved, parentId);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("cleans up a rejected fork and never replaces an existing rollout", () =>
    Effect.gen(function* () {
      const { fs, target, sessions, input } = yield* fixture;
      yield* fs.makeDirectory(sessions + "/t3-forks");
      yield* fs.writeFileString(target, "keep");
      assert.equal(
        yield* Effect.flip(withCodexForkHistory(input, () => Effect.fail("rejected"))),
        "rejected",
      );
      assert.deepEqual(yield* fs.readDirectory(sessions + "/t3-forks"), [name(nativeThreadId)]);
      assert.equal(yield* fs.readFileString(target), "keep");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects a missing boundary, mismatched source and symlinks below either home", () =>
    Effect.gen(function* () {
      const { fs, input, source, target, sessions, prefix } = yield* fixture;
      yield* Effect.flip(
        withCodexForkHistory({ ...input, lastTurnId: "absent" }, () => Effect.void),
      );
      yield* fs.writeFileString(source, prefix.replace(nativeThreadId, parentId));
      yield* Effect.flip(withCodexForkHistory(input, () => Effect.void));
      yield* fs.writeFileString(source, prefix);
      yield* fs.link(source, source + ".linked");
      yield* Effect.flip(withCodexForkHistory(input, () => Effect.void));
      yield* fs.remove(source + ".linked");
      yield* fs.remove(sessions + "/t3-forks");
      yield* fs.symlink(input.targetHome, sessions + "/t3-forks");
      yield* Effect.flip(withCodexForkHistory(input, () => Effect.void));
      assert.isFalse(yield* fs.exists(target));
      yield* fs.remove(sessions + "/t3-forks");
      yield* fs.rename(source, source + ".real");
      yield* fs.symlink(source + ".real", source);
      yield* Effect.flip(withCodexForkHistory(input, () => Effect.void));
      assert.isFalse(yield* fs.exists(target));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
