import {
  HubOfferError,
  HubMember,
  HubSkill,
  type DiscordConfigInput,
  type HubConfigInput,
  type HubStatus,
  type DiscordStatus,
  type HubPolicyInput,
  type HubRunningTask,
  type HubSkillPublishInput,
  type HubSkillsResult,
  HubHistoryResult,
  HubPoliciesResult,
  type HubOffer,
  type HubOffersListResult,
  type HubMembersResult,
  type HubSentTask,
  type HubSentTasksResult,
  type HubTaskCreateInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { ProcessRunner } from "../processRunner.ts";
import * as TeamMarketplace from "./TeamMarketplace.ts";

/** How this machine reaches the Hub, as the relay, skill sync and requests run it. */
export interface HubConfig {
  readonly url: string;
  readonly token: string;
  readonly org: string;
  readonly project: string;
  readonly repos: Readonly<Record<string, string>>;
  readonly controlProjects: ReadonlyArray<string>;
  readonly login?: string | undefined;
}
const HUB_SECRET = "hub-config";
const HubStored = Schema.fromJsonString(
  Schema.Struct({
    url: Schema.String,
    token: Schema.String,
    login: Schema.optional(Schema.String),
    org: Schema.String,
    project: Schema.String,
    repos: Schema.Record(Schema.String, Schema.String),
    controlProjects: Schema.Array(Schema.String),
  }),
);
const decodeHub = Schema.decodeOption(HubStored);
const encodeHub = Schema.encodeEffect(HubStored);
const PROJECT_NAME = /^[a-z0-9-]+$/;

/** The Discord bot's settings as the bridge runs them. */
export interface DiscordConfig {
  readonly token: string;
  readonly allowed: ReadonlyArray<string>;
  readonly channel: string;
  readonly guild: string;
}
const DISCORD_SECRET = "discord-config";
const DiscordStored = Schema.fromJsonString(
  Schema.Struct({
    token: Schema.String,
    allowed: Schema.Array(Schema.String),
    channel: Schema.String,
    guild: Schema.String,
  }),
);
const decodeDiscord = Schema.decodeOption(DiscordStored);
const encodeDiscord = Schema.encodeEffect(DiscordStored);
const SNOWFLAKE = /^\d{15,25}$/;

/** Streamed output kept per sent task: enough to see what the colleague's agent is doing. */
const MAX_OUTPUT = 8_000;

/**
 * The Hub as this machine sees it: delegated tasks colleagues offered (until their owner answers),
 * the org's members, and the tasks this machine sent. Offers are held in memory: the Hub keeps
 * them itself and the relay reloads them after a restart. Sent tasks are kept for this run only.
 */
export class HubOffers extends Context.Service<
  HubOffers,
  {
    readonly list: Effect.Effect<HubOffersListResult>;
    readonly add: (offer: HubOffer) => Effect.Effect<void>;
    readonly replaceAll: (offers: ReadonlyArray<HubOffer>) => Effect.Effect<void>;
    readonly remove: (taskId: string) => Effect.Effect<void>;
    readonly members: Effect.Effect<HubMembersResult, HubOfferError>;
    readonly skills: Effect.Effect<HubSkillsResult, HubOfferError>;
    readonly publishSkill: (
      input: HubSkillPublishInput,
    ) => Effect.Effect<{ name: string; version: number }, HubOfferError>;
    /** The relay reports each teammate task it starts and ends here, so the owner can see and stop it. */
    readonly markRunning: (task: {
      readonly taskId: string;
      readonly kind: HubRunningTask["kind"];
      readonly project: string | null;
      readonly from?: string | undefined;
    }) => Effect.Effect<void>;
    readonly unmarkRunning: (taskId: string) => Effect.Effect<void>;
    readonly policies: Effect.Effect<HubPoliciesResult, HubOfferError>;
    readonly setPolicy: (input: HubPolicyInput) => Effect.Effect<void, HubOfferError>;
    readonly history: Effect.Effect<HubHistoryResult, HubOfferError>;
    /** Stops a task that has not finished, whichever side of it this machine is. */
    readonly cancel: (taskId: string) => Effect.Effect<void, HubOfferError>;
    /** What the bridge runs: the setup saved in the app, else the server's environment variables. */
    readonly discordConfig: Effect.Effect<DiscordConfig | undefined>;
    readonly discordStatus: Effect.Effect<DiscordStatus>;
    readonly setDiscord: (input: DiscordConfigInput) => Effect.Effect<void, HubOfferError>;
    readonly clearDiscord: Effect.Effect<void, HubOfferError>;
    readonly setDiscordConnection: (state: DiscordStatus["connection"]) => Effect.Effect<void>;
    /** The setup the relay, skill sync and requests run: saved in the app, else the environment. */
    readonly hubConfig: Effect.Effect<HubConfig | undefined>;
    readonly hubStatus: Effect.Effect<HubStatus>;
    readonly setHub: (input: HubConfigInput) => Effect.Effect<void, HubOfferError>;
    readonly clearHub: Effect.Effect<void, HubOfferError>;
    readonly listSent: Effect.Effect<HubSentTasksResult>;
    readonly create: (input: HubTaskCreateInput) => Effect.Effect<HubSentTask, HubOfferError>;
    /** Applies a status change the Hub relayed for a task this machine sent. */
    readonly updateSent: (
      taskId: string,
      patch: { status: string; result?: string | null; branch?: string | null },
    ) => Effect.Effect<void>;
    readonly appendSentOutput: (taskId: string, chunk: string) => Effect.Effect<void>;
    readonly respond: (input: {
      readonly taskId: string;
      readonly accept: boolean;
    }) => Effect.Effect<"accepted" | "refused", HubOfferError>;
  }
>()("t3/hub/HubOffers") {}

export const layer = Layer.effect(
  HubOffers,
  Effect.gen(function* () {
    const {
      SL_HUB_URL: envHubUrl,
      SL_HUB_TOKEN: envHubToken,
      SL_HUB_ORG: envHubOrg,
      SL_HUB_PROJECT: envSkillProject,
      SL_HUB_REPOS: envRepos,
      SL_HUB_CONTROL_PROJECTS: envControl,
      GH_TOKEN: envGhToken,
      GITHUB_TOKEN: envGithubToken,
    } = process.env;
    // These follow the saved setup, so a change in the app reaches every request at once.
    let hubUrl: string | undefined = envHubUrl;
    let token: string | undefined = envHubToken;
    let org: string | undefined = envHubOrg;
    let skillProject: string | undefined = envSkillProject;
    let configured = Boolean(hubUrl && token);
    const http = yield* HttpClient.HttpClient;
    const runner = yield* ProcessRunner;
    const marketplace = yield* TeamMarketplace.TeamMarketplace;
    const offers = yield* Ref.make(new Map<string, HubOffer>());
    const sent = yield* Ref.make(new Map<string, HubSentTask>());
    const running = yield* Ref.make(new Map<string, HubRunningTask>());
    const discordConnection = yield* Ref.make<DiscordStatus["connection"]>("off");
    // Without a secret store (tests, embedded use) the setup lives in memory only.
    const secretStore = yield* Effect.serviceOption(ServerSecretStore.ServerSecretStore);
    const discordMemory = yield* Ref.make<DiscordConfig | undefined>(undefined);
    const savedDiscord: Effect.Effect<DiscordConfig | undefined> = Option.match(secretStore, {
      onNone: () => Ref.get(discordMemory),
      onSome: (store) =>
        store.get(DISCORD_SECRET).pipe(
          Effect.map((bytes) =>
            Option.flatMap(bytes, (found) => decodeDiscord(new TextDecoder().decode(found))).pipe(
              Option.getOrUndefined,
            ),
          ),
          Effect.orElseSucceed(() => undefined),
        ),
    });
    const environmentDiscord = (): DiscordConfig | undefined => {
      const { SL_DISCORD_TOKEN: envToken, SL_DISCORD_ALLOWED: envAllowed } = process.env;
      const allowed = (envAllowed ?? "")
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean);
      return envToken && allowed.length > 0
        ? {
            token: envToken,
            allowed,
            channel: process.env.SL_DISCORD_CHANNEL ?? "",
            guild: process.env.SL_DISCORD_GUILD ?? "",
          }
        : undefined;
    };
    let base = hubUrl?.replace(/\/$/, "") ?? "";

    const patchSent = (taskId: string, change: (task: HubSentTask) => HubSentTask) =>
      Ref.update(sent, (current) => {
        const task = current.get(taskId);
        return task === undefined ? current : new Map(current).set(taskId, change(task));
      });

    // Teams and tasks go through an org, so these need SL_HUB_ORG on top of the Hub's URL and token.
    const orgPath = () => `${base}/v1/orgs/${encodeURIComponent(org ?? "")}`;
    const ready = () =>
      configured && org
        ? Effect.void
        : Effect.fail(new HubOfferError({ reason: "not_configured" }));

    const remove = (taskId: string) =>
      Ref.update(offers, (current) => {
        const next = new Map(current);
        next.delete(taskId);
        return next;
      });

    const hubMemory = yield* Ref.make<HubConfig | undefined>(undefined);
    const savedHub: Effect.Effect<HubConfig | undefined> = Option.match(secretStore, {
      onNone: () => Ref.get(hubMemory),
      onSome: (store) =>
        store.get(HUB_SECRET).pipe(
          Effect.map((bytes) =>
            Option.flatMap(bytes, (found) => decodeHub(new TextDecoder().decode(found))).pipe(
              Option.getOrUndefined,
            ),
          ),
          Effect.orElseSucceed(() => undefined),
        ),
    });
    const environmentHub = (): HubConfig | undefined => {
      if (!envHubUrl || !envHubToken) return undefined;
      let repos: Record<string, string> = {};
      try {
        const parsed = JSON.parse(envRepos ?? "{}");
        if (typeof parsed === "object" && parsed !== null) repos = parsed;
      } catch {
        repos = {};
      }
      return {
        url: envHubUrl,
        token: envHubToken,
        org: envHubOrg ?? "",
        project: envSkillProject ?? "",
        repos,
        controlProjects: (envControl ?? "")
          .split(",")
          .map((name) => name.trim())
          .filter(Boolean),
      };
    };
    const currentHub = Effect.map(savedHub, (saved) => saved ?? environmentHub());
    // The GitHub sign-in T3 Code already uses on this machine: GH_TOKEN, GITHUB_TOKEN, else gh.
    const machineGithubToken = Effect.gen(function* () {
      const fromEnv = (envGhToken || envGithubToken)?.trim();
      if (fromEnv) return fromEnv;
      const gh = yield* runner
        .run({
          command: "gh",
          args: ["auth", "token", "--hostname", "github.com"],
          timeout: "10 seconds",
          // Never let gh print the token into a debug log, nor wait on a prompt.
          env: { GH_DEBUG: "", GH_PROMPT_DISABLED: "1" },
        })
        .pipe(Effect.option);
      return Option.isSome(gh) && gh.value.code === 0 ? gh.value.stdout.trim() : "";
    });
    const applyHub = (config: HubConfig | undefined) => {
      hubUrl = config?.url;
      token = config?.token;
      org = config?.org || undefined;
      skillProject = config?.project || undefined;
      configured = Boolean(hubUrl && token);
      base = hubUrl?.replace(/\/$/, "") ?? "";
    };
    yield* Effect.map(currentHub, applyHub);

    return HubOffers.of({
      list: Ref.get(offers).pipe(
        Effect.flatMap((current) =>
          Ref.get(running).pipe(
            Effect.map((active) => ({
              configured,
              offers: [...current.values()],
              running: [...active.values()],
            })),
          ),
        ),
      ),
      add: Effect.fn("HubOffers.add")(function* (offer) {
        yield* Ref.update(offers, (current) => new Map(current).set(offer.taskId, offer));
      }),
      replaceAll: Effect.fn("HubOffers.replaceAll")(function* (all) {
        yield* Ref.set(offers, new Map(all.map((offer) => [offer.taskId, offer])));
      }),
      remove,
      markRunning: Effect.fn("HubOffers.markRunning")(function* (task) {
        const offered = (yield* Ref.get(offers)).get(task.taskId);
        yield* Ref.update(running, (current) =>
          new Map(current).set(task.taskId, {
            taskId: task.taskId,
            kind: task.kind,
            project: task.project,
            from: task.from ?? offered?.from ?? "",
          }),
        );
      }),
      unmarkRunning: Effect.fn("HubOffers.unmarkRunning")(function* (taskId) {
        yield* Ref.update(running, (current) => {
          const next = new Map(current);
          next.delete(taskId);
          return next;
        });
      }),
      policies: Effect.gen(function* () {
        if (!configured || !org) return { configured: false, policies: [] };
        const response = yield* http
          .execute(
            HttpClientRequest.get(`${orgPath()}/policy`).pipe(
              HttpClientRequest.bearerToken(token!),
            ),
          )
          .pipe(Effect.mapError(() => new HubOfferError({ reason: "hub_unreachable" })));
        if (response.status < 200 || response.status >= 300) {
          return yield* new HubOfferError({ reason: "hub_refused" });
        }
        const body = yield* HttpClientResponse.schemaBodyJson(
          Schema.Struct({ policies: HubPoliciesResult.fields.policies }),
        )(response).pipe(Effect.mapError(() => new HubOfferError({ reason: "hub_refused" })));
        return { configured: true, policies: body.policies };
      }),
      setPolicy: Effect.fnUntraced(function* (input) {
        yield* ready();
        const response = yield* http
          .execute(
            HttpClientRequest.put(`${orgPath()}/policy`).pipe(
              HttpClientRequest.bearerToken(token!),
              HttpClientRequest.bodyJsonUnsafe(input),
            ),
          )
          .pipe(Effect.mapError(() => new HubOfferError({ reason: "hub_unreachable" })));
        if (response.status < 200 || response.status >= 300) {
          const body: any = yield* response.json.pipe(Effect.orElseSucceed(() => ({})));
          return yield* new HubOfferError({
            reason: "hub_refused",
            ...(typeof body?.error === "string" ? { detail: body.error } : {}),
          });
        }
      }),
      history: Effect.gen(function* () {
        if (!configured || !org) return { configured: false, tasks: [] };
        const response = yield* http
          .execute(
            HttpClientRequest.get(`${orgPath()}/tasks`).pipe(HttpClientRequest.bearerToken(token!)),
          )
          .pipe(Effect.mapError(() => new HubOfferError({ reason: "hub_unreachable" })));
        if (response.status < 200 || response.status >= 300) {
          return yield* new HubOfferError({ reason: "hub_refused" });
        }
        const body = yield* HttpClientResponse.schemaBodyJson(
          Schema.Struct({ tasks: HubHistoryResult.fields.tasks }),
        )(response).pipe(Effect.mapError(() => new HubOfferError({ reason: "hub_refused" })));
        return { configured: true, tasks: body.tasks };
      }),
      cancel: Effect.fnUntraced(function* (taskId) {
        yield* ready();
        const response = yield* http
          .execute(
            HttpClientRequest.post(`${base}/v1/tasks/${encodeURIComponent(taskId)}/cancel`).pipe(
              HttpClientRequest.bearerToken(token!),
            ),
          )
          .pipe(Effect.mapError(() => new HubOfferError({ reason: "hub_unreachable" })));
        // Already finished or gone: nothing left to stop, so only a real refusal is an error.
        if (response.status >= 500 || response.status === 401 || response.status === 403) {
          return yield* new HubOfferError({ reason: "hub_refused" });
        }
        yield* remove(taskId);
      }),
      members: Effect.gen(function* () {
        if (!configured || !org) return { configured: false, members: [] };
        const response = yield* http
          .execute(
            HttpClientRequest.get(`${orgPath()}/members`).pipe(
              HttpClientRequest.bearerToken(token!),
            ),
          )
          .pipe(Effect.mapError(() => new HubOfferError({ reason: "hub_unreachable" })));
        if (response.status < 200 || response.status >= 300) {
          return yield* new HubOfferError({ reason: "hub_refused" });
        }
        const body = yield* HttpClientResponse.schemaBodyJson(
          Schema.Struct({ members: Schema.Array(HubMember) }),
        )(response).pipe(Effect.mapError(() => new HubOfferError({ reason: "hub_refused" })));
        return { configured: true, members: body.members };
      }),
      // The same set the local sync mirrors: org skills plus SL_HUB_PROJECT's.
      skills: Effect.gen(function* () {
        if (!configured || !org) return { configured: false, skills: [] };
        const query = skillProject ? `?project=${encodeURIComponent(skillProject)}` : "";
        const response = yield* http
          .execute(
            HttpClientRequest.get(`${orgPath()}/skills${query}`).pipe(
              HttpClientRequest.bearerToken(token!),
            ),
          )
          .pipe(Effect.mapError(() => new HubOfferError({ reason: "hub_unreachable" })));
        if (response.status < 200 || response.status >= 300) {
          return yield* new HubOfferError({ reason: "hub_refused" });
        }
        const body = yield* HttpClientResponse.schemaBodyJson(
          Schema.Struct({ skills: Schema.Array(HubSkill) }),
        )(response).pipe(Effect.mapError(() => new HubOfferError({ reason: "hub_refused" })));
        return { configured: true, skills: body.skills };
      }),
      publishSkill: Effect.fnUntraced(function* ({ name, content, project }) {
        yield* ready();
        const scope = project ? `/projects/${encodeURIComponent(project)}` : "";
        const response = yield* http
          .execute(
            HttpClientRequest.put(`${orgPath()}${scope}/skills/${encodeURIComponent(name)}`).pipe(
              HttpClientRequest.bearerToken(token!),
              HttpClientRequest.bodyText(content),
            ),
          )
          .pipe(Effect.mapError(() => new HubOfferError({ reason: "hub_unreachable" })));
        const body: any = yield* response.json.pipe(Effect.orElseSucceed(() => ({})));
        if (response.status < 200 || response.status >= 300) {
          return yield* new HubOfferError({
            reason: "hub_refused",
            ...(typeof body?.error === "string" ? { detail: body.error } : {}),
          });
        }
        return { name: String(body.name), version: Number(body.version) };
      }),
      hubConfig: currentHub,
      hubStatus: Effect.gen(function* () {
        const saved = yield* savedHub;
        const config = saved ?? environmentHub();
        return {
          configured: config !== undefined,
          source:
            saved !== undefined
              ? ("app" as const)
              : config !== undefined
                ? ("environment" as const)
                : ("none" as const),
          url: config?.url ?? "",
          org: config?.org ?? "",
          project: config?.project ?? "",
          tokenSet: config !== undefined,
          login: config?.login ?? "",
          repos: config?.repos ?? {},
          controlProjects: config?.controlProjects ?? [],
        };
      }),
      setHub: Effect.fnUntraced(function* (input) {
        const existing = yield* currentHub;
        const url = input.url.trim().replace(/\/$/, "");
        const orgName = input.org.trim().toLowerCase();
        const project = input.project.trim();
        const repos = Object.fromEntries(
          Object.entries(input.repos)
            .map(([name, dir]) => [name.trim(), dir.trim()] as const)
            .filter(([name, dir]) => name !== "" || dir !== ""),
        );
        const controlProjects = input.controlProjects.map((name) => name.trim()).filter(Boolean);
        if (
          !/^https?:\/\/\S+$/.test(url) ||
          !PROJECT_NAME.test(orgName) ||
          (project !== "" && !PROJECT_NAME.test(project)) ||
          !Object.entries(repos).every(([name, dir]) => PROJECT_NAME.test(name) && dir !== "") ||
          !controlProjects.every((name) => PROJECT_NAME.test(name))
        ) {
          return yield* new HubOfferError({ reason: "invalid_config" });
        }
        let sessionToken = input.token?.trim() ?? "";
        let login = existing?.url === url ? existing.login : undefined;
        const githubToken = sessionToken === "" ? yield* machineGithubToken : "";
        if (githubToken !== "") {
          // The Hub checks this account's status in the org live; the GitHub token is not kept.
          const response = yield* http
            .execute(
              HttpClientRequest.post(`${url}/v1/auth/github`).pipe(
                HttpClientRequest.bodyJsonUnsafe({ token: githubToken, org: orgName }),
              ),
            )
            .pipe(Effect.mapError(() => new HubOfferError({ reason: "hub_unreachable" })));
          const body: any = yield* response.json.pipe(Effect.orElseSucceed(() => ({})));
          if (response.status < 200 || response.status >= 300 || typeof body?.token !== "string") {
            return yield* new HubOfferError({
              reason: "login_failed",
              ...(typeof body?.error === "string" ? { detail: body.error } : {}),
            });
          }
          sessionToken = body.token;
          login = typeof body.login === "string" ? body.login : undefined;
        }
        // A saved token belongs to the Hub it was issued by, so it never follows a new address.
        if (sessionToken === "" && existing?.url === url) sessionToken = existing.token;
        if (sessionToken === "") {
          return yield* new HubOfferError({
            reason: "login_failed",
            detail: "No GitHub sign-in on this machine: run gh auth login, or set GH_TOKEN.",
          });
        }
        const config: HubConfig = {
          url,
          token: sessionToken,
          ...(login === undefined ? {} : { login }),
          org: orgName,
          project,
          repos,
          controlProjects,
        };
        yield* Option.match(secretStore, {
          onNone: () => Ref.set(hubMemory, config),
          onSome: (store) =>
            encodeHub(config).pipe(
              Effect.orDie,
              Effect.flatMap((json) => store.set(HUB_SECRET, new TextEncoder().encode(json))),
              Effect.mapError(() => new HubOfferError({ reason: "invalid_config" })),
            ),
        });
        applyHub(config);
        yield* marketplace.apply(orgName);
      }),
      clearHub: Effect.gen(function* () {
        yield* Option.match(secretStore, {
          onNone: () => Ref.set(hubMemory, undefined),
          onSome: (store) =>
            store
              .remove(HUB_SECRET)
              .pipe(Effect.mapError(() => new HubOfferError({ reason: "invalid_config" }))),
        });
        applyHub(environmentHub());
        yield* marketplace.apply(undefined);
      }),
      discordConfig: Effect.map(savedDiscord, (saved) => saved ?? environmentDiscord()),
      discordStatus: Effect.gen(function* () {
        const saved = yield* savedDiscord;
        const config = saved ?? environmentDiscord();
        return {
          configured: config !== undefined,
          source:
            saved !== undefined
              ? ("app" as const)
              : config !== undefined
                ? ("environment" as const)
                : ("none" as const),
          connection: config === undefined ? ("off" as const) : yield* Ref.get(discordConnection),
          tokenSet: config !== undefined,
          allowed: config?.allowed ?? [],
          channel: config?.channel ?? "",
          guild: config?.guild ?? "",
        };
      }),
      setDiscord: Effect.fnUntraced(function* (input) {
        const current = yield* savedDiscord;
        const token = input.token?.trim() || current?.token || "";
        const allowed = input.allowed.map((id) => id.trim()).filter(Boolean);
        const channel = input.channel.trim();
        const guild = input.guild.trim();
        // Ids are numbers Discord hands out; anything else is a typo, not a user to trust.
        if (
          token === "" ||
          allowed.length === 0 ||
          !allowed.every((id) => SNOWFLAKE.test(id)) ||
          (channel !== "" && !SNOWFLAKE.test(channel)) ||
          (guild !== "" && !SNOWFLAKE.test(guild))
        ) {
          return yield* new HubOfferError({ reason: "invalid_config" });
        }
        const config: DiscordConfig = { token, allowed, channel, guild };
        yield* Option.match(secretStore, {
          onNone: () => Ref.set(discordMemory, config),
          onSome: (store) =>
            encodeDiscord(config).pipe(
              Effect.orDie,
              Effect.flatMap((json) => store.set(DISCORD_SECRET, new TextEncoder().encode(json))),
              Effect.mapError(() => new HubOfferError({ reason: "invalid_config" })),
            ),
        });
      }),
      clearDiscord: Option.match(secretStore, {
        onNone: () => Ref.set(discordMemory, undefined),
        onSome: (store) =>
          store
            .remove(DISCORD_SECRET)
            .pipe(Effect.mapError(() => new HubOfferError({ reason: "invalid_config" }))),
      }),
      setDiscordConnection: Effect.fn("HubOffers.setDiscordConnection")(function* (state) {
        yield* Ref.set(discordConnection, state);
      }),
      listSent: Ref.get(sent).pipe(
        Effect.map((current) => ({ configured, tasks: [...current.values()].reverse() })),
      ),
      create: Effect.fnUntraced(function* (input) {
        yield* ready();
        const response = yield* http
          .execute(
            HttpClientRequest.post(`${orgPath()}/tasks`).pipe(
              HttpClientRequest.bearerToken(token!),
              HttpClientRequest.bodyJsonUnsafe(input),
            ),
          )
          .pipe(Effect.mapError(() => new HubOfferError({ reason: "hub_unreachable" })));
        const body: any = yield* response.json.pipe(Effect.orElseSucceed(() => ({})));
        if (response.status < 200 || response.status >= 300) {
          return yield* new HubOfferError({
            reason: "hub_refused",
            ...(typeof body?.error === "string" ? { detail: body.error } : {}),
          });
        }
        const task: HubSentTask = {
          taskId: body.id,
          to: input.to,
          kind: input.kind,
          project: input.project ?? null,
          prompt: input.prompt,
          status: body.status,
          result: null,
          branch: null,
          output: "",
        };
        yield* Ref.update(sent, (current) => new Map(current).set(task.taskId, task));
        return task;
      }),
      updateSent: Effect.fn("HubOffers.updateSent")(function* (taskId, patch) {
        yield* patchSent(taskId, (task) => ({
          ...task,
          status: patch.status,
          result: patch.result ?? task.result,
          branch: patch.branch ?? task.branch,
        }));
      }),
      appendSentOutput: Effect.fn("HubOffers.appendSentOutput")(function* (taskId, chunk) {
        yield* patchSent(taskId, (task) => ({
          ...task,
          output: `${task.output}${task.output === "" ? "" : "\n"}${chunk}`.slice(-MAX_OUTPUT),
        }));
      }),
      respond: Effect.fnUntraced(function* ({ taskId, accept }) {
        if (!configured || !hubUrl || !token)
          return yield* new HubOfferError({ reason: "not_configured" });
        if (!(yield* Ref.get(offers)).has(taskId)) {
          return yield* new HubOfferError({ reason: "unknown_offer" });
        }
        const response = yield* http
          .execute(
            HttpClientRequest.post(`${hubUrl.replace(/\/$/, "")}/v1/tasks/${taskId}/respond`).pipe(
              HttpClientRequest.bearerToken(token),
              HttpClientRequest.bodyJsonUnsafe({ accept }),
            ),
          )
          .pipe(Effect.mapError(() => new HubOfferError({ reason: "hub_unreachable" })));
        // 404 and 409 mean the offer is gone or already answered, so it should not linger here.
        if (response.status === 404 || response.status === 409) yield* remove(taskId);
        if (response.status < 200 || response.status >= 300) {
          return yield* new HubOfferError({ reason: "hub_refused" });
        }
        yield* remove(taskId);
        return accept ? ("accepted" as const) : ("refused" as const);
      }),
    });
  }),
);

/** The same service with the secret store behind it, so the Discord setup survives a restart. */
export const layerWithStore = layer.pipe(
  Layer.provide(Layer.mergeAll(ServerSecretStore.layer, TeamMarketplace.layer)),
);
