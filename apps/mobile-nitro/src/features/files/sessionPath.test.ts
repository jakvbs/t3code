import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it } from "vite-plus/test";

import { sessionPath } from "./sessionPath.ts";

it("maps workspace roots and file links only into the current session home", () => {
  const config = { sessionWorkspaces: true, homeDirectory: "/home/user" };
  const home = AsyncResult.success("/sessions/a/home");
  expect(sessionPath(config, home, "/home/user/repo")).toBe("/sessions/a/home/repo");
  expect(sessionPath(config, home, "/home/user/a.txt", true)).toBe("/sessions/a/home/a.txt");
  expect(sessionPath(config, home, "/sessions/a/home/a.txt", true)).toBe("/sessions/a/home/a.txt");
  expect(sessionPath(config, home, "src/a.txt", true)).toBe("src/a.txt");
  expect(sessionPath(config, home, "/home/user2/a.txt", true)).toBeNull();
  expect(sessionPath(config, home, "/sessions/b/home/a.txt", true)).toBeNull();
  expect(sessionPath(config, home, "/home/user/../a.txt", true)).toBeNull();
  expect(sessionPath(config, AsyncResult.waiting(home), "/home/user/repo")).toBeNull();
  expect(sessionPath(config, AsyncResult.success(null), "/home/user/repo")).toBeNull();
  expect(sessionPath(null, null, "/home/user/repo")).toBeNull();
  expect(sessionPath({}, null, "/other/repo")).toBe("/other/repo");
});
