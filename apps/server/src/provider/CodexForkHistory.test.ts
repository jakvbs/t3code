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
    target,
    prefix,
    sessions,
    input: { sourceHome, targetHome, nativeThreadId, lastTurnId },
  };
});

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("Codex workspace forks", () => {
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
