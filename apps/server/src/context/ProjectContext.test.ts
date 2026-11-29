import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { aggregateDirs } from "./ExpertIndex.ts";
import { assembleProjectContext, SHARED_CONTEXT_DIR } from "./ProjectContext.ts";

const layer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);

describe("assembleProjectContext", () => {
  it.effect("layers shared then personal, and omits personal when disabled", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped();
      const personalDir = path.join(root, "personal");
      yield* fileSystem.makeDirectory(path.join(root, SHARED_CONTEXT_DIR), { recursive: true });
      yield* fileSystem.makeDirectory(personalDir, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(root, SHARED_CONTEXT_DIR, "adr.md"),
        "Use Effect.",
      );
      yield* fileSystem.writeFileString(path.join(personalDir, "me.md"), "My branch: wip.");

      const both = yield* assembleProjectContext({ cwd: root, personalDir, fileSystem, path });
      expect(both).toContain("Use Effect.");
      expect(both!.indexOf("Use Effect.")).toBeLessThan(both!.indexOf("My branch: wip."));

      const sharedOnly = yield* assembleProjectContext({
        cwd: root,
        personalDir: null,
        fileSystem,
        path,
      });
      expect(sharedOnly).not.toContain("My branch");
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("returns undefined when no context exists", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped();
      expect(
        yield* assembleProjectContext({ cwd: root, personalDir: null, fileSystem, path }),
      ).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});

describe("aggregateDirs", () => {
  it("counts a commit once per directory, at depth one and two", () => {
    const log = [
      "@",
      "apps/web/a.ts",
      "apps/web/b.ts",
      "README.md",
      "@",
      "apps/server/x.ts",
      "@",
      "apps/web/src/c.ts",
      "",
    ].join("\n");
    expect(aggregateDirs(log)).toEqual({
      apps: 3,
      "apps/web": 2,
      "apps/server": 1,
    });
  });
});
