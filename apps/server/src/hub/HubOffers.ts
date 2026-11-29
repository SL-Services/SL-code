import {
  HubOfferError,
  HubMember,
  HubSkill,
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
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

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
      SL_HUB_URL: hubUrl,
      SL_HUB_TOKEN: token,
      SL_HUB_ORG: org,
      SL_HUB_PROJECT: skillProject,
    } = process.env;
    const configured = Boolean(hubUrl && token);
    const http = yield* HttpClient.HttpClient;
    const offers = yield* Ref.make(new Map<string, HubOffer>());
    const sent = yield* Ref.make(new Map<string, HubSentTask>());
    const running = yield* Ref.make(new Map<string, HubRunningTask>());
    const base = hubUrl?.replace(/\/$/, "") ?? "";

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
