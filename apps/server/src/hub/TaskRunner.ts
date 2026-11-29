import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { ProcessRunner } from "../processRunner.ts";

export interface HubTask {
  readonly taskId: string;
  readonly kind: "qa" | "delegate" | "control";
  /** Instructions of one control session share it, so the agent keeps its conversation. */
  readonly session?: string | null;
  readonly project: string | null;
  readonly prompt: string;
  readonly hideGlobs: ReadonlyArray<string>;
}

export interface TaskOutcome {
  readonly status: "done" | "failed";
  readonly result: string;
  readonly branch?: string;
  /** The agent's own session id, to resume the next instruction of a control session. */
  readonly sessionId?: string;
}

export type AgentEvent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "tool"; readonly name: string }
  | {
      readonly type: "result";
      readonly text: string;
      readonly isError: boolean;
      readonly sessionId?: string;
    };

/** One line of `claude -p --output-format stream-json`; anything unrecognised is skipped. */
export function parseStreamLine(line: string): ReadonlyArray<AgentEvent> {
  let message: any;
  try {
    message = JSON.parse(line);
  } catch {
    return [];
  }
  if (message?.type === "result") {
    return [
      {
        type: "result",
        text: String(message.result ?? ""),
        isError: message.is_error === true,
        ...(typeof message.session_id === "string" ? { sessionId: message.session_id } : {}),
      },
    ];
  }
  if (message?.type !== "assistant" || !Array.isArray(message.message?.content)) return [];
  return message.message.content.flatMap((block: any): Array<AgentEvent> =>
    block?.type === "text" && typeof block.text === "string"
      ? [{ type: "text", text: block.text }]
      : block?.type === "tool_use"
        ? [{ type: "tool", name: String(block.name) }]
        : [],
  );
}

const READ_ONLY_TOOLS = ["Read", "Grep", "Glob"];
const WORK_TOOLS = ["Read", "Grep", "Glob", "Edit", "Write", "Bash"];

/**
 * Headless Claude Code invocation. Q&A gets read-only tools; delegated work may edit and run
 * commands, but only inside its worktree and only after the owner accepted it. Control works in
 * the owner's own checkout, as the owner allowed for that project. Secret globs are denied for
 * reads in every mode, and for edits too when a teammate is in the owner's real checkout.
 */
export function claudeArgs(task: HubTask, resume?: string): ReadonlyArray<string> {
  return [
    "-p",
    task.prompt,
    ...(resume === undefined ? [] : ["--resume", resume]),
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-mode",
    task.kind === "qa" ? "default" : "acceptEdits",
    "--allowedTools",
    (task.kind === "qa" ? READ_ONLY_TOOLS : WORK_TOOLS).join(","),
    ...(task.hideGlobs.length === 0
      ? []
      : [
          "--disallowedTools",
          task.hideGlobs
            .flatMap((glob) =>
              task.kind === "control"
                ? [`Read(${glob})`, `Edit(${glob})`, `Write(${glob})`]
                : [`Read(${glob})`],
            )
            .join(","),
        ]),
  ];
}

// An API key in the environment would silently switch the CLI off the user's subscription.
// ProcessRunner merges `env` over the parent environment, so the variables are blanked, not deleted.
const SUBSCRIPTION_ENV: NodeJS.ProcessEnv = { ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "" };

const AGENT_IDENTITY = ["-c", "user.name=SL Code Agent", "-c", "user.email=agent@sl-code.local"];

export const runTask = Effect.fnUntraced(function* (input: {
  readonly task: HubTask;
  readonly repoDir: string;
  /** The `claude` binary; overridable for tests. */
  readonly command?: string;
  /** The agent session a control instruction continues. */
  readonly resume?: string;
  readonly onEvent: (event: AgentEvent) => void;
}) {
  const runner = yield* ProcessRunner;
  const path = yield* Path.Path;
  const { task, repoDir } = input;
  const git = (cwd: string, args: ReadonlyArray<string>) =>
    runner.run({ command: "git", args: [...AGENT_IDENTITY, ...args], cwd, timeout: "60 seconds" });

  let cwd = repoDir;
  let branch: string | undefined;
  if (task.kind === "delegate") {
    // Next to the repo, never inside it, so the owner's checkout stays untouched.
    branch = `agent-task/${task.taskId}`;
    cwd = path.join(
      path.dirname(repoDir),
      ".sl-agent-tasks",
      `${path.basename(repoDir)}-${task.taskId}`,
    );
    const added = yield* git(repoDir, ["worktree", "add", "-b", branch, cwd, "HEAD"]);
    if (added.code !== 0)
      return { status: "failed", result: `worktree failed: ${added.stderr.trim()}` } as TaskOutcome;
  }

  let buffered = "";
  let final: { text: string; isError: boolean; sessionId?: string } | null = null;
  const decoder = new TextDecoder();
  const handleLine = (line: string) => {
    for (const event of parseStreamLine(line)) {
      if (event.type === "result") {
        final = {
          text: event.text,
          isError: event.isError,
          ...(event.sessionId === undefined ? {} : { sessionId: event.sessionId }),
        };
      }
      input.onEvent(event);
    }
  };

  const run = yield* runner.run({
    command: input.command ?? "claude",
    args: claudeArgs(task, input.resume),
    cwd,
    env: SUBSCRIPTION_ENV,
    timeout: "30 minutes",
    outputMode: "truncate",
    onStdoutChunk: (chunk) => {
      buffered += decoder.decode(chunk, { stream: true });
      const lines = buffered.split("\n");
      buffered = lines.pop() ?? "";
      lines.forEach(handleLine);
    },
  });
  if (buffered.trim() !== "") handleLine(buffered);

  const ok = run.code === 0 && final !== null && !(final as { isError: boolean }).isError;
  const text = (final as { text: string } | null)?.text ?? run.stderr.trim();
  const sessionId = (final as { sessionId?: string } | null)?.sessionId;
  let note = "";
  if (task.kind === "delegate") {
    // Leave the work on its branch so the owner and requester can review, push or discard it.
    const changes = yield* git(cwd, ["status", "--porcelain"]);
    if (changes.stdout.trim() !== "") {
      yield* git(cwd, ["add", "-A"]);
      const commit = yield* git(cwd, ["commit", "-m", `agent task ${task.taskId}`]);
      // Local git rules belong to the owner; if one refuses the commit, the work stays in the worktree.
      if (commit.code !== 0) note = `\n\n[commit refused; changes are uncommitted in ${cwd}]`;
    }
  }
  return {
    status: ok ? "done" : "failed",
    result: text + note,
    ...(branch === undefined ? {} : { branch }),
    ...(sessionId === undefined ? {} : { sessionId }),
  } as TaskOutcome;
});
