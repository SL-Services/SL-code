import { describe, expect, it } from "vite-plus/test";

import { skillOrigin, sortSkills } from "./skillsSettings.logic";

describe("skillOrigin", () => {
  it("names the scope each skill comes from", () => {
    expect(skillOrigin({ name: "sl:commit", scope: "user" })).toEqual({ kind: "team" });
    expect(skillOrigin({ name: "docs:review", scope: "project" })).toEqual({
      kind: "plugin",
      plugin: "docs",
    });
    expect(skillOrigin({ name: "deploy", scope: "project" })).toEqual({ kind: "project" });
    expect(skillOrigin({ name: "deploy", scope: "repo" })).toEqual({ kind: "project" });
    expect(skillOrigin({ name: "grill-me", scope: "user" })).toEqual({ kind: "global" });
    expect(skillOrigin({ name: "grill-me" })).toEqual({ kind: "global" });
    expect(skillOrigin({ name: "imagegen", scope: "system" })).toEqual({ kind: "built-in" });
  });
});

describe("sortSkills", () => {
  it("puts team skills first, then project, global, plugins and built-ins, each by name", () => {
    const names = sortSkills([
      { name: "imagegen", scope: "system" },
      { name: "zeta", scope: "user" },
      { name: "docs:review", scope: "user" },
      { name: "deploy", scope: "project" },
      { name: "sl:commit", scope: "user" },
      { name: "alpha", scope: "user" },
    ]).map((skill) => skill.name);
    expect(names).toEqual(["sl:commit", "deploy", "alpha", "zeta", "docs:review", "imagegen"]);
  });
});
