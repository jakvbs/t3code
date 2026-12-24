import { AuthOrchestrationOperateScope, type AuthEnvironmentScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { EditorId } from "@t3tools/contracts/editor";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { toastManager } from "./ui/toast";
import { useRightPanelStore } from "../rightPanelStore";

const state = vi.hoisted(() => ({
  allowed: true,
  listeners: new Set<() => void>(),
  openEditor: vi.fn(),
  link: vi.fn(),
  unlink: vi.fn(),
  search: vi.fn(),
  choose: vi.fn(),
  openFile: vi.fn(),
  openExternal: vi.fn(),
  copy: vi.fn(),
  download: vi.fn(),
  pullRequests: [] as ThreadPullRequestLink[],
}));

vi.mock(import("../state/use-atom-query-runner"), async (original) => ({
  ...(await original()),
  useAtomQueryRunner: (() => state.search) as never,
}));
vi.mock(import("../state/use-atom-command"), async (original) => {
  const { threadEnvironment } = await import("../state/threads");
  return {
    ...(await original()),
    useAtomCommand: ((command: unknown) =>
      command === threadEnvironment.linkPullRequest
        ? state.link
        : command === threadEnvironment.unlinkPullRequest
          ? state.unlink
          : state.openEditor) as never,
  };
});
vi.mock(import("../state/environments"), async (original) => ({
  ...(await original()),
  readPrimaryEnvironmentId: () => threadRef.environmentId,
}));
vi.mock(import("../state/session"), async (original) => {
  const { useSyncExternalStore } = await import("react");
  const readEnvironmentScope = (id: EnvironmentId | null, scope: AuthEnvironmentScope) =>
    id !== null &&
    (scope !== AuthOrchestrationOperateScope || id !== threadRef.environmentId || state.allowed);
  return {
    ...(await original()),
    readEnvironmentScope,
    useEnvironmentScope: (id: EnvironmentId | null, scope: AuthEnvironmentScope) =>
      useSyncExternalStore(
        (listener) => {
          state.listeners.add(listener);
          return () => state.listeners.delete(listener);
        },
        () => readEnvironmentScope(id, scope),
      ),
  };
});
vi.mock(import("../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const config = Atom.make(() => serverConfig);
  return {
    ...actual,
    serverEnvironment: { ...actual.serverEnvironment, configValueAtom: (() => config) as never },
    environmentServerConfigsAtom: Atom.make(
      () => new Map([[threadRef.environmentId, serverConfig]]),
    ) as never,
  };
});
vi.mock(import("../state/entities"), async (original) => ({
  ...(await original()),
  readThreadShell: (() => ({ pullRequests: state.pullRequests })) as never,
  useProjects: (() => [{ id: projectId, environmentId: threadRef.environmentId }]) as never,
}));
vi.mock(import("../remoteOpen"), async (original) => ({
  ...(await original()),
  useRemoteOpenResolution: () => ({ state: { mode: "local-exec" }, isResolved: true }) as never,
}));
vi.mock(import("../hooks/useLocalStorage"), async (original) => ({
  ...(await original()),
  useLocalStorage: (() => ["vscode", vi.fn()]) as never,
  getLocalStorageItem: (() => "vscode") as never,
}));
vi.mock(import("../localApi"), async (original) => ({
  ...(await original()),
  readLocalApi: () =>
    ({
      contextMenu: { show: state.choose },
      shell: { openExternal: state.openExternal },
    }) as never,
}));
vi.mock(import("../hooks/useFileMetadata"), async (original) => ({
  ...(await original()),
  useFileMetadata: ((_id: unknown, path: string) =>
    path.includes("user.ts")
      ? null
      : { kind: path.includes("src") ? "directory" : "file" }) as never,
}));
vi.mock(import("./files/useFileDownload"), () => ({ useFileDownload: () => state.download }));
vi.mock(import("../env"), async (original) => ({ ...(await original()), isElectron: true }));
// Desktop can forward this environment's ports: it runs on another machine.
vi.mock(import("../state/portForwards"), async (original) => ({
  ...(await original()),
  canForwardPorts: () => true,
  useForwardLocality: () => "remote" as const,
  usePortForwards: () => [],
  forwardPort: (async (environmentId: string, remotePort: number) => ({
    environmentId,
    remotePort,
    localPort: 45000,
  })) as never,
}));
vi.mock(import("../state/presentation"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const environment = {
    connection: { phase: "connected" },
    entry: { target: { _tag: "BearerConnectionTarget", connectionId: "saved:remote" } },
    serverConfig: null,
  };
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      presentationsAtom: Atom.make(
        () => new Map([[threadRef.environmentId, environment]]),
      ) as never,
    },
  };
});
vi.mock(import("@t3tools/client-runtime/change-request-links"), async (original) => ({
  ...(await original()),
  resolvePullRequestPreviewTarget: () => null,
  findProjectForChangeRequest: ((projects: readonly { id: ProjectId }[]) => projects[0]) as never,
}));

