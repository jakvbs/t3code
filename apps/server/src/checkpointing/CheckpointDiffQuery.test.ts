import { vi } from "vite-plus/test";
import * as OuterSandbox from "../process/outerSandbox.ts";
import {
  prepareWorkspace,
  restoreWorkspace,
  restoreWorkspacePath,
} from "../process/sessionWorkspace.ts";
import * as Control from "../process/workspaceControl.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { VcsProcessExitError } from "@t3tools/contracts/vcs";
import { OrchestrationGetTurnDiffResult } from "@t3tools/contracts/checkpointDiff";
import type {
  OrchestrationV2Checkpoint,
  OrchestrationV2CheckpointScope,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as CheckpointService from "../orchestration-v2/CheckpointService.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import {
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import {
  checkpointCapturedEvent,
  checkpointScopeCreatedEvent,
  checkpointStoreTestLayer,
  makeCheckpoint,
  makeCheckpointScope,
  workspaceFoldersTestLayer,
} from "../../testkit/CheckpointFixtures.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as CheckpointDiffQuery from "./CheckpointDiffQuery.ts";
import * as CheckpointStore from "./CheckpointStore.ts";
import { CheckpointRefUnavailableError, CheckpointTurnRangeUnavailableError } from "./Errors.ts";

const NOW = DateTime.makeUnsafe("2026-09-08T12:00:00.000Z");
const threadId = ThreadId.make("thread:checkpoint-diff-v2");
const firstRunId = RunId.make("run:checkpoint-diff-v2:1");
const secondRunId = RunId.make("run:checkpoint-diff-v2:2");
const firstScopeId = CheckpointScopeId.make("scope:checkpoint-diff-v2:1");
const secondScopeId = CheckpointScopeId.make("scope:checkpoint-diff-v2:2");
const secondRef = CheckpointRef.make("refs/t3/test/second");
const decodeTurnDiffResult = Schema.decodeEffect(OrchestrationGetTurnDiffResult);

interface SeedCheckpointThreadInput {
  readonly threadId?: ThreadId;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly scopes: ReadonlyArray<OrchestrationV2CheckpointScope>;
  readonly checkpoints: ReadonlyArray<OrchestrationV2Checkpoint>;
}

const seedCheckpointThread = (input: SeedCheckpointThreadInput) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const tid = input.threadId ?? threadId;
    yield* projections.apply(threadCreatedEvent(`seed:${tid}:thread`, makeThread(tid, NOW)));
    for (const [index, run] of input.runs.entries()) {
      yield* projections.apply(runEvent(`seed:${tid}:run:${index}`, "run.updated", run));
    }
    for (const [index, scope] of input.scopes.entries()) {
      yield* projections.apply(checkpointScopeCreatedEvent(`seed:${tid}:scope:${index}`, scope));
    }
    for (const [index, checkpoint] of input.checkpoints.entries()) {
      yield* projections.apply(
        checkpointCapturedEvent(`seed:${tid}:checkpoint:${index}`, checkpoint),
      );
    }
  });

function layerProjectionRuntime() {
  const databaseLayer = SqlitePersistence.layerMemory;
  const runtimeLayer = ProviderReplayHarness.layerWithRegistry(
    { name: "checkpoint-diff-query" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { databaseLayer, runEffectWorker: false },
  );
  return Layer.mergeAll(
    databaseLayer,
    runtimeLayer,
    IdAllocator.layer,
    ThreadManagement.layer.pipe(
      Layer.provide(
        Layer.mergeAll(runtimeLayer, CommandReceiptStore.layer, ServerSettings.layerTest({})),
      ),
      Layer.provide(databaseLayer),
    ),
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)));
}

function queryLayer(input: {
  readonly diffCheckpoints?: CheckpointStore.CheckpointStore["Service"]["diffCheckpoints"];
  readonly hasCheckpointRef?: CheckpointStore.CheckpointStore["Service"]["hasCheckpointRef"];
  readonly authoredPaths?: ReadonlySet<string>;
}) {
  const baseLayer = layerProjectionRuntime();
  return Layer.merge(
    baseLayer,
    CheckpointDiffQuery.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          baseLayer,
          checkpointStoreTestLayer({
            diffCheckpoints: input.diffCheckpoints ?? (() => Effect.succeed("diff")),
            ...(input.hasCheckpointRef === undefined
              ? {}
              : { hasCheckpointRef: input.hasCheckpointRef }),
            listAuthoredPaths: () => Effect.succeed(input.authoredPaths ?? null),
          }),
        ),
      ),
    ),
  );
}

function defaultSeed(): SeedCheckpointThreadInput {
  return {
    runs: [
      makeRun(threadId, firstRunId, NOW, { ordinal: 1, status: "completed" }),
      makeRun(threadId, secondRunId, NOW, { ordinal: 2, status: "completed" }),
    ],
    scopes: [
      makeCheckpointScope(threadId, firstScopeId, NOW, { runId: firstRunId }),
      makeCheckpointScope(threadId, secondScopeId, NOW, { runId: secondRunId }),
    ],
    checkpoints: [
      makeCheckpoint(threadId, secondScopeId, 1, NOW, {
        runId: secondRunId,
        appRunOrdinal: 2,
        ref: secondRef,
      }),
    ],
  };
}

it.effect("excludes ready checkpoints from rolled-back runs", () => {
  const seed = defaultSeed();
  return Effect.gen(function* () {
    yield* seedCheckpointThread({
      ...seed,
      runs: seed.runs.map((run) =>
        run.id === secondRunId ? { ...run, status: "rolled_back" as const } : run,
      ),
      checkpoints: [
        makeCheckpoint(threadId, firstScopeId, 1, NOW, {
          runId: firstRunId,
          appRunOrdinal: 1,
          ref: CheckpointRef.make("refs/t3/test/first"),
        }),
        ...seed.checkpoints,
      ],
    });

    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const error = yield* query
      .getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 2 })
      .pipe(Effect.flip);

    assert.instanceOf(error, CheckpointTurnRangeUnavailableError);
    assert.deepEqual(
      {
        requestedTurnCount: error.requestedTurnCount,
        availableTurnCount: error.availableTurnCount,
      },
      { requestedTurnCount: 2, availableTurnCount: 1 },
    );
  }).pipe(Effect.provide(queryLayer({})));
});

