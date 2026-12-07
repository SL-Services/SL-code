import { HubOfferError, TEAM_MARKETPLACE, TEAM_PLUGIN } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

// Claude Code clones and updates the marketplace itself.
const MARKETPLACE = TEAM_MARKETPLACE;
const PLUGIN = `${TEAM_PLUGIN}@${MARKETPLACE}`;

type Settings = Record<string, unknown>;
const SettingsJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown), {
  space: 2,
});
const decodeSettings = Schema.decodeEffect(SettingsJson);
const encodeSettings = Schema.encodeEffect(SettingsJson);
const entries = (value: unknown): Settings =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Settings) : {};

const put = (settings: Settings, key: string, value: Settings): Settings => {
  if (Object.keys(value).length > 0) return { ...settings, [key]: value };
  const { [key]: _dropped, ...rest } = settings;
  return rest;
};

/** Claude Code settings with the org's marketplace (org set) or without it (left the Hub). */
export function withTeamMarketplace(settings: Settings, org: string | undefined): Settings {
  const { [MARKETPLACE]: _marketplace, ...marketplaces } = entries(settings.extraKnownMarketplaces);
  const { [PLUGIN]: enabled, ...plugins } = entries(settings.enabledPlugins);
  if (org === undefined) {
    return put(put(settings, "extraKnownMarketplaces", marketplaces), "enabledPlugins", plugins);
  }
  return put(
    put(settings, "extraKnownMarketplaces", {
      ...marketplaces,
      [MARKETPLACE]: {
        source: { source: "github", repo: `${org}/${MARKETPLACE}` },
        autoUpdate: true,
      },
    }),
    "enabledPlugins",
    // A plugin the user turned off stays off.
    { ...plugins, [PLUGIN]: enabled ?? true },
  );
}

const GITHUB_API = "https://api.github.com";
// A skill is a few text files; anything bigger is not what sharing is for.
const MAX_FILES = 100;
const MAX_BYTES = 1_000_000;

/** The org's plugin marketplace, as Claude Code sees it on this machine. */
export class TeamMarketplace extends Context.Service<
  TeamMarketplace,
  {
    /** Registers the marketplace in Claude Code's user settings when this machine joins or leaves a Hub. */
    readonly apply: (org: string | undefined) => Effect.Effect<void>;
    /** Opens a pull request that adds a skill's folder to the team plugin; returns its URL. */
    readonly share: (input: {
      readonly org: string;
      readonly token: string;
      readonly skillFile: string;
    }) => Effect.Effect<string, HubOfferError>;
  }
>()("t3/hub/TeamMarketplace") {}

