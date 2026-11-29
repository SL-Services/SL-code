import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { applyHubSkills } from "./SkillSync.ts";

describe("applyHubSkills", () => {
  it.effect("writes skills, removes stale hub ones, keeps the user's own", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const skillsDir = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.makeDirectory(path.join(skillsDir, "mine"));
      yield* fileSystem.makeDirectory(path.join(skillsDir, "hub--old"));

      const count = yield* applyHubSkills({
        skillsDir,
        skills: [{ name: "review", content: "---\nname: review\n---", project: null }],
        fileSystem,
        path,
      });

      expect(count).toBe(1);
      expect(
        yield* fileSystem.readFileString(path.join(skillsDir, "hub--review", "SKILL.md")),
      ).toContain("review");
      expect((yield* fileSystem.readDirectory(skillsDir)).toSorted()).toEqual([
        "hub--review",
        "mine",
      ]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer))),
  );
});