function makeStoppedRunSeed(
  status: "interrupted" | "failed",
  stoppedRunCheckpoint: boolean,
): SeedCheckpointThreadInput {
  const thirdRunId = RunId.make("run:checkpoint-diff-v2:3");
  const checkpoint = (ordinalWithinScope: number, runId: RunId | null) =>
    makeCheckpoint(threadId, firstScopeId, ordinalWithinScope, NOW, {
      runId,
      appRunOrdinal: runId === null ? null : ordinalWithinScope,
      ref: CheckpointRef.make(`refs/t3/test/ordinal/${ordinalWithinScope}`),
    });
  return {
    runs: [
      makeRun(threadId, firstRunId, NOW, { ordinal: 1, status: "completed" }),
      makeRun(threadId, secondRunId, NOW, { ordinal: 2, status }),
      makeRun(threadId, thirdRunId, NOW, { ordinal: 3, status: "completed" }),
    ],
    scopes: [
      makeCheckpointScope(threadId, firstScopeId, NOW, { runId: thirdRunId }),
      makeCheckpointScope(threadId, secondScopeId, NOW, { runId: secondRunId, kind: "tool" }),
    ],
    checkpoints: [
      makeCheckpoint(threadId, secondScopeId, 2, NOW, {
        ref: CheckpointRef.make("refs/t3/test/tool/2"),
      }),
      checkpoint(0, null),
      checkpoint(1, firstRunId),
      checkpoint(2, stoppedRunCheckpoint ? secondRunId : null),
      checkpoint(3, thirdRunId),
    ],
  };
}

it.effect.each([
  { status: "interrupted", stoppedRunCheckpoint: false },
  { status: "interrupted", stoppedRunCheckpoint: true },
  { status: "failed", stoppedRunCheckpoint: true },
] as const)(
  "diffs a run with status $status and the turn after it from their checkpoints (captured: $stoppedRunCheckpoint)",
  ({ status, stoppedRunCheckpoint }) => {
    const calls: Array<CheckpointStore.DiffCheckpointsInput> = [];
    const layer = queryLayer({
      diffCheckpoints: (input) =>
        Effect.sync(() => {
          calls.push(input);
          return "diff --git a/file b/file";
        }),
    });

    return Effect.gen(function* () {
      yield* seedCheckpointThread(makeStoppedRunSeed(status, stoppedRunCheckpoint));
      const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
      const result = yield* query.getTurnDiff({ threadId, fromTurnCount: 2, toTurnCount: 3 });

      assert.strictEqual(result.diff, "diff --git a/file b/file");
      yield* query.getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 3 });
      yield* query.getFullThreadDiff({ threadId, toTurnCount: 3 });
      assert.deepEqual(
        calls.map((input) => ({
          from: input.fromCheckpointRef,
          to: input.toCheckpointRef,
        })),
        [
          { from: "refs/t3/test/ordinal/2", to: "refs/t3/test/ordinal/3" },
          { from: "refs/t3/test/ordinal/1", to: "refs/t3/test/ordinal/3" },
          {
            from: yield* CheckpointService.checkpointRefForScopeOrdinal({
              scopeId: firstScopeId,
              ordinalWithinScope: 0,
            }),
            to: "refs/t3/test/ordinal/3",
          },
        ],
      );
      const stoppedTurn = query.getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 2 });
      if (stoppedRunCheckpoint) {
        // The stopped or failed run's own checkpoint makes it a turn with a diff.
        yield* stoppedTurn;
        const stoppedInput = calls.at(-1)!;
        assert.deepEqual(
          { from: stoppedInput.fromCheckpointRef, to: stoppedInput.toCheckpointRef },
          { from: "refs/t3/test/ordinal/1", to: "refs/t3/test/ordinal/2" },
        );
        return;
      }
      const stoppedTurnError = yield* stoppedTurn.pipe(Effect.flip);
      assert.instanceOf(stoppedTurnError, CheckpointRefUnavailableError);
      assert.deepEqual(
        { checkpoint: stoppedTurnError.checkpoint, turnCount: stoppedTurnError.turnCount },
        { checkpoint: "to", turnCount: 2 },
      );
    }).pipe(Effect.provide(layer));
  },
);

function gitLayer() {
  const layerVcsProcess = VcsProcess.layer.pipe(Layer.provide(NodeServices.layer));
  const layerStore = Layer.fresh(CheckpointStore.layer).pipe(
    Layer.provide(Layer.fresh(VcsDriverRegistry.layer).pipe(Layer.provide(layerVcsProcess))),
    Layer.provide(Layer.merge(NodeCrypto.layer, NodeServices.layer)),
  );
  return Layer.mergeAll(layerProjectionRuntime(), layerStore, layerVcsProcess);
}

