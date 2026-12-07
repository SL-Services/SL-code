import { NodeFileSystem, NodePath } from "@effect/platform-node";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { HttpClient, HttpClientResponse } from "effect/http";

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
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("registering never calls GitHub")),
        ),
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

describe("TeamMarketplace.share", () => {
  const github = (status = 200) => {
    const calls: Array<{ method: string; path: string; body: unknown }> = [];
    const replies: Record<string, unknown> = {
      "GET /repos/acme/sl-plugins": { default_branch: "main" },
      "GET /repos/acme/sl-plugins/git/ref/heads/main": { object: { sha: "c0" } },
      "GET /repos/acme/sl-plugins/git/commits/c0": { tree: { sha: "t0" } },
      "POST /repos/acme/sl-plugins/git/blobs": { sha: "b1" },
      "POST /repos/acme/sl-plugins/git/trees": { sha: "t1" },
      "POST /repos/acme/sl-plugins/git/commits": { sha: "c1" },
      "POST /repos/acme/sl-plugins/git/refs": { ref: "refs/heads/x" },
      "POST /repos/acme/sl-plugins/pulls": {
        html_url: "https://github.com/acme/sl-plugins/pull/7",
      },
    };
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        const path = new URL(request.url).pathname;
        const body =
          request.body._tag === "Uint8Array"
            ? JSON.parse(new TextDecoder().decode(request.body.body))
            : undefined;
        calls.push({ method: request.method, path, body });
        expect(request.headers.authorization).toBe("Bearer gh-token");
        return HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify(replies[`${request.method} ${path}`] ?? {}), { status }),
        );
      }),
    );
    return { calls, client };
  };

  const withSkill = <A, E, R>(
    run: (skillFile: string, marketplace: TeamMarketplace["Service"]) => Effect.Effect<A, E, R>,
    client: HttpClient.HttpClient,
  ) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped();
      const skill = path.join(root, "deploy");
      yield* fileSystem.makeDirectory(path.join(skill, "scripts"), { recursive: true });
      yield* fileSystem.writeFileString(path.join(skill, "SKILL.md"), "---\nname: deploy\n---\n");
      yield* fileSystem.writeFileString(path.join(skill, "scripts", "run.sh"), "echo go\n");
      yield* fileSystem.writeFileString(path.join(skill, ".DS_Store"), "junk");
      const marketplace = yield* TeamMarketplace.pipe(
        Effect.provide(layer),
        Effect.provideService(HostProcess.Environment, { CLAUDE_CONFIG_DIR: root }),
        Effect.provideService(HostProcess.HomeDirectory, root),
        Effect.provideService(HttpClient.HttpClient, client),
      );
      return yield* run(path.join(skill, "SKILL.md"), marketplace);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)));

  it.effect("opens a pull request that adds the skill's folder to the team plugin", () => {
    const { calls, client } = github();
    return withSkill(
      (skillFile, marketplace) =>
        Effect.gen(function* () {
          const url = yield* marketplace.share({ org: "acme", token: "gh-token", skillFile });
          expect(url).toBe("https://github.com/acme/sl-plugins/pull/7");
          const tree = calls.find((call) => call.path.endsWith("/git/trees"))?.body;
          expect(tree).toEqual({
            base_tree: "t0",
            tree: [
              {
                path: "plugins/sl/skills/deploy/SKILL.md",
                mode: "100644",
                type: "blob",
                sha: "b1",
              },
              {
                path: "plugins/sl/skills/deploy/scripts/run.sh",
                mode: "100644",
                type: "blob",
                sha: "b1",
              },
            ],
          });
          const ref = calls.find((call) => call.path.endsWith("/git/refs"))?.body;
          expect(ref).toMatchObject({ sha: "c1" });
          const pull = calls.find((call) => call.path.endsWith("/pulls"))?.body;
          expect(pull).toMatchObject({ base: "main", title: "feat(skills): share deploy" });
          expect((pull as { head: string }).head).toBe((ref as { ref: string }).ref.slice(11));
        }),
      client,
    );
  });

  it.effect("refuses a file that is not a skill and says when GitHub refuses", () => {
    const refused = github(404);
    return withSkill(
      (skillFile, marketplace) =>
        Effect.gen(function* () {
          const notSkill = yield* marketplace
            .share({
              org: "acme",
              token: "gh-token",
              skillFile: skillFile.replace("SKILL.md", "x"),
            })
            .pipe(Effect.flip);
          expect(notSkill.reason).toBe("share_failed");
          expect(refused.calls).toEqual([]);
          const denied = yield* marketplace
            .share({ org: "acme", token: "gh-token", skillFile })
            .pipe(Effect.flip);
          expect(denied.detail).toContain("acme/sl-plugins");
        }),
      refused.client,
    );
  });
});