export const layer = Layer.effect(
  TeamMarketplace,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* HostProcess.HomeDirectory;
    const environment = yield* HostProcess.Environment;
    const configDir = environment.CLAUDE_CONFIG_DIR?.trim() || path.join(home, ".claude");
    const file = path.join(configDir, "settings.json");
    const http = yield* HttpClient.HttpClient;
    const failed = (detail: string) => new HubOfferError({ reason: "share_failed", detail });

    const skillFiles = Effect.fn("TeamMarketplace.skillFiles")(function* (skillFile: string) {
      if (!path.isAbsolute(skillFile) || path.basename(skillFile) !== "SKILL.md") {
        return yield* failed("Only a skill's SKILL.md can be shared.");
      }
      const folder = path.dirname(skillFile);
      const entries = yield* fileSystem.readDirectory(folder, { recursive: true });
      const files: Array<{ readonly path: string; readonly content: Uint8Array }> = [];
      let bytes = 0;
      for (const entry of entries.toSorted()) {
        const segments = entry.split(/[\\/]/);
        if (segments.some((segment) => segment.startsWith("."))) continue;
        const info = yield* fileSystem.stat(path.join(folder, entry));
        if (info.type !== "File") continue;
        const content = yield* fileSystem.readFile(path.join(folder, entry));
        bytes += content.length;
        if (files.length >= MAX_FILES || bytes > MAX_BYTES) {
          return yield* failed("The skill's folder is too large to share.");
        }
        files.push({ path: segments.join("/"), content });
      }
      return { name: path.basename(folder), files };
    });

    return TeamMarketplace.of({
      apply: Effect.fn("TeamMarketplace.apply")(
        function* (org) {
          const text = (yield* fileSystem.exists(file))
            ? yield* fileSystem.readFileString(file)
            : "{}";
          const current = yield* decodeSettings(text);
          const before = yield* encodeSettings(current);
          const after = yield* encodeSettings(withTeamMarketplace(current, org));
          if (after === before) return;
          yield* fileSystem.makeDirectory(configDir, { recursive: true });
          yield* fileSystem.writeFileString(file, `${after}\n`);
        },
        // Joining the Hub never fails on this; a settings file we cannot parse is left alone.
        Effect.catchCause((cause) =>
          Effect.logWarning("team marketplace not written", { cause: Cause.pretty(cause) }),
        ),
      ),
      share: Effect.fn("TeamMarketplace.share")(function* ({ org, token, skillFile }) {
        const skill = yield* skillFiles(skillFile).pipe(
          Effect.catchTags({
            PlatformError: () => failed("The skill's folder could not be read."),
          }),
        );
        const repo = `${org}/${TEAM_MARKETPLACE}`;
        const call = <A, I>(
          schema: Schema.Codec<A, I>,
          method: "GET" | "POST",
          route: string,
          body?: unknown,
        ) =>
          http
            .execute(
              HttpClientRequest.make(method)(`${GITHUB_API}/repos/${repo}${route}`).pipe(
                HttpClientRequest.bearerToken(token),
                HttpClientRequest.setHeader("accept", "application/vnd.github+json"),
                body === undefined ? (request) => request : HttpClientRequest.bodyJsonUnsafe(body),
              ),
            )
            .pipe(
              Effect.flatMap(HttpClientResponse.filterStatusOk),
              Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
              Effect.mapError((error) => {
                const status = error._tag === "HttpClientError" ? error.response?.status : 0;
                return failed(
                  status === 403 || status === 404
                    ? `You need write access to ${repo} to share a skill.`
                    : `GitHub refused the change to ${repo}.`,
                );
              }),
            );
        const sha = Schema.Struct({ sha: Schema.String });
        const { default_branch: base } = yield* call(
          Schema.Struct({ default_branch: Schema.String }),
          "GET",
          "",
        );
        const head = yield* call(Schema.Struct({ object: sha }), "GET", `/git/ref/heads/${base}`);
        const parent = yield* call(
          Schema.Struct({ tree: sha }),
          "GET",
          `/git/commits/${head.object.sha}`,
        );
        const tree = [];
        for (const file of skill.files) {
          const blob = yield* call(sha, "POST", "/git/blobs", {
            content: Buffer.from(file.content).toString("base64"),
            encoding: "base64",
          });
          tree.push({
            path: `plugins/${TEAM_PLUGIN}/skills/${skill.name}/${file.path}`,
            mode: "100644",
            type: "blob",
            sha: blob.sha,
          });
        }
        const title = `feat(skills): share ${skill.name}`;
        const newTree = yield* call(sha, "POST", "/git/trees", {
          base_tree: parent.tree.sha,
          tree,
        });
        const commit = yield* call(sha, "POST", "/git/commits", {
          message: title,
          tree: newTree.sha,
          parents: [head.object.sha],
        });
        const branch = `share/${skill.name}-${yield* Clock.currentTimeMillis}`;
        yield* call(Schema.Struct({ ref: Schema.String }), "POST", "/git/refs", {
          ref: `refs/heads/${branch}`,
          sha: commit.sha,
        });
        const pull = yield* call(Schema.Struct({ html_url: Schema.String }), "POST", "/pulls", {
          title,
          head: branch,
          base,
          body: "Shared from SL Code.",
        });
        return pull.html_url;
      }),
    });
  }),
);