it.effect("shares the turn and full-thread diff budget across real Git batches", () => {
  const layerTest = gitLayer();

  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const process = yield* VcsProcess.VcsProcess;
    const store = yield* CheckpointStore.CheckpointStore;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-diff-aggregate-" });
    const git = (args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) =>
      process.run({
        operation: "CheckpointDiffQuery.test.git",
        command: "git",
        cwd,
        args,
        ...(env === undefined ? {} : { env }),
      });
    yield* git(["init"]);
    yield* git(["config", "user.email", "test@test.com"]);
    yield* git(["config", "user.name", "Test"]);
    yield* fs.writeFileString(path.join(cwd, "README.md"), "initial\n");
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "initial"]);

    const aggThreadId = ThreadId.make("thread:aggregate-runtime");
    const runId = RunId.make("run:aggregate-runtime");
    const scopeId = CheckpointScopeId.make("scope:aggregate-runtime");
    const fromCheckpointRef = yield* CheckpointService.checkpointRefForScopeOrdinal({
      scopeId,
      ordinalWithinScope: 0,
    });
    const toCheckpointRef = CheckpointRef.make("refs/t3/test/aggregate-after");
    yield* store.captureCheckpoint({ cwd, checkpointRef: fromCheckpointRef });
    // The old commit models files imported by a pull after the baseline was captured.
    yield* fs.writeFileString(path.join(cwd, "upstream.ts"), "imported\n");
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "imported"], {
      ...globalThis.process.env,
      GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
    });
    const ownPaths = Array.from({ length: 1_600 }, (_, index) => `src/module-${index}/file.ts`);
    yield* Effect.forEach(
      ownPaths,
      (file) =>
        Effect.gen(function* () {
          yield* fs.makeDirectory(path.dirname(path.join(cwd, file)), { recursive: true });
          yield* fs.writeFileString(path.join(cwd, file), `${"x".repeat(12_000)}\n`);
        }),
      { concurrency: 16, discard: true },
    );
    yield* store.captureCheckpoint({ cwd, checkpointRef: toCheckpointRef });

    yield* seedCheckpointThread({
      threadId: aggThreadId,
      runs: [makeRun(aggThreadId, runId, NOW, { ordinal: 1, status: "completed" })],
      scopes: [makeCheckpointScope(aggThreadId, scopeId, NOW, { runId, cwd })],
      checkpoints: [
        makeCheckpoint(aggThreadId, scopeId, 1, NOW, {
          runId,
          appRunOrdinal: 1,
          ref: toCheckpointRef,
        }),
      ],
    });

    const patchSizes: number[] = [];
    const query = yield* CheckpointDiffQuery.make.pipe(
      Effect.provideService(CheckpointStore.CheckpointStore, {
        ...store,
        diffCheckpoints: (input) =>
          store.diffCheckpoints(input).pipe(
            Effect.tap((patch) =>
              Effect.sync(() => {
                if (input.format !== "numstat") {
                  patchSizes.push(Buffer.byteLength(patch));
                }
              }),
            ),
          ),
      }),
    );
    const turn = yield* query.getTurnDiff({
      threadId: aggThreadId,
      fromTurnCount: 0,
      toTurnCount: 1,
    });
    const turnPatchSizes = patchSizes.splice(0);
    const fullThread = yield* query.getFullThreadDiff({ threadId: aggThreadId, toTurnCount: 1 });
    assert.isTrue(fullThread.diff === turn.diff);
    assert.isAtMost(Buffer.byteLength(turn.diff), 10_000_000);
    assert.isTrue(turn.diff.endsWith("\n\n[truncated]"));
    assert.include(turn.diff, "src/module-0/file.ts");
    assert.notInclude(turn.diff, "upstream.ts");
    assert.lengthOf(turnPatchSizes, 2);
    assert.deepEqual(patchSizes, turnPatchSizes);
    assert.isBelow(turnPatchSizes[0]!, 10_000_000);
    assert.strictEqual(
      turnPatchSizes.reduce((sum, size) => sum + size, 0),
      10_000_001,
    );
  }).pipe(Effect.provide(layerTest));
});

