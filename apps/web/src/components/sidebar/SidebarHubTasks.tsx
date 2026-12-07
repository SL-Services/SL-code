import { type EnvironmentId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { ChevronRightIcon, SendIcon, UsersIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { hubOffersEnvironment, useHubOfferHosts } from "~/state/hubOffers";
import { useEnvironmentQuery } from "~/state/query";
import { useSentTasks } from "~/state/teammates";
import { Button } from "../ui/button";
import { HubSkillsButton } from "./SidebarHubSkills";

/**
 * Sidebar entry for the team: tasks sent to teammates from the composer, each opening its thread
 * on their machine. Hidden when no connected environment has a Hub org.
 */
export function SidebarHubTasks() {
  const [host] = useHubOfferHosts();
  return host === undefined ? null : <HubTasksEntry environmentId={host.environmentId} />;
}

function HubTasksEntry({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const members = useEnvironmentQuery(
    hubOffersEnvironment.members({ environmentId, input: {} }),
    useMessages(),
  );
  const [sent, setSent] = useSentTasks();
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
  if (!members.data?.configured) {
    // Without a Hub the team features have nothing to talk to, so the entry leads to its setup.
    return (
      <Button
        variant="ghost"
        size="xs"
        className="w-full justify-start"
        onClick={() => void navigate({ to: "/settings/connections" })}
      >
        <UsersIcon className="me-2 size-3.5" aria-hidden />
        {gt("Connect your team Hub")}
      </Button>
    );
  }
  const names = new Map(
    members.data.members.map((member) => [member.login, member.name ?? member.login]),
  );
  return (
    <div className="rounded-lg border border-border/60">
      {sent.length > 0 ? (
        <>
          <Button
            variant="ghost"
            size="xs"
            className="w-full justify-start"
            aria-expanded={open}
            onClick={() => setOpen((value) => !value)}
          >
            <SendIcon className="me-2 size-3.5" aria-hidden />
            <span className="flex-1 truncate text-start">{gt("Sent to teammates")}</span>
            <span className="text-muted-foreground tabular-nums">{sent.length}</span>
            <ChevronRightIcon
              className={cn("size-3.5 transition-transform", open && "rotate-90")}
            />
          </Button>
          {open ? (
            <ul className="max-h-[40vh] overflow-y-auto border-t border-border/60 py-1">
              {sent.map((task) => (
                <li
                  key={`${task.environmentId}/${task.threadId}`}
                  className="flex items-center gap-1 px-1"
                >
                  <button
                    type="button"
                    className="min-w-0 flex-1 rounded-md px-1.5 py-1 text-start hover:bg-accent"
                    onClick={() =>
                      void navigate({
                        to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
                        params: {
                          viaEnvironmentId: task.via,
                          linkedEnvironmentId: task.environmentId,
                          linkedThreadId: task.threadId,
                        },
                      })
                    }
                  >
                    <span className="block truncate text-xs text-foreground">{task.title}</span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {names.get(task.login) ?? task.login}
                    </span>
                  </button>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={gt("Forget")}
                    onClick={() =>
                      setSent((tasks) =>
                        tasks.filter(
                          (other) =>
                            other.environmentId !== task.environmentId ||
                            other.threadId !== task.threadId,
                        ),
                      )
                    }
                  >
                    <XIcon aria-hidden />
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
        </>
      ) : null}
      <HubSkillsButton environmentId={environmentId} />
    </div>
  );
}
