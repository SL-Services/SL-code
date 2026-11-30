import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { HubOffers } from "./HubOffers.ts";

export interface HubSkill {
  readonly name: string;
  readonly content: string;
  /** null for an org-level skill */
  readonly project: string | null;
}

// Prefix marks directories this sync owns; anything else in the skills dir is left alone.
const HUB_SKILL_PREFIX = "hub--";

/**
 * Mirrors Hub skills into a Claude Code skills directory (`<dir>/<name>/SKILL.md`),
 * so they are invocable immediately. Hub-owned skills no longer published are removed.
 */
export const applyHubSkills = Effect.fnUntraced(function* (input: {
  readonly skillsDir: string;
  readonly skills: ReadonlyArray<HubSkill>;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}) {
  const { fileSystem, path, skillsDir } = input;
  yield* fileSystem.makeDirectory(skillsDir, { recursive: true });
  const wanted = new Set<string>();
  for (const skill of input.skills) {
    const dirName = `${HUB_SKILL_PREFIX}${skill.name}`;
    wanted.add(dirName);
    const dir = path.join(skillsDir, dirName);
    yield* fileSystem.makeDirectory(dir, { recursive: true });
    yield* fileSystem.writeFileString(path.join(dir, "SKILL.md"), skill.content);
  }
  const existing = yield* fileSystem.readDirectory(skillsDir);
  for (const entry of existing) {
    if (entry.startsWith(HUB_SKILL_PREFIX) && !wanted.has(entry)) {
      yield* fileSystem.remove(path.join(skillsDir, entry), { recursive: true });
    }
  }
  return wanted.size;
});

const HubSkills = Schema.Struct({
  skills: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      content: Schema.String,
      project: Schema.NullOr(Schema.String),
    }),
  ),
});

const SYNC_INTERVAL = "5 minutes";

/**
 * Mirrors the team's skills for the Hub setup saved in the app (or the SL_HUB_* environment
 * variables). Nothing runs until a Hub with an organization is set up.
 * shortcut: polling; move to a Hub WebSocket push later.
 */
export const layerHubSkillSync = Layer.effectDiscard(
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* HostProcess.HomeDirectory;
    const offers = yield* HubOffers;

    const syncOnce = Effect.gen(function* () {
      const config = yield* offers.hubConfig;
      if (config === undefined || config.org === "") return;
      const query = config.project ? `?project=${encodeURIComponent(config.project)}` : "";
      const request = HttpClientRequest.bearerToken(
        HttpClientRequest.get(
          `${config.url.replace(/\/$/, "")}/v1/orgs/${encodeURIComponent(config.org)}/skills${query}`,
        ),
        config.token,
      );
      const response = yield* http
        .execute(request)
        .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
      const { skills } = yield* HttpClientResponse.schemaBodyJson(HubSkills)(response);
      const count = yield* applyHubSkills({
        skillsDir: path.join(home, ".claude", "skills"),
        skills,
        fileSystem,
        path,
      });
      yield* Effect.logDebug("hub skills synced", { count });
    });

    yield* syncOnce.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("hub skill sync failed", { cause: Cause.pretty(cause) }),
      ),
      Effect.repeat(Schedule.spaced(SYNC_INTERVAL)),
      Effect.forkScoped,
    );
  }),
);