it.effect("restores a cold private workspace on the first turn or full diff", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const tmp = yield* fs.makeTempDirectoryScoped();
    const home = tmp + "/home";
    const root = home + "/.repos";
    const cwd = root + "/web";
    yield* fs.makeDirectory(cwd, { recursive: true });
    const vcs = yield* VcsProcess.VcsProcess;
    const store = yield* CheckpointStore.CheckpointStore;
    const git = (args: string[]) =>
      vcs.run({ operation: "CheckpointDiffQuery.test.git", command: "git", cwd, args });
    yield* git(["init"]);
    yield* git(["config", "user.email", "test@test.com"]);
    yield* git(["config", "user.name", "Test"]);
    yield* fs.writeFileString(cwd + "/README.md", "old\n");
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "initial"]);
    const from = CheckpointRef.make("refs/t3/test/before");
    yield* store.captureCheckpoint({ cwd, checkpointRef: from });
    yield* fs.writeFileString(cwd + "/README.md", "private edit\n");
    yield* store.captureCheckpoint({ cwd, checkpointRef: secondRef });
    const seed = defaultSeed();
    const scopes = [cwd, "/Users/jakub/.repos/web", tmp + "/sibling/web"].map((path, i) =>
      makeCheckpointScope(threadId, CheckpointScopeId.make("repo-" + i), NOW, {
        kind: "manual",
        cwd: path,
        repositoryPath: path,
        advancesAppRunCount: false,
      }),
    );
    yield* seedCheckpointThread({
      runs: seed.runs,
      scopes: [...seed.scopes.map((scope) => ({ ...scope, cwd: root })), ...scopes],
      checkpoints: [
        ...seed.checkpoints.map((checkpoint) => ({ ...checkpoint, status: "missing" as const })),
        ...scopes.flatMap((scope) => [
          makeCheckpoint(threadId, scope.id, 0, NOW, { ref: from }),
          makeCheckpoint(threadId, scope.id, 1, NOW, { runId: firstRunId, ref: secondRef }),
        ]),
      ],
    });
    const query = yield* CheckpointDiffQuery.make;
    using _active = vi.spyOn(OuterSandbox, "sandboxActive").mockReturnValue(true);
    using _private = vi.spyOn(Control, "ownerHome").mockReturnValue(home);
    const owner = OuterSandbox.scopeOwner(threadId);
    const reply = JSON.stringify({
      id: "a".repeat(32),
      owner,
      image: "check",
      parent: null,
      created: 1,
    });
    using manager = vi.spyOn(Control, "workspaceCommand").mockImplementation((request) => {
      assert.deepEqual(request, { op: "restore", owner });
      return fs.rename(tmp + "/volume", home).pipe(Effect.orDie, Effect.as(reply));
    });
    const input = { threadId, fromTurnCount: 0, toTurnCount: 2 };
    for (const read of [query.getTurnDiff(input), query.getFullThreadDiff(input)]) {
      yield* fs.rename(home, tmp + "/volume");
      const result = yield* read;
      assert.deepEqual(
        result.repositories?.map((repo) => repo.relativePath),
        ["web"],
      );
      assert.include(result.repositories![0]!.diff, "+private edit");
      assert.isUndefined(result.unavailableRepositories);
    }
    manager.mockReturnValue(Effect.succeed(reply));
    {
      const diff = store.diffCheckpoints;
      const failure = new VcsProcessExitError({
        operation: "diff",
        command: "git diff",
        cwd,
        exitCode: 1,
        detail: "patch failed",
      });
      using _patch = vi
        .spyOn(store, "diffCheckpoints")
        .mockImplementation((request) =>
          request.format === "numstat" ? diff(request) : Effect.fail(failure),
        );
      assert.strictEqual(yield* query.getTurnDiff(input).pipe(Effect.flip), failure);
    }
    yield* fs.rename(cwd, root + "/renamed");
    assert.equal(
      (yield* query.getTurnDiff(input).pipe(Effect.flip))._tag,
      "CheckpointRepositoryMissingError",
    );
    if ((yield* HostProcess.Platform) !== "win32") {
      yield* fs.symlink(root + "/renamed", cwd);
      assert.equal(
        (yield* query.getFullThreadDiff(input).pipe(Effect.flip))._tag,
        "CheckpointRepositoryMissingError",
      );
      yield* fs.remove(cwd);
    }
    yield* fs.rename(root + "/renamed", cwd);
    yield* git(["update-ref", secondRef, from]);
    assert.deepEqual((yield* query.getTurnDiff(input)).repositories, []);
    yield* git(["update-ref", "-d", from]);
    const missing = yield* query.getFullThreadDiff(input).pipe(Effect.flip);
    assert.instanceOf(missing, CheckpointRefUnavailableError);
    assert.equal(missing.checkpoint, "from");
    yield* git(["update-ref", from, secondRef]);
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* projections.apply(
      checkpointCapturedEvent(
        "missing-baseline",
        makeCheckpoint(threadId, scopes[0]!.id, 0, NOW, { ref: from, status: "missing" }),
      ),
    );
    const baseline = yield* query.getTurnDiff(input).pipe(Effect.flip);
    assert.instanceOf(baseline, CheckpointRefUnavailableError);
    assert.equal(baseline.checkpoint, "from");
    yield* fs.rename(home, tmp + "/volume");
    assert.instanceOf(
      yield* query.getTurnDiff(input).pipe(Effect.flip),
      Control.WorkspaceUnavailable,
    );
    manager.mockReturnValue(
      Effect.fail(new Control.WorkspaceUnavailable({ message: "Owner missing" })),
    );
    assert.instanceOf(
      yield* query.getFullThreadDiff(input).pipe(Effect.flip),
      Control.WorkspaceUnavailable,
    );
  }).pipe(Effect.provide(gitLayer())),
);

it.effect("keeps the web patch alongside missing private repositories, baselines and refs", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = (yield* fs.makeTempDirectoryScoped()) + "/home";
    const root = home + "/.repos";
    const cwd = (name: string) => root + "/" + name;
    const vcs = yield* VcsProcess.VcsProcess;
    const git = (name: string, ...args: string[]) =>
      vcs.run({ operation: "CheckpointDiffQuery.test.git", command: "git", cwd: cwd(name), args });
    using _active = vi.spyOn(OuterSandbox, "sandboxActive").mockReturnValue(true);
    using _private = vi.spyOn(Control, "ownerHome").mockReturnValue(home);
    using _manager = vi
      .spyOn(Control, "workspaceCommand")
      .mockImplementation(({ owner }) =>
        Effect.succeed(
          JSON.stringify({ id: "a".repeat(32), owner, image: "check", parent: null, created: 1 }),
        ),
      );
    const service = yield* CheckpointService.CheckpointServiceV2;
    const thread = { projectId: ProjectId.make("station"), worktreePath: null };
    const rootScope = makeCheckpointScope(threadId, secondScopeId, NOW, {
      runId: secondRunId,
      cwd: root,
    });
    const existing = ["web", "api", "docs"];
    for (const name of existing) {
      yield* fs.makeDirectory(cwd(name), { recursive: true });
      yield* git(name, "init");
      yield* fs.writeFileString(cwd(name) + "/README.md", "old\n");
    }
    yield* service.captureBaseline({ scope: rootScope, ordinalWithinScope: 1, thread });
    for (const name of ["fresh", "committed"]) {
      yield* fs.makeDirectory(cwd(name));
      yield* git(name, "init");
    }
    const scopes = yield* service.repositoryScopes({ ...thread, rootScope });
    const checkpoints: OrchestrationV2Checkpoint[] = [];
    for (const scope of scopes) {
      yield* fs.writeFileString(scope.cwd + "/README.md", scope.label + " edit\n");
      if (scope.label === "committed") {
        yield* git("committed", "add", ".");
        yield* git(
          "committed",
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@test.com",
          "commit",
          "-m",
          "first",
        );
      }
      const { baseline, checkpoint } = Option.getOrThrow(
        yield* service.captureRepository({
          scope,
          runId: secondRunId,
          nodeId: rootScope.nodeId,
          ordinalWithinScope: 2,
          capturedAt: NOW,
          baselineCapturedAt: NOW,
          baselineRecorded: false,
        }),
      );
      assert.equal(checkpoint.status, "ready");
      assert.equal(baseline?.status, existing.includes(scope.label!) ? "ready" : "missing");
      checkpoints.push(baseline!, checkpoint);
      if (scope.label === "docs") yield* git("docs", "update-ref", "-d", checkpoint.ref);
    }
    const seed = defaultSeed();
    yield* seedCheckpointThread({
      runs: seed.runs,
      scopes: [rootScope, ...scopes],
      checkpoints: [
        ...seed.checkpoints.map((checkpoint) => ({ ...checkpoint, status: "missing" as const })),
        ...checkpoints,
      ],
    });
    yield* fs.rename(cwd("api"), cwd("moved"));
    const query = yield* CheckpointDiffQuery.make;
    const input = { threadId, fromTurnCount: 1, toTurnCount: 2 };
    for (const read of [query.getTurnDiff(input), query.getFullThreadDiff(input)]) {
      const result = yield* read;
      assert.deepEqual(
        result.repositories?.map((repo) => repo.name),
        ["web"],
      );
      assert.include(result.repositories![0]!.diff, "+web edit");
      assert.sameDeepMembers(
        [...(result.unavailableRepositories ?? [])],
        [
          { name: "api", reason: "repository-missing" },
          { name: "fresh", reason: "baseline-missing" },
          { name: "committed", reason: "baseline-missing" },
          { name: "docs", reason: "checkpoint-missing" },
        ],
      );
    }
    const web = scopes.find((scope) => scope.label === "web")!;
    const [before, after] = checkpoints.filter((checkpoint) => checkpoint.scopeId === web.id);
    yield* git("web", "update-ref", after!.ref, before!.ref);
    const unchanged = yield* query.getTurnDiff(input);
    assert.deepEqual(unchanged.repositories, []);
    assert.lengthOf(unchanged.unavailableRepositories!, 4);
  }).pipe(
    Effect.provide(
      CheckpointService.layer.pipe(
        Layer.provide(workspaceFoldersTestLayer()),
        Layer.provideMerge(gitLayer()),
      ),
    ),
  ),
);