import ChatMarkdown from "./ChatMarkdown";

const threadRef = {
  environmentId: EnvironmentId.make("selected"),
  threadId: ThreadId.make("thread"),
};
const projectId = ProjectId.make("project");
const linkedPullRequest: ThreadPullRequestLink = {
  host: "github.com",
  repository: "example/repo",
  number: 42,
  url: "https://github.com/example/repo/pull/42",
  source: "manual",
  linkedAt: "2026-09-08T00:00:00.000Z",
  snapshot: null,
  stack: null,
};
const serverConfig = {
  availableEditors: ["vscode", "file-manager"] as readonly EditorId[],
  shellRevealInFileManager: true,
  shellRevealInFileManagerKind: "xdg-open",
  environment: { platform: { os: "linux" }, capabilities: {} },
};

function setup() {
  using stack = new DisposableStack();
  state.allowed = true;
  state.listeners.clear();
  state.pullRequests = [];
  state.openEditor.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.link.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.unlink.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.search.mockReset().mockResolvedValue(AsyncResult.success({ entries: [] }));
  state.choose.mockReset().mockResolvedValue(null);
  state.openFile.mockReset();
  state.openExternal.mockReset().mockResolvedValue(undefined);
  state.copy.mockReset().mockResolvedValue(undefined);
  state.download.mockReset();
  const { openFile } = useRightPanelStore.getState();
  useRightPanelStore.setState({ openFile: state.openFile });
  stack.defer(() => useRightPanelStore.setState({ openFile }));
  stack.use(vi.spyOn(navigator.clipboard, "writeText").mockImplementation(state.copy));
  stack.use(
    vi.spyOn(navigator.clipboard, "write").mockImplementation(async (items) => {
      const item = items[0]!;
      await state.copy(await (await item.getType("text/plain")).text());
    }),
  );
  return stack.move();
}

async function renderMarkdown(text: string) {
  const screen = await render(<ChatMarkdown cwd="/work" threadRef={threadRef} text={text} />);
  const anchor = () => screen.container.querySelector("a")!;
  return Object.assign(screen, {
    anchor,
    openContextMenu: () =>
      act(async () => {
        anchor().dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: 10,
            clientY: 10,
          }),
        );
      }),
  });
}

function offeredActions() {
  return state.choose.mock.lastCall![0].map((item: { id: string }) => item.id);
}

async function setAllowed(allowed: boolean) {
  await act(async () => {
    state.allowed = allowed;
    for (const listener of state.listeners) listener();
  });
}

it("removes host actions after revocation while keeping file preview and copying", async () => {
  using _setup = setup();
  await using screen = await renderMarkdown("[Readme](docs/readme.md)");
  await screen.openContextMenu();
  expect(offeredActions()).toEqual(["open", "reveal", "download", "copy-relative", "copy-full"]);
  await setAllowed(false);
  state.choose.mockResolvedValue("download");
  await screen.openContextMenu();
  expect(offeredActions()).toEqual(["download", "copy-relative", "copy-full"]);
  expect(state.download).toHaveBeenCalledWith("/work", expect.any(Promise));
  await expect(state.download.mock.lastCall![1]).resolves.toBe("/work/docs/readme.md");
  state.choose.mockResolvedValue("copy-full");
  await screen.openContextMenu();
  await vi.waitFor(() => expect(state.copy).toHaveBeenCalledWith("/work/docs/readme.md"));
  await act(async () => screen.anchor().click());
  expect(state.openFile).toHaveBeenCalledWith(threadRef, "docs/readme.md", undefined);
  expect(state.openEditor).not.toHaveBeenCalled();
});

