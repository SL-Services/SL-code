import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { aggregateDirs } from "./ExpertIndex.ts";
import {
  assembleProjectContext,
  keepsPersonalContext,
  SHARED_CONTEXT_DIR,
} from "./ProjectContext.ts";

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

describe("keepsPersonalContext", () => {
  const lineage = { parentThreadId: null, rootThreadId: ThreadId.make("t-1") };
  const own = { lineage: { ...lineage, relationshipToParent: null } };
  const link = (access?: "approval-required" | "full-access") => ({
    sessionId: "s-1",
    label: "Ada's laptop",
    ...(access === undefined ? {} : { access }),
  });

  it("keeps the owner's notes in their own threads and links from their own devices", () => {
    expect(keepsPersonalContext(own)).toBe(true);
    expect(keepsPersonalContext({ ...own, linkOrigin: link("full-access") })).toBe(true);
  });

  it("leaves them out of work a teammate's supervised link started, and of subagents", () => {
    expect(keepsPersonalContext({ ...own, linkOrigin: link("approval-required") })).toBe(false);
    expect(keepsPersonalContext({ ...own, linkOrigin: link() })).toBe(false);
    expect(
      keepsPersonalContext({ lineage: { ...lineage, relationshipToParent: "subagent" } }),
    ).toBe(false);
  });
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
