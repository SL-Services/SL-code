import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { XIcon } from "lucide-react";

import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { Button } from "../ui/button";

import {
  ThreadDetailsContext,
  ThreadDetailsUsage,
  type ThreadDetailsUsageInput,
} from "./ThreadDetailsUsage";

/**
 * The two always-visible bars above the composer: how full the context window is and how much of
 * the provider's session limits is left. Each renders nothing until its data exists.
 */
export function ComposerUsageBars({
  environmentId,
  usage,
}: {
  readonly environmentId: EnvironmentId;
  readonly usage: ThreadDetailsUsageInput;
}) {
  const gt = useGT();
  const visible = useClientSettings((settings) => settings.composerUsageBarsVisible);
  if (!visible) return null;
  return (
    <div className="group/usage-bars relative mx-auto w-full min-w-0 max-w-(--chat-content-max-width)">
      <div className="grid grid-cols-1 items-start sm:grid-cols-2 [&>section]:border-0!">
        {usage.contextWindow ? <ThreadDetailsContext usage={usage.contextWindow} /> : null}
        <ThreadDetailsUsage {...usage} environmentId={environmentId} />
      </div>
      <div className="absolute top-1 right-1 opacity-0 transition-opacity group-hover/usage-bars:opacity-100 focus-within:opacity-100">
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt("Hide usage and context bars")}
          onClick={() => updateClientSettings({ composerUsageBarsVisible: false })}
        >
          <XIcon aria-hidden />
        </Button>
      </div>
    </div>
  );
}
