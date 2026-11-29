import { describe, expect, it } from "vite-plus/test";

import {
  COMMANDS,
  offerMessage,
  parseInteraction,
  resolveTaskId,
  tasksText,
  updateText,
  uuidV4,
} from "./discordActions.ts";

const command = (name: string, options: Record<string, string>) => ({
  id: "1",
  token: "t",
  type: 2,
  data: { name, options: Object.entries(options).map(([key, value]) => ({ name: key, value })) },
});

describe("discord commands", () => {
  it("turns slash commands into Hub requests", () => {
    expect(
      parseInteraction(command("control", { to: "bob", project: "web", prompt: " run tests " })),
    ).toEqual({
      type: "create",
      input: { to: "bob", kind: "control", prompt: "run tests", project: "web" },
    });
    expect(parseInteraction(command("ask", { to: "bob", prompt: "why?" }))).toEqual({
      type: "create",
      input: { to: "bob", kind: "qa", prompt: "why?" },
    });
    // Delegation and control act inside a project, so one is required.
    expect(parseInteraction(command("delegate", { to: "bob", prompt: "fix" })).type).toBe(
      "invalid",
    );
    expect(parseInteraction(command("stop", { task: "ab12" }))).toEqual({
      type: "stop",
      task: "ab12",
    });
    expect(parseInteraction(command("tasks", {})).type).toBe("tasks");
    expect(parseInteraction(command("nope", {})).type).toBe("invalid");
  });

  it("reads the Accept and Refuse buttons", () => {
    const button = (custom_id: string) => ({ id: "1", token: "t", type: 3, data: { custom_id } });
    expect(parseInteraction(button("offer:accept:abc"))).toEqual({
      type: "respond",
      taskId: "abc",
      accept: true,
    });
    expect(parseInteraction(button("offer:refuse:abc"))).toMatchObject({ accept: false });
    expect(parseInteraction(button("offer:maybe:abc")).type).toBe("invalid");
  });

  it("declares every command Discord is told about", () => {
    expect(COMMANDS.map((entry) => entry.name)).toEqual([
      "delegate",
      "control",
      "ask",
      "stop",
      "tasks",
    ]);
  });

  it("resolves a task from an unambiguous prefix", () => {
    const ids = ["abc12345-1", "abd99999-2", "zzz00000-3"];
    expect(resolveTaskId("zzz", ids)).toBe("zzz00000-3");
    expect(resolveTaskId("ab", ids)).toBeUndefined();
    expect(resolveTaskId("abc12345-1", ids)).toBe("abc12345-1");
    expect(resolveTaskId("nope", ids)).toBeUndefined();
  });

  it("asks for control with a warning and two buttons", () => {
    const message = offerMessage({
      taskId: "t-1",
      from: "ada",
      kind: "control",
      project: "web",
      prompt: "refactor",
    });
    expect(message.content).toContain("control your agent");
    expect(message.content).toContain("your own checkout");
    expect(message.components[0]?.components.map((button) => button.custom_id)).toEqual([
      "offer:accept:t-1",
      "offer:refuse:t-1",
    ]);
  });

  it("keeps every message under Discord's limit", () => {
    const long = "x".repeat(5000);
    expect(
      updateText({
        taskId: "t-1",
        to: "bob",
        kind: "delegate",
        project: null,
        prompt: "p",
        status: "done",
        result: long,
        branch: "agent-task/t-1",
        output: "",
      }).length,
    ).toBeLessThan(2000);
    expect(
      offerMessage({ taskId: "t", from: "a", project: null, prompt: long }).content.length,
    ).toBeLessThan(2000);
    expect(tasksText({ sent: [], running: [], offers: [] })).toBe("Nothing yet.");
  });

  it("makes version 4 UUIDs", () => {
    expect(uuidV4()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });
});
