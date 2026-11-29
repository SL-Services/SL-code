import { type EnvironmentId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { useEffect, useRef } from "react";

import { useLiveRefresh } from "../hooks/useLiveRefresh";
import { useEnvironments } from "../state/environments";
import { hubOffersEnvironment } from "../state/hubOffers";
import { useEnvironmentQuery } from "../state/query";
import { toastManager } from "./ui/toast";
import { stackedThreadToast } from "./ui/toastHelpers";

const OFFERS_REFRESH_MS = 15_000;

/** Tells the owner when a teammate delegates a task, wherever they are in the app. */
export function HubOfferToastCoordinator() {
  const { environments } = useEnvironments();
  return environments
    .filter((environment) => environment.connection.phase === "connected")
    .map((environment) => (
      <EnvironmentOfferToasts
        key={environment.environmentId}
        environmentId={environment.environmentId}
      />
    ));
}

function EnvironmentOfferToasts({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const navigate = useNavigate();
  const offers = useEnvironmentQuery(
    hubOffersEnvironment.list({ environmentId, input: {} }),
    useMessages(),
  );
  // Environments without a Hub have nothing to poll for.
  useLiveRefresh(
    () => {
      if (!offers.isPending) offers.refresh();
    },
    {
      key: `hub-offers-toast:${environmentId}`,
      intervalMs: offers.data?.configured === true ? OFFERS_REFRESH_MS : null,
    },
  );
  const announced = useRef(new Map<string, ReturnType<typeof toastManager.add>>());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- toasts are an outside-world effect of offers arriving and being answered
  useEffect(() => {
    const waiting = offers.data?.offers ?? [];
    for (const offer of waiting) {
      if (announced.current.has(offer.taskId)) continue;
      announced.current.set(
        offer.taskId,
        toastManager.add(
          stackedThreadToast({
            type: "info",
            title: gt("{from} delegated a task to you", { from: offer.from }),
            description: offer.prompt.slice(0, 200),
            timeout: 0,
            actionProps: {
              children: gt("Review"),
              onClick: () => void navigate({ to: "/settings/connections" }),
            },
          }),
        ),
      );
    }
    // An answered offer needs no reminder.
    for (const [taskId, toastId] of announced.current) {
      if (waiting.some((offer) => offer.taskId === taskId)) continue;
      toastManager.close(toastId);
      announced.current.delete(taskId);
    }
  }, [offers.data, gt, navigate]);
  return null;
}