it.effect("shares only in-flight restores of the same owner and never a run assignment", () =>
  Effect.gen(function* () {
    using _active = vi.spyOn(OuterSandbox, "sandboxActive").mockReturnValue(true);
    const started = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    const owner = OuterSandbox.scopeOwner(threadId);
    const row = (key: string) =>
      JSON.stringify({ owner: key, id: "a".repeat(32), image: "check", parent: null, created: 1 });
    using manager = vi
      .spyOn(Control, "workspaceCommand")
      .mockImplementation((request) =>
        request.op === "restore" && request.owner === owner
          ? Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(finish)),
              Effect.as(row(owner)),
            )
          : Effect.succeed(row(request.owner!)),
      );
    const first = yield* restoreWorkspace(threadId).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Deferred.await(started);
    const second = yield* restoreWorkspace(threadId).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    const path = Control.ownerHome(owner) + "/.repos/web";
    const pathRead = yield* restoreWorkspacePath(path, threadId).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    assert.instanceOf(
      yield* restoreWorkspacePath(path, "other").pipe(Effect.flip),
      Control.WorkspaceUnavailable,
    );
    const other = yield* restoreWorkspace("other");
    assert.equal(other.owner, OuterSandbox.scopeOwner("other"));
    yield* prepareWorkspace(threadId, undefined, undefined, firstRunId);
    yield* prepareWorkspace(threadId, undefined, undefined, secondRunId);
    yield* Deferred.succeed(finish, undefined);
    yield* Fiber.join(pathRead);
    assert.deepEqual(yield* Fiber.join(first), yield* Fiber.join(second));
    assert.deepEqual(
      manager.mock.calls.map(([request]) => request),
      [
        { op: "restore", owner },
        { op: "restore", owner: other.owner },
        { op: "prepare", owner, revision: OuterSandbox.scopeOwner(firstRunId) },
        { op: "prepare", owner, revision: OuterSandbox.scopeOwner(secondRunId) },
      ],
    );
    for (const invalid of ["{}", row(other.owner)]) {
      manager.mockReturnValueOnce(Effect.succeed(invalid));
      assert.instanceOf(
        yield* restoreWorkspace(threadId).pipe(Effect.flip),
        Control.WorkspaceUnavailable,
      );
    }
    assert.equal((yield* restoreWorkspace(threadId)).owner, owner);
  }),
);