it("copies a file link path over plain http, which has no async clipboard", async () => {
  using _setup = setup();
  await using screen = await renderMarkdown("[Readme](docs/readme.md)");
  const original = Object.getOwnPropertyDescriptor(Navigator.prototype, "clipboard");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
  const copied: string[] = [];
  const execCommand = vi.spyOn(document, "execCommand").mockImplementation(() => {
    copied.push((document.activeElement as HTMLTextAreaElement).value);
    return true;
  });
  try {
    state.choose.mockResolvedValue("copy-full");
    await screen.openContextMenu();
    await vi.waitFor(() => expect(copied).toEqual(["/work/docs/readme.md"]));
    expect(execCommand).toHaveBeenCalledWith("copy");
  } finally {
    execCommand.mockRestore();
    Reflect.deleteProperty(navigator, "clipboard");
    if (original) Object.defineProperty(Navigator.prototype, "clipboard", original);
  }
});

it.each(["link-to-thread"])("rechecks %s after a native context menu returns", async (action) => {
  using _setup = setup();
  state.pullRequests = action === "unlink-from-thread" ? [linkedPullRequest] : [];
  const command = action === "link-to-thread" ? state.link : state.unlink;
  let choose: (action: string) => void = () => {
    throw new Error("Menu not opened");
  };
  state.choose.mockImplementationOnce(
    () =>
      new Promise<string>((resolve) => {
        choose = resolve;
      }),
  );
  await using screen = await renderMarkdown(`[Review](${linkedPullRequest.url})`);
  await screen.openContextMenu();
  expect(offeredActions()).toContain(action);
  await act(async () => {
    state.allowed = false;
    choose(action);
  });
  expect(command).not.toHaveBeenCalled();

  await setAllowed(true);
  state.choose.mockResolvedValue(action);
  await screen.openContextMenu();
  await vi.waitFor(() =>
    expect(command).toHaveBeenCalledExactlyOnceWith({
      environmentId: threadRef.environmentId,
      input: expect.objectContaining({
        threadId: threadRef.threadId,
        repository: "example/repo",
        number: 42,
      }),
    }),
  );
});

const bridgeState = { enabled: false, revision: "r1", retryMs: 0 };

it("opens the clicked thread's loopback app with host access off, even with two threads mounted", async () => {
  using _setup = setup();
  const other = { ...threadRef, threadId: ThreadId.make("side-chat") };
  const url = "http://localhost:8765/docs?x=1#top";
  const ipv6 = "http://[::1]:8765/docs?x=2#top";
  using bridge = vi
    .spyOn(window, "fetch")
    .mockResolvedValueOnce(Response.json({ ...bridgeState, edgePreview: true }))
    .mockResolvedValueOnce(Response.json({ opened: true }))
    .mockResolvedValueOnce(Response.json({ ...bridgeState, edgePreview: true }))
    .mockResolvedValueOnce(Response.json({ opened: true }));
  await using screen = await render(
    <>
      <ChatMarkdown cwd="/work" threadRef={threadRef} text={`[Main](${url})`} />
      <ChatMarkdown cwd="/work" threadRef={other} text={`[Side](${ipv6})`} />
    </>,
  );
  expect(bridge).not.toHaveBeenCalled();
  await screen.getByRole("link", { name: "Side" }).click();
  await vi.waitFor(() => expect(bridge).toHaveBeenCalledTimes(2));
  await screen.getByRole("link", { name: "Main" }).click();
  await vi.waitFor(() => expect(bridge).toHaveBeenCalledTimes(4));
  expect(
    bridge.mock.calls.map(([endpoint, init]) => {
      expect(endpoint).toBe("/api/host-access");
      expect(init).toMatchObject({
        method: "POST",
        headers: { "Content-Type": "application/json", "X-T3-Host": "1" },
      });
      return JSON.parse(String(init?.body));
    }),
  ).toEqual([
    other,
    { ...other, action: "openEdge", url: ipv6 },
    threadRef,
    { ...threadRef, action: "openEdge", url },
  ]);
  expect(state.openExternal).not.toHaveBeenCalled();
  expect(state.openEditor).not.toHaveBeenCalled();
});

