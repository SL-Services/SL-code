import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

// The org's shared skills, agents and MCP servers: plugin `sl` of the git marketplace
// github.com/<org>/sl-plugins. Claude Code clones and updates it itself.
const MARKETPLACE = "sl-plugins";
const PLUGIN = `sl@${MARKETPLACE}`;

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

/** Registers the org's plugin marketplace in Claude Code's user settings when this machine joins or leaves a Hub. */
export class TeamMarketplace extends Context.Service<
  TeamMarketplace,
  { readonly apply: (org: string | undefined) => Effect.Effect<void> }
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
    });
  }),
);