it.effect("adds a patch for each tracked repository that changed in the range", () => {
  const seed = defaultSeed();
  const thirdRunId = RunId.make("run:checkpoint-diff-v2:3");
  const repository = (
    name: string,
    cwd: string,
    entries: ReadonlyArray<readonly [ordinal: number, runId: RunId | null]>,
  ) => {
    const id = CheckpointScopeId.make(`scope:checkpoint-diff-v2:${name}`);
    return {
      scope: makeCheckpointScope(threadId, id, NOW, {
        runId: firstRunId,
        kind: "manual",
        advancesAppRunCount: false,
        cwd,
        label: name,
        repositoryPath: cwd,
      }),
      checkpoints: entries.map(([ordinalWithinScope, runId]) =>
        makeCheckpoint(threadId, id, ordinalWithinScope, NOW, {
          runId,
          ref: CheckpointRef.make(`refs/t3/test/${name}/${ordinalWithinScope}`),
        }),
      ),
    };
  };
  const sibling = repository("shared", "/work/shared", [
    [1, null],
    [2, secondRunId],
  ]);
  // Changed in turns 1 and 3; ordinal 2 is turn 3's baseline and must not extend earlier ranges.
  const earlier = repository("earlier", "/work/earlier", [
    [0, null],
    [1, firstRunId],
    [2, null],
    [3, thirdRunId],
  ]);
  const spaced = repository("spaced", "/work/repo ", [
    [0, null],
    [1, firstRunId],
  ]);
  // Nothing before the range's end, so there is no patch to make.
  const nested = repository("ui", "/work/app/packages/ui", [[2, secondRunId]]);
  // Became a repository after the range, so the thread's own patch still covers its folder.
  const later = repository("later", "/work/app/packages/later", [
    [2, null],
    [3, thirdRunId],
  ]);
  const calls: Array<CheckpointStore.DiffCheckpointsInput> = [];
  const layer = queryLayer({
    diffCheckpoints: (input) =>
      Effect.sync(() => {
        calls.push(input);
        return input.format === "numstat"
          ? "1\t0\tfile.ts\0"
          : `patch of ${input.cwd} (${input.fromCheckpointRef}..${input.toCheckpointRef})`;
      }),
  });

  return Effect.gen(function* () {
    yield* seedCheckpointThread({
      runs: [...seed.runs, makeRun(threadId, thirdRunId, NOW, { ordinal: 3, status: "completed" })],
      scopes: [
        ...seed.scopes.map((scope) => ({ ...scope, cwd: "/work/app" })),
        sibling.scope,
        earlier.scope,
        spaced.scope,
        nested.scope,
        later.scope,
      ],
      checkpoints: [
        makeCheckpoint(threadId, firstScopeId, 1, NOW, {
          runId: firstRunId,
          appRunOrdinal: 1,
          ref: CheckpointRef.make("refs/t3/test/first"),
        }),
        ...seed.checkpoints,
        ...sibling.checkpoints,
        ...earlier.checkpoints,
        ...spaced.checkpoints,
        ...nested.checkpoints,
        ...later.checkpoints,
      ],
    });

    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* decodeTurnDiffResult(
      yield* query.getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 2 }),
    );
    assert.deepEqual(result.repositories, [
      {
        name: "earlier",
        repositoryPath: "/work/earlier",
        relativePath: "../earlier",
        diff: "patch of /work/earlier (refs/t3/test/earlier/0..refs/t3/test/earlier/1)",
      },
      {
        name: "shared",
        repositoryPath: "/work/shared",
        relativePath: "../shared",
        diff: "patch of /work/shared (refs/t3/test/shared/1..refs/t3/test/shared/2)",
      },
      {
        name: "spaced",
        repositoryPath: "/work/repo ",
        relativePath: "../repo ",
        diff: "patch of /work/repo  (refs/t3/test/spaced/0..refs/t3/test/spaced/1)",
      },
    ]);
    // The thread's own patch leaves the folder of the repository inside it alone.
    const threadBaseline = yield* CheckpointService.checkpointRefForScopeOrdinal({
      scopeId: firstScopeId,
      ordinalWithinScope: 0,
    });
    assert.strictEqual(result.diff, `patch of /work/app (${threadBaseline}..${secondRef})`);
    assert.deepEqual(calls.find((input) => input.cwd === "/work/app")?.excludePaths, [
      "packages/ui",
    ]);
    const turnTwo = yield* query.getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 2 });
    assert.deepEqual(
      turnTwo.repositories?.map((entry) => entry.name),
      ["shared"],
    );
  }).pipe(Effect.provide(layer));
});

const OWN_PATCH = "diff --git a/own.ts b/own.ts\n";
const MARKER = "\n\n[truncated]";

it.effect.each([
  {
    name: "the thread patch was cut",
    threadBytes: 10_000_005,
    repositories: { first: "own" },
    threadDiffBytes: 10_000_000,
    threadDiffMarked: true,
    expected: [],
    repositoryCalls: [],
  },
  {
    name: "the thread patch fits exactly",
    threadBytes: 10_000_000,
    repositories: { first: "own", second: "own" },
    threadDiffBytes: 10_000_000 + MARKER.length,
    threadDiffMarked: true,
    expected: [],
    repositoryCalls: ["first numstat", "second numstat", "first numstat"],
  },
  {
    name: "the only repository left holds nothing but a pull",
    threadBytes: 10_000_000,
    repositories: { first: "imported" },
    threadDiffBytes: 10_000_000,
    threadDiffMarked: false,
    expected: [],
    repositoryCalls: ["first numstat", "first numstat"],
  },
  {
    name: "an earlier repository used the rest",
    threadBytes: 10_000_000 - OWN_PATCH.length,
    repositories: { first: "own", second: "own" },
    threadDiffBytes: 10_000_000 - OWN_PATCH.length,
    threadDiffMarked: false,
    expected: [{ name: "first", diff: `${OWN_PATCH}${MARKER}` }],
    repositoryCalls: [
      "first numstat",
      "second numstat",
      "first numstat",
      "first patch",
      "second numstat",
    ],
  },
] as const)("reads no repository patch once the diff budget is spent: $name", (testCase) => {
  const seed = defaultSeed();
  const header = "diff --git a/file.ts b/file.ts\n";
  const threadPatch = header + "x".repeat(testCase.threadBytes - header.length);
  const tracked = Object.entries(testCase.repositories).map(([name, kind]) => {
    const id = CheckpointScopeId.make(`scope:checkpoint-diff-v2:${name}`);
    const cwd = `/work/${name}`;
    return {
      name,
      kind,
      cwd,
      scope: makeCheckpointScope(threadId, id, NOW, {
        runId: firstRunId,
        kind: "manual",
        advancesAppRunCount: false,
        cwd,
        label: name,
        repositoryPath: cwd,
      }),
      checkpoints: [null, firstRunId].map((runId, ordinalWithinScope) =>
        makeCheckpoint(threadId, id, ordinalWithinScope, NOW, {
          runId,
          ref: CheckpointRef.make(`refs/t3/test/${name}/${ordinalWithinScope}`),
        }),
      ),
    };
  });
  const repositoryCalls: string[] = [];
  const layer = queryLayer({
    authoredPaths: new Set(["file.ts", "own.ts"]),
    diffCheckpoints: (input) =>
      Effect.sync(() => {
        const repository = tracked.find((entry) => entry.cwd === input.cwd);
        const format = input.format === "numstat" ? "numstat" : "patch";
        if (repository !== undefined) repositoryCalls.push(`${repository.name} ${format}`);
        if (format === "numstat") {
          const file = repository === undefined ? "file.ts" : `${repository.kind}.ts`;
          return `1\t0\t${file === "imported.ts" ? "upstream.ts" : file}\0`;
        }
        const patch = repository === undefined ? threadPatch : OWN_PATCH;
        return patch.slice(0, input.maxOutputBytes);
      }),
  });

  return Effect.gen(function* () {
    yield* seedCheckpointThread({
      ...seed,
      scopes: [
        ...seed.scopes.map((scope) => ({ ...scope, cwd: "/work/app" })),
        ...tracked.map((entry) => entry.scope),
      ],
      checkpoints: [
        makeCheckpoint(threadId, firstScopeId, 1, NOW, {
          runId: firstRunId,
          appRunOrdinal: 1,
          ref: CheckpointRef.make("refs/t3/test/first"),
        }),
        ...seed.checkpoints,
        ...tracked.flatMap((entry) => entry.checkpoints),
      ],
    });

    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* query.getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 2 });

    assert.strictEqual(result.diff.length, testCase.threadDiffBytes);
    assert.strictEqual(result.diff.endsWith(MARKER), testCase.threadDiffMarked);
    assert.deepEqual(
      result.repositories?.map(({ name, diff }) => ({ name, diff })),
      [...testCase.expected],
    );
    assert.deepEqual(repositoryCalls, [...testCase.repositoryCalls]);
  }).pipe(Effect.provide(layer));
});

