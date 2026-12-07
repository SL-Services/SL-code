import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { SplitDropZone } from "./SplitDropZone";
import {
  dropThreadContext,
  endThreadContextDrag,
  moveThreadContextDrag,
} from "./threadContextDrag";

const host: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment-local"),
  threadId: ThreadId.make("thread-host"),
};
const dragged: ScopedThreadRef = { ...host, threadId: ThreadId.make("thread-dragged") };

describe("SplitDropZone", () => {
  it("shows only while a thread is dragged and opens the dropped thread beside the host", async () => {
    useRightPanelStore.setState({ byThreadKey: {} });
    const navigate = vi.fn();
    await using screen = await render(
      <div style={{ position: "relative", width: 600, height: 400 }}>
        <SplitDropZone threadRef={host} navigate={navigate} />
      </div>,
    );
    const zone = screen.container.querySelector<HTMLElement>("[data-thread-context-drop]")!;
    expect(zone.hidden).toBe(true);

    await act(() => moveThreadContextDrag({ x: 1, y: 1 }, { title: "Dragged", count: 1 }));
    expect(zone.hidden).toBe(false);
    const box = zone.getBoundingClientRect();
    const center = { x: box.left + box.width / 2, y: box.top + box.height / 2 };
    await act(() => {
      moveThreadContextDrag(center, { title: "Dragged", count: 1 });
      dropThreadContext(center, [dragged]);
      endThreadContextDrag();
    });

    expect(zone.hidden).toBe(true);
    expect(navigate).not.toHaveBeenCalled();
    const surfaces = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      host,
    ).surfaces;
    expect(surfaces.map((surface) => surface.id)).toContain(`thread:${dragged.threadId}`);
  });
});
