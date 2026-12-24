import "~/index.css";
import { StrictMode } from "react";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { useRightPanelStore } from "../../rightPanelStore";
import { PopoverCreateHandle } from "../ui/popover";
import { ChatCanvasContext } from "./ChatCanvasContext";
import { resolveChatCanvasLayout } from "./chatCanvasLayout";
import { ThreadJobsPanel } from "./ThreadJobsPanel";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { ThreadDetailsCard } from "./ThreadDetailsCard";

vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: () =>
    ({
      data: {
        recent: Array.from({ length: 10 }, (_, pid) => ({
          id: String(pid),
          pid,
          agent: "demo",
          started: 0,
          total: 1,
        })),
      },
      error: null,
    }) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));
vi.mock(import("./ThreadDetailsMachineLoad"), () => ({
  useThreadResourceSnapshot: (_environmentId, threadId) =>
    ({ sandboxResources: { threadId, jobs: [], processes: [], ports: [] } }) as never,
}));
const threadB: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread-b"),
};
const container = { width: 1200, height: 800 };
const placement = { x: 908, y: 0, right: 12, width: 280, height: 260 } as const;

function setup() {
  useRightPanelStore.setState({ threadPanelVisibilityByThreadKey: {} });
  const anchor = document.createElement("div");
  document.body.append(anchor);
  return {
    anchor: { current: anchor },
    handle: PopoverCreateHandle(),
    [Symbol.dispose]: () => anchor.remove(),
  };
}

function Card({
  threadRef,
  inline,
  fixture,
  rows = 1,
}: {
  threadRef: ScopedThreadRef;
  inline: boolean;
  fixture: ReturnType<typeof setup>;
  rows?: number;
}) {
  return (
    // The web root renders in StrictMode, which re-runs ref callbacks on every mount.
    <StrictMode>
      <ChatCanvasContext
        value={{
          container,
          lane: { padding: 48, minChatWidth: 640 },
          layout: resolveChatCanvasLayout({ container, preview: null }),
          previewKey: null,
          measureDetailsCard: () => {},
          detailsCardTopInset: 0,
          preferredDetailsCard: placement,
          detailsCardPlacement: inline ? placement : null,
        }}
      >
        <ThreadDetailsCard threadRef={threadRef} anchor={fixture.anchor} handle={fixture.handle}>
          <ThreadJobsPanel {...threadRef} />
          <ThreadDetailsSection headingId="lineage" title="Lineage">
            <p style={{ height: rows * 100 }}>Details for {threadRef.threadId}</p>
          </ThreadDetailsSection>
        </ThreadDetailsCard>
      </ChatCanvasContext>
    </StrictMode>
  );
}

it("reopens after a normal close", async () => {
  using fixture = setup();
  await using _screen = await render(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  const setOpen = (open: boolean) =>
    act(() => useRightPanelStore.getState().setThreadPanelOpen(threadB, "popover", open));
  await setOpen(true);
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();
  await setOpen(false);
  await expect.element(page.getByText("Details for thread-b")).not.toBeInTheDocument();
  await setOpen(true);
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();
});

it("keeps all details reachable in a short card and preserves scroll on updates", async () => {
  using fixture = setup();
  useRightPanelStore.getState().setThreadPanelOpen(threadB, "inline", true);
  const card = (rows: number) => <Card threadRef={threadB} inline fixture={fixture} rows={rows} />;
  await using screen = await render(card(1));
  await expect.element(page.getByText("No running jobs")).toBeVisible();
  await page.getByRole("button", { name: "History" }).click();
  await expect.element(page.getByText("Recent output")).toBeVisible();
  const viewport = document.querySelector<HTMLElement>(
    "[data-thread-details-card] [data-slot=scroll-area-viewport]",
  )!;
  expect(viewport.scrollHeight).toBeGreaterThan(viewport.clientHeight);
  expect(
    Array.from(viewport.querySelectorAll("*")).filter(
      (element) =>
        /^(auto|scroll)$/.test(getComputedStyle(element).overflowY) &&
        element.scrollHeight > element.clientHeight,
    ),
  ).toHaveLength(0);
  const lineage = page.getByRole("button", { name: "Lineage" });
  viewport.scrollTop = viewport.scrollHeight;
  expect(lineage.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
    viewport.getBoundingClientRect().bottom,
  );
  viewport.scrollTop = 150;
  await screen.rerender(card(9));
  expect(viewport.scrollTop).toBe(150);
  const jobs = page.getByRole("button", { name: "Jobs", exact: true });
  await jobs.click();
  await expect.element(jobs).toHaveAttribute("aria-expanded", "false");
  await expect.element(page.getByText("Recent output")).not.toBeVisible();
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("Recent output")).toBeVisible();
});
