import type { HubOffer, HubSentTask, HubTaskCreateInput } from "@t3tools/contracts";

/** Discord's limit is 2000 characters per message. */
const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

const STRING = 3;
const option = (name: string, description: string, required = true) => ({
  type: STRING,
  name,
  description,
  required,
});

/** Slash commands, registered when the bot connects. */
export const COMMANDS = [
  {
    name: "delegate",
    description: "Have a teammate's agent do a task in an isolated copy of a project",
    options: [
      option("to", "Teammate's login"),
      option("project", "Hub project name"),
      option("prompt", "What the agent should do"),
    ],
  },
  {
    name: "control",
    description: "Work through a teammate's agent in their own checkout of a project",
    options: [
      option("to", "Teammate's login"),
      option("project", "Hub project name"),
      option("prompt", "What the agent should do"),
    ],
  },
  {
    name: "ask",
    description: "Ask a teammate's agent a question",
    options: [
      option("to", "Teammate's login"),
      option("prompt", "Your question"),
      option("project", "Hub project name", false),
    ],
  },
  {
    name: "stop",
    description: "Stop a task, whoever runs it",
    options: [option("task", "Task id, or its first characters")],
  },
  { name: "tasks", description: "Tasks sent, running here, and waiting for your answer" },
] as const;

export interface Interaction {
  readonly id: string;
  readonly token: string;
  readonly type: number;
  readonly member?: { readonly user?: { readonly id?: string } };
  readonly user?: { readonly id?: string };
  readonly data?: {
    readonly name?: string;
    readonly custom_id?: string;
    readonly options?: ReadonlyArray<{ readonly name: string; readonly value?: unknown }>;
  };
}

export type Action =
  | { readonly type: "create"; readonly input: HubTaskCreateInput }
  | { readonly type: "stop"; readonly task: string }
  | { readonly type: "tasks" }
  | { readonly type: "respond"; readonly taskId: string; readonly accept: boolean }
  | { readonly type: "invalid" };

export const interactionUserId = (interaction: Interaction) =>
  interaction.member?.user?.id ?? interaction.user?.id;

const APPLICATION_COMMAND = 2;
const MESSAGE_COMPONENT = 3;

export function parseInteraction(interaction: Interaction): Action {
  const data = interaction.data;
  if (interaction.type === MESSAGE_COMPONENT) {
    const [scope, answer, taskId] = (data?.custom_id ?? "").split(":");
    return scope === "offer" && (answer === "accept" || answer === "refuse") && taskId
      ? { type: "respond", taskId, accept: answer === "accept" }
      : { type: "invalid" };
  }
  if (interaction.type !== APPLICATION_COMMAND || data?.name === undefined) {
    return { type: "invalid" };
  }
  const value = (name: string) => {
    const found = data.options?.find((entry) => entry.name === name)?.value;
    return typeof found === "string" && found.trim() !== "" ? found.trim() : undefined;
  };
  switch (data.name) {
    case "delegate":
    case "control":
    case "ask": {
      const to = value("to");
      const prompt = value("prompt");
      const project = value("project");
      if (to === undefined || prompt === undefined) return { type: "invalid" };
      if (data.name !== "ask" && project === undefined) return { type: "invalid" };
      return {
        type: "create",
        input: {
          to,
          kind: data.name === "ask" ? "qa" : data.name,
          prompt,
          ...(project === undefined ? {} : { project }),
        },
      };
    }
    case "stop": {
      const task = value("task");
      return task === undefined ? { type: "invalid" } : { type: "stop", task };
    }
    case "tasks":
      return { type: "tasks" };
    default:
      return { type: "invalid" };
  }
}

/** An exact id, or the one id the prefix starts; anything ambiguous or unknown is undefined. */
export function resolveTaskId(prefix: string, ids: ReadonlyArray<string>): string | undefined {
  if (ids.includes(prefix)) return prefix;
  const matches = ids.filter((id) => id.startsWith(prefix));
  return matches.length === 1 ? matches[0] : undefined;
}

const shortId = (taskId: string) => taskId.slice(0, 8);

const STATUS: Record<string, string> = {
  offered: "⏳ waiting for approval",
  accepted: "▶️ accepted",
  running: "⚙️ running",
  done: "✅ done",
  failed: "❌ failed",
  refused: "🚫 refused",
  cancelled: "⏹️ stopped",
};
export const statusText = (status: string) => STATUS[status] ?? status;

export const isFinished = (status: string) =>
  status === "done" || status === "failed" || status === "refused" || status === "cancelled";

/** The message that asks the owner to answer a teammate's request, with its two buttons. */
export function offerMessage(offer: HubOffer) {
  const control = offer.kind === "control";
  const headline = control
    ? `**${offer.from}** wants to control your agent${offer.project === null ? "" : ` on **${offer.project}**`}.`
    : `**${offer.from}** asks your agent for help${offer.project === null ? "" : ` on **${offer.project}**`}.`;
  const warning = control
    ? "\n⚠️ It would edit files and run commands directly in your own checkout."
    : "";
  return {
    content: clip(`${headline}${warning}\n>>> ${clip(offer.prompt, 900)}`, 1900),
    components: [
      {
        type: 1,
        components: [
          { type: 2, style: 3, label: "Accept", custom_id: `offer:accept:${offer.taskId}` },
          { type: 2, style: 4, label: "Refuse", custom_id: `offer:refuse:${offer.taskId}` },
        ],
      },
    ],
  };
}

/** What to tell the channel when a task this machine sent changes status. */
export function updateText(task: HubSentTask): string {
  const target = task.project === null ? task.to : `${task.to} · ${task.project}`;
  const head = `Task \`${shortId(task.taskId)}\` to **${target}**: ${statusText(task.status)}`;
  const tail = [
    task.result === null ? "" : `\n>>> ${clip(task.result, 1500)}`,
    task.branch === null ? "" : `\nBranch: \`${task.branch}\``,
  ].join("");
  return clip(head + tail, 1900);
}

export function tasksText(input: {
  readonly sent: ReadonlyArray<HubSentTask>;
  readonly running: ReadonlyArray<{ taskId: string; from: string; kind: string }>;
  readonly offers: ReadonlyArray<HubOffer>;
}): string {
  const lines = [
    ...input.offers.map(
      (offer) => `\`${shortId(offer.taskId)}\` ⏳ from **${offer.from}** (waiting for your answer)`,
    ),
    ...input.running.map(
      (task) => `\`${shortId(task.taskId)}\` ⚙️ running for **${task.from}** (${task.kind})`,
    ),
    ...input.sent
      .slice(0, 10)
      .map((task) => `\`${shortId(task.taskId)}\` to **${task.to}**: ${statusText(task.status)}`),
  ];
  return lines.length === 0 ? "Nothing yet." : clip(lines.join("\n"), 1900);
}

/** A random v4 UUID, for the id of a control session. */
export function uuidV4(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
