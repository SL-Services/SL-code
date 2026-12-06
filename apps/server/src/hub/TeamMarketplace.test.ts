import { NodeFileSystem, NodePath } from "@effect/platform-node";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { TeamMarketplace, layer, withTeamMarketplace } from "./TeamMarketplace.ts";

const team = {
  extraKnownMarketplaces: {
    "sl-plugins": { source: { source: "github", repo: "acme/sl-plugins" }, autoUpdate: true },
  },
  enabledPlugins: { "sl@sl-plugins": true },
};

describe("withTeamMarketplace", () => {
  it("registers the org's marketplace and turns its plugin on", () => {
    expect(withTeamMarketplace({ model: "opus" }, "acme")).toEqual({ model: "opus", ...team });
  });

  it("follows a new org and keeps the user's own choices", () => {
    const settings = {
      extraKnownMarketplaces: {
        mine: { source: { source: "github", repo: "me/tools" } },
        "sl-plugins": { source: { source: "github", repo: "old/sl-plugins" } },
      },
      enabledPlugins: { "sl@sl-plugins": false, "fmt@mine": true },
    };
    expect(withTeamMarketplace(settings, "acme")).toEqual({
      extraKnownMarketplaces: {
        mine: { source: { source: "github", repo: "me/tools" } },
        "sl-plugins": team.extraKnownMarketplaces["sl-plugins"],
      },
      enabledPlugins: { "sl@sl-plugins": false, "fmt@mine": true },
    });
  });

  it("removes only the team's entries when the machine leaves the Hub", () => {
    expect(withTeamMarketplace({ model: "opus", ...team }, undefined)).toEqual({ model: "opus" });
    expect(
      withTeamMarketplace({ ...team, enabledPlugins: { "fmt@mine": true } }, undefined),
    ).toEqual({ enabledPlugins: { "fmt@mine": true } });
  });
});

describe("TeamMarketplace", () => {
  it.effect("writes Claude Code's user settings and leaves a broken file alone", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const configDir = yield* fileSystem.makeTempDirectoryScoped();
      const file = path.join(configDir, "settings.json");
      const marketplace = yield* TeamMarketplace.pipe(
        Effect.provide(layer),
        Effect.provideService(HostProcess.Environment, { CLAUDE_CONFIG_DIR: configDir }),
        Effect.provideService(HostProcess.HomeDirectory, path.join(configDir, "home")),
      );

      yield* marketplace.apply("acme");
      expect(JSON.parse(yield* fileSystem.readFileString(file))).toEqual(team);

      yield* marketplace.apply(undefined);
      expect(JSON.parse(yield* fileSystem.readFileString(file))).toEqual({});

      yield* fileSystem.writeFileString(file, "{ not json");
      yield* marketplace.apply("acme");
      expect(yield* fileSystem.readFileString(file)).toBe("{ not json");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer))),
  );
});
