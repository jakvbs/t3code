import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { archive, repositories } from "../repositories.mjs";

NodeTest.test("only complete top-level checkouts appear in the read-only catalog", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-catalog-"));
  try {
    NodeFS.mkdirSync(NodePath.join(root, "first", ".git"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(root, "other"));
    NodeFS.symlinkSync("first", NodePath.join(root, "alias"));
    NodeFS.symlinkSync("../first/.git", NodePath.join(root, "other", ".git"));
    NodeAssert.deepEqual(repositories(root), []);
    NodeFS.writeFileSync(NodePath.join(root, "first", ".git", "HEAD"), "ref: refs/heads/main\n");
    NodeAssert.deepEqual(repositories(root), ["first"]);
    for (const name of ["alias", "../first", "/first", "other", "."]) {
      NodeAssert.throws(() => archive(root, name), /Unknown repository/);
    }
  } finally {
    NodeFS.rmSync(root, { force: true, recursive: true });
  }
});

NodeTest.test(
  "Mac transfer includes dirty files while excluding local configuration, keys and hooks",
  // oxlint-disable-next-line t3code/no-global-process-runtime -- This test exercises the Mac-only BSD tar shipped with the standalone bridge.
  { skip: NodeOS.platform() !== "darwin" },
  async () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-import-"));
    try {
      const included = [".git/HEAD", ".git/refs/heads/main", "new/dirty.ts"];
      const skipped = [
        ".env",
        "new/.env.local",
        "new/example.key",
        ".ssh/id_ed25519",
        "node_modules/private.js",
        ".git/config",
        ".git/hooks/pre-commit",
        ".git/logs/HEAD",
      ];
      for (const name of [...included, ...skipped]) {
        const path = NodePath.join(root, "sample", name);
        NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
        NodeFS.writeFileSync(path, "fixture");
      }
      const child = archive(root, "sample");
      const chunks = [];
      child.stdout.on("data", (chunk) => chunks.push(chunk));
      const [code] = await NodeEvents.once(child, "close");
      NodeAssert.equal(code, 0);
      const entries = NodeChildProcess.execFileSync("/usr/bin/tar", ["-tf", "-"], {
        input: Buffer.concat(chunks),
        encoding: "utf8",
      }).split("\n");
      for (const path of included) NodeAssert.ok(entries.includes("sample/" + path), path);
      for (const path of skipped) NodeAssert.ok(!entries.includes("sample/" + path), path);
    } finally {
      NodeFS.rmSync(root, { force: true, recursive: true });
    }
  },
);
