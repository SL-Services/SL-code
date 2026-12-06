import {
  HubOfferError,
  HubMember,
  HubSkill,
  type HubConfigInput,
  type HubStatus,
  type HubPolicyInput,
  type HubSkillPublishInput,
  type HubSkillsResult,
  HubPoliciesResult,
  type HubMembersResult,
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
  }),
);
const decodeHub = Schema.decodeOption(HubStored);
const encodeHub = Schema.encodeEffect(HubStored);
const PROJECT_NAME = /^[a-z0-9-]+$/;

/** The Hub as this machine sees it: its setup, the org's members, skills and linking rules. */
export class HubOffers extends Context.Service<
  HubOffers,
  {
    readonly members: Effect.Effect<HubMembersResult, HubOfferError>;
    readonly skills: Effect.Effect<HubSkillsResult, HubOfferError>;
    readonly publishSkill: (
      input: HubSkillPublishInput,
    ) => Effect.Effect<{ name: string; version: number }, HubOfferError>;
    readonly policies: Effect.Effect<HubPoliciesResult, HubOfferError>;
    readonly setPolicy: (input: HubPolicyInput) => Effect.Effect<void, HubOfferError>;
    /** The setup the relay, skill sync and requests run: saved in the app, else the environment. */
    readonly hubConfig: Effect.Effect<HubConfig | undefined>;
    readonly hubStatus: Effect.Effect<HubStatus>;
    readonly setHub: (input: HubConfigInput) => Effect.Effect<void, HubOfferError>;
    readonly clearHub: Effect.Effect<void, HubOfferError>;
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
    // Without a secret store (tests, embedded use) the setup lives in memory only.
    const secretStore = yield* Effect.serviceOption(ServerSecretStore.ServerSecretStore);
    let base = hubUrl?.replace(/\/$/, "") ?? "";

    // Teams go through an org, so these need SL_HUB_ORG on top of the Hub's URL and token.
    const orgPath = () => `${base}/v1/orgs/${encodeURIComponent(org ?? "")}`;
    const ready = () =>
      configured && org
        ? Effect.void
        : Effect.fail(new HubOfferError({ reason: "not_configured" }));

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
        if (
          !/^https?:\/\/\S+$/.test(url) ||
          !PROJECT_NAME.test(orgName) ||
          (project !== "" && !PROJECT_NAME.test(project)) ||
          !Object.entries(repos).every(([name, dir]) => PROJECT_NAME.test(name) && dir !== "")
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
    });
  }),
);

/** The same service with the secret store behind it, so the Hub setup survives a restart. */
export const layerWithStore = layer.pipe(
  Layer.provide(Layer.mergeAll(ServerSecretStore.layer, TeamMarketplace.layer)),
);