it("reports an Edge failure without opening a different localhost", async () => {
  using _setup = setup();
  using toast = vi.spyOn(toastManager, "add");
  using _bridge = vi
    .spyOn(window, "fetch")
    .mockResolvedValueOnce(Response.json({ ...bridgeState, edgePreview: true }))
    .mockResolvedValueOnce(Response.json({ error: "Session stopped" }, { status: 503 }));
  await using screen = await renderMarkdown("[App](http://0.0.0.0:8765/)");
  await userEvent.click(screen.anchor());
  await vi.waitFor(() =>
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ type: "error", description: "Session stopped" }),
    ),
  );
  expect(state.openExternal).not.toHaveBeenCalled();
  expect(state.openEditor).not.toHaveBeenCalled();
});

it("keeps normal forwarding without Edge support and never asks the primary bridge about a remote thread", async () => {
  using _setup = setup();
  using bridge = vi.spyOn(window, "fetch").mockResolvedValueOnce(Response.json(bridgeState));
  const text = "[App](http://localhost:3000/docs?x=1#top)";
  await using screen = await renderMarkdown(text);
  await userEvent.click(screen.anchor());
  await vi.waitFor(() =>
    expect(state.openExternal).toHaveBeenCalledWith("http://localhost:45000/docs?x=1#top"),
  );
  expect(bridge).toHaveBeenCalledTimes(1);
  await screen.rerender(
    <ChatMarkdown
      cwd="/work"
      threadRef={{ ...threadRef, environmentId: EnvironmentId.make("remote") }}
      text={text}
    />,
  );
  await userEvent.click(screen.anchor());
  expect(bridge).toHaveBeenCalledTimes(1);
});

it("leaves an external HTTP link for the browser without contacting the bridge", async () => {
  using _setup = setup();
  using bridge = vi.spyOn(window, "fetch");
  await using screen = await renderMarkdown("[Public](http://localhost.example.com:8765/docs)");
  const nativeClick = vi.fn((event: Event) => {
    const intercepted = event.defaultPrevented;
    event.preventDefault();
    return intercepted;
  });
  window.addEventListener("click", nativeClick);
  try {
    await userEvent.click(screen.anchor());
  } finally {
    window.removeEventListener("click", nativeClick);
  }
  expect(nativeClick).toHaveReturnedWith(false);
  expect(bridge).not.toHaveBeenCalled();
});

it("opens a modified localhost link in the system browser through a forward", async () => {
  using _setup = setup();
  using bridge = vi.spyOn(window, "fetch");
  await using screen = await renderMarkdown("[App](http://localhost:3000/docs?x=1#top)");
  // Keeps the test page from following the link; React's handlers run before this.
  const stopNavigation = (event: Event) => event.preventDefault();
  window.addEventListener("click", stopNavigation);
  try {
    await userEvent.click(screen.anchor(), { modifiers: ["ControlOrMeta"] });
  } finally {
    window.removeEventListener("click", stopNavigation);
  }
  await vi.waitFor(() =>
    expect(state.openExternal).toHaveBeenCalledWith("http://localhost:45000/docs?x=1#top"),
  );
  expect(state.openExternal).not.toHaveBeenCalledWith("http://localhost:3000/docs?x=1#top");
  expect(bridge).not.toHaveBeenCalled();
});

it("opens an IPv6 loopback link in the system browser through a forward", async () => {
  using _setup = setup();
  await using screen = await renderMarkdown("[Preview](http://[::1]:5173/docs?x=1#top)");
  expect(screen.anchor().getAttribute("href")).toBe("http://[::1]:5173/docs?x=1#top");
  const stopNavigation = (event: Event) => event.preventDefault();
  window.addEventListener("click", stopNavigation);
  try {
    await userEvent.click(screen.anchor(), { modifiers: ["ControlOrMeta"] });
  } finally {
    window.removeEventListener("click", stopNavigation);
  }
  await vi.waitFor(() =>
    expect(state.openExternal).toHaveBeenCalledWith("http://localhost:45000/docs?x=1#top"),
  );
  expect(state.openExternal).not.toHaveBeenCalledWith("http://[::1]:5173/docs?x=1#top");
});
