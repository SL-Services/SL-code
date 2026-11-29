// @effect-diagnostics nodeBuiltinImport:off processEnvInEffect:off -- the test builds a real repo and a fake CLI on disk.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { layer as processRunnerLayer } from "../processRunner.ts";
import {
  claudeArgs,
  parseStreamLine,
  runTask,
  type AgentEvent,
  type HubTask,
} from "./TaskRunner.ts";

const layer = processRunnerLayer.pipe(Layer.provideMerge(NodeServices.layer));

const task = (over: Partial<HubTask> = {}): HubTask => ({
  taskId: "11111111-1111-1111-1111-111111111111",
  kind: "delegate",
  project: "web",
  prompt: "add a file",
  hideGlobs: ["**/.env*"],
  ...over,
});

// A stand-in for the `claude` CLI: writes a file in its cwd and prints stream-json.
function fakeClaude(dir: string) {
  const file = NodePath.join(dir, "claude");
  NodeFS.writeFileSync(
    file,
    `#!/bin/sh
echo "$@" > args.txt
echo "key=$ANTHROPIC_API_KEY" > env.txt
echo done > made.txt
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"working"},{"type":"tool_use","name":"Write"}]}}'
echo '{"type":"result","result":"all done","is_error":false}'
`,
  );
  NodeFS.chmodSync(file, 0o755);
  return file;
}

function makeRepo() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sl-task-"));
  const repo = NodePath.join(root, "repo");
  NodeFS.mkdirSync(repo);
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  NodeFS.writeFileSync(NodePath.join(repo, "a.txt"), "a");
  // Plumbing commands run no hooks, so the fixture does not depend on the machine's git setup.
  git("add", ".");
  const tree = git("write-tree").toString().trim();
  const commit = NodeChildProcess.execFileSync("git", ["commit-tree", tree, "-m", "init"], {
    cwd: repo,
    stdio: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    },
  })
    .toString()
    .trim();
  git("update-ref", "refs/heads/main", commit);
  return { root, repo, git };
}

describe("parseStreamLine", () => {
  it("extracts text, tool use and the final result, and ignores noise", () => {
    expect(
      parseStreamLine(
        '{"type":"assistant","message":{"content":[{"type":"text","text":"hi"},{"type":"tool_use","name":"Read"}]}}',
      ),
    ).toEqual([
      { type: "text", text: "hi" },
      { type: "tool", name: "Read" },
    ]);
    expect(parseStreamLine('{"type":"result","result":"ok","is_error":true}')).toEqual([
      { type: "result", text: "ok", isError: true },
    ]);
    expect(parseStreamLine("not json")).toEqual([]);
    expect(parseStreamLine('{"type":"system"}')).toEqual([]);
  });
});

describe("claudeArgs", () => {
  it("keeps Q&A read-only and denies secret reads", () => {
    const args = claudeArgs(task({ kind: "qa" }));
    expect(args).toContain("stream-json");
    expect(args[args.indexOf("--allowedTools") + 1]).toBe("Read,Grep,Glob");
    expect(args[args.indexOf("--disallowedTools") + 1]).toBe("Read(**/.env*)");
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("default");
  });
});

describe("control", () => {
  it("resumes the agent session and also denies edits to secret files", () => {
    const args = claudeArgs(task({ kind: "control" }), "agent-session-1");
    expect(args.slice(args.indexOf("--resume"), args.indexOf("--resume") + 2)).toEqual([
      "--resume",
      "agent-session-1",
    ]);
    expect(args[args.indexOf("--disallowedTools") + 1]).toBe(
      "Read(**/.env*),Edit(**/.env*),Write(**/.env*)",
    );
    expect(claudeArgs(task({ kind: "control" }))).not.toContain("--resume");
  });

  it("reads the agent's session id from its result line", () => {
    expect(
      parseStreamLine(JSON.stringify({ type: "result", result: "ok", session_id: "s-9" })),
    ).toEqual([{ type: "result", text: "ok", isError: false, sessionId: "s-9" }]);
  });

  it.effect("works in the owner's own checkout, with no worktree and no commit", () =>
    Effect.gen(function* () {
      const { root, repo } = makeRepo();
      const outcome = yield* runTask({
        task: task({ kind: "control" }),
        repoDir: repo,
        command: fakeClaude(root),
        onEvent: () => {},
      });
      expect(outcome.status).toBe("done");
      expect(outcome.branch).toBeUndefined();
      expect(NodeFS.existsSync(NodePath.join(root, ".sl-agent-tasks"))).toBe(false);
      expect(NodeFS.existsSync(NodePath.join(repo, "made.txt"))).toBe(true);
    }).pipe(Effect.provide(layer)),
  );
});

describe("runTask", () => {
  it.effect("delegation works in an isolated worktree on agent-task/<id> and commits there", () =>
    Effect.gen(function* () {
      const { root, repo, git } = makeRepo();
      const events: Array<AgentEvent> = [];
      process.env.ANTHROPIC_API_KEY = "sk-should-not-leak";

      const outcome = yield* runTask({
        task: task(),
        repoDir: repo,
        command: fakeClaude(root),
        onEvent: (e) => events.push(e),
      });

      const worktree = NodePath.join(root, ".sl-agent-tasks", `repo-${task().taskId}`);
      expect(outcome).toMatchObject({
        status: "done",
        branch: `agent-task/${task().taskId}`,
      });
      expect(outcome.result.startsWith("all done")).toBe(true);
      expect(NodeFS.existsSync(NodePath.join(worktree, "made.txt"))).toBe(true);
      expect(events.map((e) => e.type)).toEqual(["text", "tool", "result"]);
      expect(NodeFS.existsSync(NodePath.join(repo, "made.txt"))).toBe(false); // owner's checkout untouched
      expect(NodeFS.readFileSync(NodePath.join(worktree, "env.txt"), "utf8").trim()).toBe("key="); // subscription auth
      // Either the work is committed on its branch, or a local git rule refused and the result says so.
      const subject = git("log", "-1", "--format=%s", `agent-task/${task().taskId}`)
        .toString()
        .trim();
      expect(
        subject === `agent task ${task().taskId}` || outcome.result.includes("[commit refused"),
      ).toBe(true);
      expect(git("branch", "--show-current").toString().trim()).toBe("main");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("Q&A runs in the repo itself without creating a worktree or branch", () =>
    Effect.gen(function* () {
      const { root, repo, git } = makeRepo();
      const outcome = yield* runTask({
        task: task({ kind: "qa" }),
        repoDir: repo,
        command: fakeClaude(root),
        onEvent: () => {},
      });
      expect(outcome.status).toBe("done");
      expect(outcome.branch).toBeUndefined();
      expect(git("branch", "--list", "agent-task/*").toString().trim()).toBe("");
    }).pipe(Effect.provide(layer)),
  );
});
