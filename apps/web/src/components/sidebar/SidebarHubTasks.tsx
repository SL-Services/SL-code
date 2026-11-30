import { useAtomValue } from "@effect/atom-react";
import { type EnvironmentId, type HubHistoryEntry, type HubSentTask } from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { ChevronRightIcon, UsersIcon } from "lucide-react";
import { useRef, useState } from "react";

import { useLiveRefresh } from "~/hooks/useLiveRefresh";
import { cn, randomUUID } from "~/lib/utils";
import { hubOffersEnvironment, useHubOfferHosts } from "~/state/hubOffers";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { HubSkillsButton } from "./SidebarHubSkills";
import { toastManager } from "../ui/toast";

const REFRESH_MS = 3_000;
const HISTORY_REFRESH_MS = 15_000;

/** The Hub's own explanation (a recipient's policy, say) when it refused the task. */
function failureDetail(failure: unknown): string {
  if (typeof failure === "object" && failure !== null && "detail" in failure) {
    const { detail } = failure;
    if (typeof detail === "string" && detail !== "") return detail;
  }
  return String(failure);
}

/**
 * Sidebar entry to send a task or a question to a teammate's agent and follow it: what it streams
 * while it works, then its answer or the branch it produced. Hidden when no connected environment
 * has a Hub org.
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
  return (
    <div className="rounded-lg border border-border/60">
      <Button
        variant="ghost"
        size="xs"
        className="w-full justify-start"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <UsersIcon className="me-2 size-3.5" aria-hidden />
        <span className="flex-1 truncate text-start">{gt("Delegate to a teammate")}</span>
        <ChevronRightIcon className={cn("size-3.5 transition-transform", open && "rotate-90")} />
      </Button>
      <HubSkillsButton environmentId={environmentId} />
      {open ? (
        <HubTasksPanel
          environmentId={environmentId}
          members={members.data.members}
          onRefreshMembers={members.refresh}
        />
      ) : null}
    </div>
  );
}

function HubTasksPanel({
  environmentId,
  members,
  onRefreshMembers,
}: {
  readonly environmentId: EnvironmentId;
  readonly members: ReadonlyArray<{
    login: string;
    name: string | null;
    online: boolean;
    running?: number | undefined;
  }>;
  readonly onRefreshMembers: () => void;
}) {
  const sent = useEnvironmentQuery(
    hubOffersEnvironment.sent({ environmentId, input: {} }),
    useMessages(),
  );
  useLiveRefresh(
    () => {
      if (!sent.isPending) sent.refresh();
    },
    { key: `hub-tasks:${environmentId}`, intervalMs: REFRESH_MS, refreshOnShow: true },
  );
  const history = useEnvironmentQuery(
    hubOffersEnvironment.history({ environmentId, input: {} }),
    useMessages(),
  );
  useLiveRefresh(
    () => {
      if (!history.isPending) history.refresh();
    },
    { key: `hub-history:${environmentId}`, intervalMs: HISTORY_REFRESH_MS, refreshOnShow: true },
  );
  const liveIds = new Set((sent.data?.tasks ?? []).map((task) => task.taskId));
  const past = (history.data?.tasks ?? []).filter((entry) => !liveIds.has(entry.id)).slice(0, 15);
  return (
    <div className="max-h-[50vh] divide-y divide-border/60 overflow-y-auto border-t border-border/60">
      <NewTaskForm
        environmentId={environmentId}
        members={members}
        onRefreshMembers={onRefreshMembers}
      />
      {(sent.data?.tasks ?? []).map((task) => (
        <SentTaskRow key={task.taskId} environmentId={environmentId} task={task} />
      ))}
      {past.map((entry) => (
        <HistoryRow key={entry.id} entry={entry} />
      ))}
    </div>
  );
}

function NewTaskForm({
  environmentId,
  members,
  onRefreshMembers,
}: {
  readonly environmentId: EnvironmentId;
  readonly members: ReadonlyArray<{
    login: string;
    name: string | null;
    online: boolean;
    running?: number | undefined;
  }>;
  readonly onRefreshMembers: () => void;
}) {
  const gt = useGT();
  const canSend = useAtomValue(hubOffersEnvironment.create.permissionAtom(environmentId));
  const create = useAtomCommand(hubOffersEnvironment.create);
  const [to, setTo] = useState<string | null>(null);
  const [kind, setKind] = useState<"delegate" | "qa" | "control">("delegate");
  // One agent conversation per teammate and project, kept while the panel is open.
  const sessions = useRef(new Map<string, string>());
  const [project, setProject] = useState("");
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);

  const memberItems = members.map((member) => ({
    value: member.login,
    label: `${member.name ?? member.login}${member.online ? "" : ` · ${gt("offline")}`}${
      member.running ? ` · ${gt("{count} running", { count: member.running })}` : ""
    }`,
  }));
  const kindItems = [
    { value: "delegate", label: gt("Delegate a task") },
    { value: "qa", label: gt("Ask a question") },
    { value: "control", label: gt("Take over their agent") },
  ];
  const ready = to !== null && prompt.trim() !== "" && (kind === "qa" || project.trim() !== "");

  const send = async () => {
    if (to === null || !ready) return;
    const sessionKey = `${to}/${project.trim()}`;
    const session = sessions.current.get(sessionKey) ?? randomUUID();
    sessions.current.set(sessionKey, session);
    setBusy(true);
    const result = await create({
      environmentId,
      input: {
        to,
        kind,
        prompt: prompt.trim(),
        ...(project.trim() === "" ? {} : { project: project.trim() }),
        ...(kind === "control" ? { session } : {}),
      },
    });
    setBusy(false);
    if (result._tag === "Success") {
      setPrompt("");
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt("Could not send the request"),
        description: failureDetail(squashAtomCommandFailure(result)),
      });
    }
  };

  return (
    <div className="space-y-2 p-2">
      <div className="flex flex-col gap-2">
        <Select
          items={memberItems}
          value={to}
          onValueChange={(value) => setTo(value)}
          onOpenChange={(open) => open && onRefreshMembers()}
        >
          <SelectTrigger size="xs" className="w-full" aria-label={gt("Teammate")}>
            <SelectValue placeholder={gt("Choose a teammate")} />
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            {memberItems.map(({ value, label }) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <Select
          items={kindItems}
          value={kind}
          onValueChange={(value) =>
            value && setKind(value === "qa" ? "qa" : value === "control" ? "control" : "delegate")
          }
        >
          <SelectTrigger size="xs" className="w-full" aria-label={gt("Request type")}>
            <SelectValue />
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            {kindItems.map(({ value, label }) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <Input
          size="sm"
          className="w-full"
          value={project}
          onChange={(event) => setProject(event.target.value)}
          placeholder={gt("Hub project name")}
          aria-label={gt("Hub project name")}
        />
      </div>
      {kind === "control" ? (
        <p className="text-xs text-muted-foreground">
          {gt(
            "Their agent works in their own checkout of this project, even while their screen is locked. They can stop it at any time.",
          )}
        </p>
      ) : null}
      <Textarea
        value={prompt}
        onChange={(event) => setPrompt(event.target.value)}
        placeholder={gt("What should their agent do?")}
        aria-label={gt("Request")}
        rows={3}
      />
      <div className="flex justify-end">
        <Button size="xs" disabled={!ready || busy || !canSend} onClick={() => void send()}>
          {gt("Send")}
        </Button>
      </div>
    </div>
  );
}

function SentTaskRow({
  environmentId,
  task,
}: {
  readonly environmentId: EnvironmentId;
  readonly task: HubSentTask;
}) {
  const gt = useGT();
  const cancel = useAtomCommand(hubOffersEnvironment.cancel);
  const statusLabel: Record<string, string> = {
    offered: gt("Waiting for approval"),
    accepted: gt("Accepted"),
    running: gt("Running"),
    done: gt("Done"),
    failed: gt("Failed"),
    refused: gt("Refused"),
    cancelled: gt("Stopped"),
  };
  const failed = task.status === "failed" || task.status === "refused";
  const finished = task.status === "done";
  const live = task.status === "accepted" || task.status === "running";
  const stoppable = live || task.status === "offered";
  return (
    <div className="space-y-1.5 p-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="min-w-0 truncate text-sm font-medium text-foreground">
          {task.project === null
            ? gt("To {to}", { to: task.to })
            : gt("To {to} · {project}", { to: task.to, project: task.project })}
        </h3>
        <Badge variant={failed ? "error" : finished ? "success" : "outline"}>
          {statusLabel[task.status] ?? task.status}
        </Badge>
      </div>
      <p className="line-clamp-2 whitespace-pre-wrap text-xs text-muted-foreground">
        {task.prompt}
      </p>
      {task.result !== null ? (
        <p className="whitespace-pre-wrap text-xs text-foreground">{task.result}</p>
      ) : live && task.output !== "" ? (
        <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded-md bg-muted/40 p-2 text-xs text-muted-foreground">
          {task.output}
        </pre>
      ) : null}
      {task.branch !== null ? (
        <p className="text-xs text-muted-foreground">
          {gt("Branch")}: <code>{task.branch}</code>
        </p>
      ) : null}
      {stoppable ? (
        <Button
          size="xs"
          variant="outline"
          onClick={() => void cancel({ environmentId, input: { taskId: task.taskId } })}
        >
          {gt("Stop")}
        </Button>
      ) : null}
    </div>
  );
}

/** A task from the Hub's record: what was sent or run before this server last started. */
function HistoryRow({ entry }: { readonly entry: HubHistoryEntry }) {
  const gt = useGT();
  return (
    <div className="space-y-1 p-2 opacity-80">
      <div className="flex items-center justify-between gap-2">
        <h3 className="min-w-0 truncate text-xs font-medium text-foreground">
          {gt("{from} → {to}", { from: entry.from, to: entry.to })}
          {entry.project === null ? "" : ` · ${entry.project}`}
        </h3>
        <Badge variant="outline">{entry.status}</Badge>
      </div>
      <p className="line-clamp-1 text-xs text-muted-foreground">{entry.prompt}</p>
    </div>
  );
}
