import { useAtomValue } from "@effect/atom-react";
import { type EnvironmentId, type HubOffer, type HubRunningTask } from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { useLiveRefresh } from "~/hooks/useLiveRefresh";
import { hubOffersEnvironment } from "~/state/hubOffers";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { ITEM_ROW_CLASSNAME, ITEM_ROW_INNER_CLASSNAME } from "./itemRows";
import { SettingsSection } from "./settingsLayout";

const OFFERS_REFRESH_MS = 15_000;
// Fast enough that Stop reaches a task that has just ended, only while teammates are working here.
const RUNNING_REFRESH_MS = 3_000;

/**
 * Tasks teammates asked this machine's agent to do. Nothing runs until the owner accepts here.
 * Hidden when the environment is not connected to a Hub.
 */
export function HubOffersSettings({
  environmentId,
  environmentLabel,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string | null;
}) {
  const gt = useGT();
  const offers = useEnvironmentQuery(
    hubOffersEnvironment.list({ environmentId, input: {} }),
    useMessages(),
  );
  useLiveRefresh(
    () => {
      if (!offers.isPending) offers.refresh();
    },
    {
      key: `hub-offers:${environmentId}`,
      intervalMs: offers.data?.running.length ? RUNNING_REFRESH_MS : OFFERS_REFRESH_MS,
      refreshOnShow: true,
    },
  );
  if (!offers.data?.configured) return null;
  const title = gt("Team requests");
  return (
    <>
      {offers.data.running.length > 0 ? (
        <SettingsSection title={gt("Running for teammates")}>
          {offers.data.running.map((task) => (
            <RunningRow key={task.taskId} environmentId={environmentId} task={task} />
          ))}
        </SettingsSection>
      ) : null}
      <SettingsSection title={environmentLabel === null ? title : `${title} · ${environmentLabel}`}>
        {offers.data.offers.length === 0 ? (
          <div className={ITEM_ROW_CLASSNAME}>
            <p className="text-sm text-muted-foreground" role="status">
              {gt("No requests waiting. Tasks teammates delegate to you show up here.")}
            </p>
          </div>
        ) : (
          offers.data.offers.map((offer) => (
            <HubOfferRow key={offer.taskId} environmentId={environmentId} offer={offer} />
          ))
        )}
      </SettingsSection>
    </>
  );
}

/** A teammate's agent working on this machine now, with the owner's way to stop it. */
function RunningRow({
  environmentId,
  task,
}: {
  readonly environmentId: EnvironmentId;
  readonly task: HubRunningTask;
}) {
  const gt = useGT();
  const canStop = useAtomValue(hubOffersEnvironment.cancel.permissionAtom(environmentId));
  const cancel = useAtomCommand(hubOffersEnvironment.cancel);
  return (
    <div className={ITEM_ROW_CLASSNAME}>
      <div className={ITEM_ROW_INNER_CLASSNAME}>
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-medium text-foreground">
            {task.kind === "control"
              ? gt("{from} is controlling your agent", { from: task.from })
              : gt("Working for {from}", { from: task.from })}
            {task.project === null ? "" : ` · ${task.project}`}
          </h3>
        </div>
        {canStop ? (
          <Button
            size="xs"
            variant="outline"
            onClick={() => void cancel({ environmentId, input: { taskId: task.taskId } })}
          >
            {gt("Stop")}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function HubOfferRow({
  environmentId,
  offer,
}: {
  readonly environmentId: EnvironmentId;
  readonly offer: HubOffer;
}) {
  const gt = useGT();
  const canRespond = useAtomValue(hubOffersEnvironment.respond.permissionAtom(environmentId));
  const respond = useAtomCommand(hubOffersEnvironment.respond);
  const [busy, setBusy] = useState(false);

  const answer = async (accept: boolean) => {
    if (accept) {
      const confirmed = await (requestConfirmDialog(
        offer.kind === "control"
          ? gt(
              "Let {from} work through your agent? It will edit files and run commands directly in your own checkout of this project, even while your screen is locked. You can stop it at any time.",
              { from: offer.from },
            )
          : gt(
              "Accept this task from {from}? An agent will edit files and run commands in an isolated copy of the project on this machine.",
              { from: offer.from },
            ),
      ) ?? Promise.resolve(false));
      if (!confirmed) return;
    }
    setBusy(true);
    const result = await respond({ environmentId, input: { taskId: offer.taskId, accept } });
    setBusy(false);
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt("Could not answer the request"),
        description: String(squashAtomCommandFailure(result)),
      });
    }
  };

  return (
    <div className={ITEM_ROW_CLASSNAME}>
      <div className={ITEM_ROW_INNER_CLASSNAME}>
        <div className="min-w-0 flex-1 space-y-1">
          <h3 className="text-sm font-medium text-foreground">
            {offer.kind === "control"
              ? gt("{from} wants to control your agent on {project}", {
                  from: offer.from,
                  project: offer.project ?? "",
                })
              : offer.project === null
                ? gt("{from} asks for help", { from: offer.from })
                : gt("{from} asks for help on {project}", {
                    from: offer.from,
                    project: offer.project,
                  })}
          </h3>
          <p className="line-clamp-4 whitespace-pre-wrap text-xs text-muted-foreground">
            {offer.prompt}
          </p>
        </div>
        {canRespond ? (
          <div className="flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end">
            <Button size="xs" variant="outline" disabled={busy} onClick={() => void answer(false)}>
              {gt("Refuse")}
            </Button>
            <Button size="xs" disabled={busy} onClick={() => void answer(true)}>
              {gt("Accept")}
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