it.effect("answers a turn in a folder that is not a repository with an empty patch", () => {
  const seed = defaultSeed();
  return Effect.gen(function* () {
    yield* seedCheckpointThread({
      ...seed,
      checkpoints: seed.checkpoints.map((checkpoint) => ({
        ...checkpoint,
        status: "missing" as const,
      })),
    });

    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* query.getFullThreadDiff({ threadId, toTurnCount: 2 });
    assert.strictEqual(result.diff, "");
    assert.isUndefined(result.repositories);
  }).pipe(Effect.provide(queryLayer({})));
});

it.effect("resolves the thread baseline after a second root run replaces scope ownership", () => {
  const ownerThreadId = ThreadId.make("thread:audit-root-scope");
  const run1 = RunId.make("run:audit-root-scope:1");
  const run2 = RunId.make("run:audit-root-scope:2");
  const node1 = NodeId.make("node:audit-root-scope:1");
  const node2 = NodeId.make("node:audit-root-scope:2");
  const providerThreadId = ProviderThreadId.make("provider-thread:audit-root-scope");
  const calls: Array<CheckpointStore.DiffCheckpointsInput> = [];

  return Effect.gen(function* () {
    const ids = yield* IdAllocator.IdAllocatorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const scopeId = yield* ids.allocate.checkpointScope({ threadId: ownerThreadId, name: "root" });
    const refs = [
      yield* CheckpointService.checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 0 }),
      yield* CheckpointService.checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 1 }),
      yield* CheckpointService.checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 2 }),
    ];
    const cp0 = CheckpointId.make("checkpoint:audit-root-scope:0");
    const cp1 = CheckpointId.make("checkpoint:audit-root-scope:1");
    const cp2 = CheckpointId.make("checkpoint:audit-root-scope:2");

    yield* seedCheckpointThread({
      threadId: ownerThreadId,
      runs: [
        makeRun(ownerThreadId, run1, NOW, {
          ordinal: 1,
          providerThreadId,
          rootNodeId: node1,
          checkpointId: cp1,
        }),
        makeRun(ownerThreadId, run2, NOW, {
          ordinal: 2,
          providerThreadId,
          rootNodeId: node2,
          checkpointId: cp2,
        }),
      ],
      scopes: [
        makeCheckpointScope(ownerThreadId, scopeId, NOW, {
          runId: run1,
          nodeId: node1,
          providerThreadId,
          cwd: "/repo",
        }),
        makeCheckpointScope(ownerThreadId, scopeId, NOW, {
          runId: run2,
          nodeId: node2,
          providerThreadId,
          cwd: "/prepared-repo",
        }),
      ],
      checkpoints: [
        makeCheckpoint(ownerThreadId, scopeId, 0, NOW, { id: cp0, nodeId: node1, ref: refs[0]! }),
        makeCheckpoint(ownerThreadId, scopeId, 1, NOW, {
          id: cp1,
          runId: run1,
          nodeId: node1,
          parentCheckpointId: cp0,
          appRunOrdinal: 1,
          ref: refs[1]!,
        }),
        makeCheckpoint(ownerThreadId, scopeId, 2, NOW, {
          id: cp2,
          runId: run2,
          nodeId: node2,
          parentCheckpointId: cp1,
          appRunOrdinal: 2,
          ref: refs[2]!,
        }),
      ],
    });

    const context = yield* projections.getCheckpointContext(ownerThreadId);
    assert.deepEqual(
      context.checkpoints.map((checkpoint) => checkpoint.appRunOrdinal),
      [null, 1, 2],
    );
    assert.equal(context.checkpointScopes.length, 1);
    assert.equal(context.checkpointScopes[0]?.runId, run2);

    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* query.getFullThreadDiff({ threadId: ownerThreadId, toTurnCount: 2 });
    assert.equal(result.diff, "two-run diff");
    assert.deepEqual(
      calls.map((input) => ({
        cwd: input.cwd,
        from: input.fromCheckpointRef,
        to: input.toCheckpointRef,
      })),
      [{ cwd: "/prepared-repo", from: refs[0], to: refs[2] }],
    );
  }).pipe(
    Effect.provide(
      queryLayer({
        diffCheckpoints: (input) =>
          Effect.sync(() => {
            calls.push(input);
            return "two-run diff";
          }),
      }),
    ),
  );
});

