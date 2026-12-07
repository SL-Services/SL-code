import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { T } from "gt-react";
import { Columns2Icon } from "lucide-react";
import { useRef } from "react";

import { openSideThread } from "../../lib/sideChatPane";
import {
  threadContextDropTargetProps,
  useThreadContextDrop,
  useThreadContextDragGhost,
} from "./threadContextDrag";

/** While a thread is dragged from the sidebar, the right edge of the chat opens it in split view. */
export function SplitDropZone(props: {
  readonly threadRef: ScopedThreadRef;
  readonly navigate: (threadRef: ScopedThreadRef) => void;
}) {
  const { threadRef, navigate } = props;
  const zoneRef = useRef<HTMLDivElement>(null);
  const dragging = useThreadContextDragGhost() !== null;
  useThreadContextDrop(zoneRef, threadRef.environmentId, scopedThreadKey(threadRef), (refs) => {
    for (const ref of refs) {
      openSideThread({ threadRef: ref, panelRef: threadRef, intent: "panel", navigate });
    }
  });
  return (
    <div
      ref={zoneRef}
      hidden={!dragging}
      className="absolute top-2 right-2 bottom-40 z-30 flex w-1/3 items-center justify-center rounded-lg border border-dashed border-border bg-background/95 text-secondary-label text-sm data-thread-context-over:border-primary data-thread-context-over:bg-accent data-thread-context-over:text-foreground"
      {...threadContextDropTargetProps()}
    >
      <span className="pointer-events-none flex items-center gap-2">
        <Columns2Icon className="size-4" aria-hidden="true" />
        <T>Open in split view</T>
      </span>
    </div>
  );
}
