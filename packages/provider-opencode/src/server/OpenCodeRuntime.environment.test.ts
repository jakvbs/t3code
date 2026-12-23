import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AgentScope } from "@t3tools/shared/AgentScope";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import * as OpenCodeServerLedger from "./OpenCodeServerLedger.ts";

describe("resolveOpenCodeServerPassword", () => {
  it("does not send an inherited local password to an external server", () => {
    expect(
      OpenCodeRuntime.resolveOpenCodeServerPassword(
        { external: true, environment: { OPENCODE_SERVER_PASSWORD: "local-secret" } },
        { OPENCODE_SERVER_PASSWORD: "inherited-secret" },
      ),
    ).toBeUndefined();
  });
});

describe("startOpenCodeServerProcess", () => {
  it.effect("verifies the scoped server at its forwarded address with a generated password", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-password-" });
      const binaryPath = path.join(tempDir, "opencode");
      const receivedPath = path.join(tempDir, "received");
      yield* fs.writeFileString(
        binaryPath,
        [
          "#!/bin/sh",
          `printf %s "$OPENCODE_SERVER_PASSWORD" > "${receivedPath}"`,
          'echo "opencode server listening on http://127.0.0.1:4096"',
          "",
        ].join("\n"),
      );
      yield* fs.chmod(binaryPath, 0o755);

      const scope = yield* AgentScope;
      const server = yield* OpenCodeRuntime.OpenCodeRuntime.pipe(
        Effect.flatMap((runtime) =>
          runtime.startOpenCodeServerProcess({
            binaryPath,
            directory: tempDir,
            port: 4096,
            environment: { PATH: process.env.PATH, OPENCODE_SERVER_PASSWORD: "" },
            verify: (url) => {
              expect(url).toBe("http://127.0.0.1:49153");
              return Effect.succeed("1.0.0");
            },
          }),
        ),
        Effect.provide(
          OpenCodeRuntime.layer.pipe(
            Layer.provide(
              Layer.succeed(AgentScope, {
                ...scope,
                wrap: ({ command, args }) =>
                  Effect.succeed({
                    command,
                    args,
                    forwardPort: (port) => Effect.succeed(port === 4096 ? 49153 : undefined),
                  }),
              }),
            ),
            Layer.provide(
              Layer.succeed(
                OpenCodeServerLedger.OpenCodeServerLedger,
                OpenCodeServerLedger.OpenCodeServerLedger.of({
                  track: () => Effect.succeed(Effect.void),
                }),
              ),
            ),
          ),
        ),
      );

      expect(server.url).toBe("http://127.0.0.1:49153");
      expect(server.serverPassword).toMatch(/^[\w-]{43}$/);
      expect(yield* fs.readFileString(receivedPath)).toBe(server.serverPassword);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