it.effect(
  "opens a turn diff from its materialized predecessor when the previous turn row is not ready",
  () => {
    const firstRef = CheckpointRef.make("refs/t3/test/ordinal/1");
    const nextRef = CheckpointRef.make("refs/t3/test/ordinal/2");
    const calls: Array<CheckpointStore.DiffCheckpointsInput> = [];
    const availableRefs = new Set<CheckpointRef>([firstRef]);

    return Effect.gen(function* () {
      yield* seedCheckpointThread({
        runs: [
          makeRun(threadId, firstRunId, NOW, { ordinal: 1, status: "completed" }),
          makeRun(threadId, secondRunId, NOW, { ordinal: 2, status: "completed" }),
        ],
        scopes: [makeCheckpointScope(threadId, firstScopeId, NOW, { runId: secondRunId })],
        checkpoints: [
          makeCheckpoint(threadId, firstScopeId, 1, NOW, {
            runId: firstRunId,
            appRunOrdinal: 1,
            status: "missing",
            ref: firstRef,
          }),
          makeCheckpoint(threadId, firstScopeId, 2, NOW, {
            runId: secondRunId,
            appRunOrdinal: 2,
            status: "ready",
            ref: nextRef,
          }),
        ],
      });

      const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
      const fromParent = yield* query.getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 2 });
      assert.strictEqual(fromParent.diff, "recovered diff");
      assert.deepEqual(
        calls.map((input) => ({ from: input.fromCheckpointRef, to: input.toCheckpointRef })),
        [{ from: firstRef, to: nextRef }],
      );

      availableRefs.delete(firstRef);
      const error = yield* query
        .getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 2 })
        .pipe(Effect.flip);
      assert.instanceOf(error, CheckpointRefUnavailableError);
      assert.deepEqual(
        { checkpoint: error.checkpoint, turnCount: error.turnCount },
        { checkpoint: "from", turnCount: 1 },
      );
    }).pipe(
      Effect.provide(
        queryLayer({
          hasCheckpointRef: ({ checkpointRef }) => Effect.succeed(availableRefs.has(checkpointRef)),
          diffCheckpoints: (input) =>
            Effect.sync(() => {
              calls.push(input);
              return "recovered diff";
            }),
        }),
      ),
    );
  },
);

it.effect("resolves full-thread and multi-turn diffs after initializing Git mid-thread", () => {
  const thirdRunId = RunId.make("run:checkpoint-diff-v2:3");
  const firstRef = CheckpointRef.make("refs/t3/test/ordinal/1");
  const secondRef = CheckpointRef.make("refs/t3/test/ordinal/2");
  const thirdRef = CheckpointRef.make("refs/t3/test/ordinal/3");
  const calls: Array<{ readonly from: CheckpointRef; readonly to: CheckpointRef }> = [];
  const availableRefs = new Set<CheckpointRef>([firstRef, secondRef, thirdRef]);

  return Effect.gen(function* () {
    const baselineRef = yield* CheckpointService.checkpointRefForScopeOrdinal({
      scopeId: firstScopeId,
      ordinalWithinScope: 0,
    });
    yield* seedCheckpointThread({
      runs: [
        makeRun(threadId, firstRunId, NOW, { ordinal: 1, status: "completed" }),
        makeRun(threadId, secondRunId, NOW, { ordinal: 2, status: "completed" }),
        makeRun(threadId, thirdRunId, NOW, { ordinal: 3, status: "completed" }),
      ],
      scopes: [makeCheckpointScope(threadId, firstScopeId, NOW, { runId: thirdRunId })],
      checkpoints: [
        makeCheckpoint(threadId, firstScopeId, 0, NOW, { status: "missing", ref: baselineRef }),
        makeCheckpoint(threadId, firstScopeId, 1, NOW, {
          runId: firstRunId,
          appRunOrdinal: 1,
          status: "missing",
          ref: firstRef,
        }),
        makeCheckpoint(threadId, firstScopeId, 2, NOW, {
          runId: secondRunId,
          appRunOrdinal: 2,
          ref: secondRef,
        }),
        makeCheckpoint(threadId, firstScopeId, 3, NOW, {
          runId: thirdRunId,
          appRunOrdinal: 3,
          ref: thirdRef,
        }),
      ],
    });

    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    yield* query.getFullThreadDiff({ threadId, toTurnCount: 3 });
    yield* query.getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 3 });
    assert.deepEqual(calls, [
      { from: firstRef, to: thirdRef },
      { from: firstRef, to: thirdRef },
    ]);

    availableRefs.delete(firstRef);
    const multiTurnError = yield* query
      .getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 3 })
      .pipe(Effect.flip);
    assert.instanceOf(multiTurnError, CheckpointRefUnavailableError);
    assert.deepEqual(
      { checkpoint: multiTurnError.checkpoint, turnCount: multiTurnError.turnCount },
      { checkpoint: "from", turnCount: 1 },
    );
    const fullToTwoError = yield* query
      .getFullThreadDiff({ threadId, toTurnCount: 2 })
      .pipe(Effect.flip);
    assert.instanceOf(fullToTwoError, CheckpointRefUnavailableError);
    assert.deepEqual(
      { checkpoint: fullToTwoError.checkpoint, turnCount: fullToTwoError.turnCount },
      { checkpoint: "from", turnCount: 0 },
    );
    yield* query.getFullThreadDiff({ threadId, toTurnCount: 3 });
    assert.deepEqual(calls.at(-1), { from: secondRef, to: thirdRef });

    availableRefs.add(baselineRef);
    yield* query.getFullThreadDiff({ threadId, toTurnCount: 3 });
    assert.deepEqual(calls.at(-1), { from: baselineRef, to: thirdRef });
  }).pipe(
    Effect.provide(
      queryLayer({
        hasCheckpointRef: ({ checkpointRef }) => Effect.succeed(availableRefs.has(checkpointRef)),
        diffCheckpoints: (input) =>
          Effect.sync(() => {
            calls.push({ from: input.fromCheckpointRef, to: input.toCheckpointRef });
            return "recovered diff";
          }),
      }),
    ),
  );
});
