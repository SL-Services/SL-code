import type { EnvironmentId } from "@t3tools/contracts";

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
  return (
    <div className="mx-auto grid w-full min-w-0 max-w-(--chat-content-max-width) grid-cols-1 items-start sm:grid-cols-2 [&>section]:border-0!">
      {usage.contextWindow ? <ThreadDetailsContext usage={usage.contextWindow} /> : null}
      <ThreadDetailsUsage {...usage} environmentId={environmentId} />
    </div>
  );
}
