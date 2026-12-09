import * as Effect from "effect/Effect";

import { ProcessRunner } from "../processRunner.ts";

export interface HubTask {
  readonly taskId: string;
  readonly project: string | null;
  readonly prompt: string;
  readonly hideGlobs: ReadonlyArray<string>;
}

export interface TaskOutcome {
  readonly status: "done" | "failed";
  readonly result: string;
}

export type AgentEvent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "tool"; readonly name: string }
  | { readonly type: "result"; readonly text: string; readonly isError: boolean };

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
      { type: "result", text: String(message.result ?? ""), isError: message.is_error === true },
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

/** Headless Claude Code invocation, read-only, with secret globs denied for reads. */
export function claudeArgs(task: HubTask): ReadonlyArray<string> {
  return [
    "-p",
    task.prompt,
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-mode",
    "default",
    "--allowedTools",
    READ_ONLY_TOOLS.join(","),
    ...(task.hideGlobs.length === 0
      ? []
      : ["--disallowedTools", task.hideGlobs.map((glob) => `Read(${glob})`).join(",")]),
  ];
}

// An API key in the environment would silently switch the CLI off the user's subscription.
// ProcessRunner merges `env` over the parent environment, so the variables are blanked, not deleted.
const SUBSCRIPTION_ENV: NodeJS.ProcessEnv = { ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "" };

export const runTask = Effect.fnUntraced(function* (input: {
  readonly task: HubTask;
  readonly repoDir: string;
  /** The `claude` binary; overridable for tests. */
  readonly command?: string;
  readonly onEvent: (event: AgentEvent) => void;
}) {
  const runner = yield* ProcessRunner;
  let buffered = "";
  let final: { text: string; isError: boolean } | null = null;
  const decoder = new TextDecoder();
  const handleLine = (line: string) => {
    for (const event of parseStreamLine(line)) {
      if (event.type === "result") final = { text: event.text, isError: event.isError };
      input.onEvent(event);
    }
  };

  const run = yield* runner.run({
    command: input.command ?? "claude",
    args: claudeArgs(input.task),
    cwd: input.repoDir,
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

  const result = final as { text: string; isError: boolean } | null;
  return {
    status: run.code === 0 && result !== null && !result.isError ? "done" : "failed",
    result: result?.text ?? run.stderr.trim(),
  } as TaskOutcome;
});
