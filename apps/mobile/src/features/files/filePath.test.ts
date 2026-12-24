import { describe, expect, it } from "vite-plus/test";

import {
  fileRoutePathSegments,
  resolveFileLinkPath,
  resolveMarkdownFileLinkPath,
  resolveSessionFiles,
  resolveWorkspaceFilePath,
  resolveWorkspaceRelativeFilePath,
} from "./filePath";

describe("resolveFileLinkPath", () => {
  it.each([
    ["/home/maria/project", "~/.agents/AGENTS.md", "/home/maria/.agents/AGENTS.md"],
    ["C:\\Users\\maria\\project", "~\\.agents\\AGENTS.md", "C:\\Users\\maria\\.agents\\AGENTS.md"],
  ])("expands a home link from %s", (cwd, path, expected) => {
    expect(resolveFileLinkPath(cwd, path)).toBe(expected);
    expect(fileRoutePathSegments(expected).join("/")).toBe(expected);
  });

  it("resolves a ../ link above the workspace root like web, but not above /", () => {
    expect(resolveFileLinkPath("/repo/apps/web", "../../packages/shared/src/x.ts")).toBe(
      "/repo/packages/shared/src/x.ts",
    );
    expect(resolveFileLinkPath("/repo/apps/web", "../../../../x.ts")).toBeNull();
  });
});

describe("resolveMarkdownFileLinkPath", () => {
  it("collapses ../ in a link relative to the markdown file's folder", () => {
    expect(resolveMarkdownFileLinkPath("/repo", "/repo/docs/internals", "../operations/a.md")).toBe(
      "/repo/docs/operations/a.md",
    );
  });

  it("keeps an absolute link's ../ for the filesystem to resolve", () => {
    expect(
      resolveMarkdownFileLinkPath("/repo", "/repo/docs", "/tmp/artifacts/link/../only.txt"),
    ).toBe("/tmp/artifacts/link/../only.txt");
  });
});

describe("resolveWorkspaceRelativeFilePath", () => {
  it("converts absolute paths inside the workspace", () => {
    expect(
      resolveWorkspaceRelativeFilePath("/Users/julius/repo", "/Users/julius/repo/src/main.ts"),
    ).toBe("src/main.ts");
    expect(resolveWorkspaceRelativeFilePath("C:\\repo", "c:\\repo\\src\\main.ts")).toBe(
      "src/main.ts",
    );
  });

  it("rejects paths outside the workspace", () => {
    expect(resolveWorkspaceRelativeFilePath("/repo", "/other/main.ts")).toBeNull();
    expect(resolveWorkspaceRelativeFilePath("/repo", "../other/main.ts")).toBeNull();
    expect(resolveWorkspaceRelativeFilePath("/repo", "/repo/../outside.txt")).toBeNull();
    expect(resolveWorkspaceRelativeFilePath(null, "/repo/main.ts")).toBeNull();
  });
});

describe("thread file previews", () => {
  const config = { sessionWorkspaces: true, homeDirectory: "/home/user" };
  const cwd = "/home/user/repo";

  it("uses the current session for tree entries and absolute links", () => {
    const first = resolveSessionFiles(cwd, "page.html", config, "/one/home");
    expect(resolveWorkspaceFilePath(first.cwd!, first.relativePath!)).toBe(
      "/one/home/repo/page.html",
    );
    const next = resolveSessionFiles(cwd, "/home/user/image.png", config, "/two/home");
    expect(next.cwd).toBe("/two/home/repo");
    expect(next.relativePath).toBe("/two/home/image.png");
    expect(resolveSessionFiles(cwd, next.relativePath, config, "/two/home")).toEqual(next);
    expect(
      resolveSessionFiles(cwd, next.relativePath, config, "/one/home").relativePath,
    ).toBeNull();
  });

  it("blocks reads until the session is known and rejects paths outside it", () => {
    expect(resolveSessionFiles(cwd, "x", null, null).cwd).toBeNull();
    expect(resolveSessionFiles(cwd, "x", config, null).cwd).toBeNull();
    expect(resolveSessionFiles(cwd, "/home/user2/x", config, "/one/home").relativePath).toBeNull();
    expect(resolveSessionFiles(cwd, "../../x", config, "/one/home").relativePath).toBeNull();
  });

  it("keeps ordinary server paths and workspace grants", () => {
    expect(resolveSessionFiles("/repo", "/tmp/image.png", {}, null)).toEqual({
      cwd: "/repo",
      relativePath: "/tmp/image.png",
      privateHome: false,
    });
  });
});
