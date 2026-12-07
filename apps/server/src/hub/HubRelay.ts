import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { HubOffer } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { collectExpertise } from "../context/ExpertIndex.ts";
import { type HubConfig, HubOffers } from "./HubOffers.ts";
import { TeamLinks } from "./TeamLinks.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { PullRequestService } from "../pullRequest/PullRequestService.ts";
import { reviewPullRequest, type ReviewRequest } from "./ReviewRunner.ts";
import { runTask, type AgentEvent, type HubTask } from "./TaskRunner.ts";

interface Frame {
  readonly id: number | null;
  readonly event: string;
  readonly payload: any;
}

const sendJson = (ws: WebSocket, value: unknown) => ws.send(JSON.stringify(value));

const MAX_BACKOFF = Duration.seconds(30);
const CONFIG_POLL = Duration.seconds(3);

/**
 * The local agent's side of the Hub relay, run for the Hub setup saved in the app (or the
 * SL_HUB_* environment variables). A changed setup restarts it; clearing it stops it. Offers
 * needing a human go to HubOffers, which the web client shows in Settings and as a toast.
 */
export const layerHubRelay = Layer.effectDiscard(
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    const outer = yield* Scope.Scope;
    const offers = yield* HubOffers;
    const teamLinks = yield* TeamLinks;
    const projects = yield* ProjectService;
    const pullRequests = yield* PullRequestService;

    const runRelay = (config: HubConfig) =>
      Effect.scoped(
        Effect.gen(function* () {
          // Each run owns its scope, so a changed setup closes the old socket and its agents.
          const scope = yield* Scope.Scope;
          const token = config.token;
          const org = config.org === "" ? undefined : config.org;
          const base = config.url.replace(/\/$/, "");
          const repos = config.repos;
          // A second, local opt-in: the Hub's policy alone never lets a teammate into a checkout here.
          const controlProjects = new Set(config.controlProjects);
          // Control instructions of one session resume the same agent conversation.
          const agentSessions = new Map<string, string>();
          const running = new Map<string, Fiber.Fiber<unknown, unknown>>();

          // The result lands on the forge as the review itself; here it is only logged.
          const review = Effect.fnUntraced(function* (request: ReviewRequest) {
            const repoDir = repos[request.project];
            if (repoDir === undefined) {
              return yield* Effect.logWarning(
                `hub review: no local checkout mapped for ${request.project}`,
              );
            }
            const result = yield* reviewPullRequest({ request, repoDir }).pipe(
              Effect.provideService(ProjectService, projects),
              Effect.provideService(PullRequestService, pullRequests),
            );
            yield* Effect.logInfo(`hub review ${request.repository}#${request.number}`, result);
          });

          const send = (method: "POST" | "PUT", path: string, body: unknown) =>
            http
              .execute(
                HttpClientRequest.make(method)(`${base}${path}`).pipe(
                  HttpClientRequest.bearerToken(token),
                  HttpClientRequest.bodyJsonUnsafe(body),
                ),
              )
              .pipe(Effect.asVoid);
          const progress = (taskId: string, body: unknown) =>
            send("POST", `/v1/tasks/${taskId}/progress`, body);

          // Offers answered or never seen while offline come back from the Hub, which keeps them.
          const loadOffers = http
            .execute(
              HttpClientRequest.get(`${base}/v1/tasks/pending`).pipe(
                HttpClientRequest.bearerToken(token),
              ),
            )
            .pipe(
              Effect.flatMap(
                HttpClientResponse.schemaBodyJson(
                  Schema.Struct({ offers: Schema.Array(HubOffer) }),
                ),
              ),
              Effect.flatMap(({ offers: pending }) => offers.replaceAll(pending)),
              Effect.catchCause((cause) =>
                Effect.logDebug("hub offers not loaded", { cause: Cause.pretty(cause) }),
              ),
            );

          // Tells the Hub who here knows which directories, so colleagues can be pointed to the right agent.
          const reportExpertise = Effect.forEach(
            Object.entries(repos),
            ([project, repoDir]) =>
              collectExpertise(repoDir).pipe(
                Effect.flatMap((dirs) =>
                  send(
                    "PUT",
                    `/v1/orgs/${encodeURIComponent(org ?? "")}/projects/${project}/expertise`,
                    {
                      dirs,
                    },
                  ),
                ),
                Effect.catchCause((cause) =>
                  Effect.logDebug("expertise report skipped", {
                    project,
                    cause: Cause.pretty(cause),
                  }),
                ),
              ),
            { discard: true },
          );

          const execute = Effect.fnUntraced(function* (task: HubTask) {
            const repoDir = task.project === null ? undefined : repos[task.project];
            if (repoDir === undefined) {
              return yield* progress(task.taskId, {
                status: "failed",
                result: `no local checkout mapped for project ${task.project ?? "(none)"}`,
              });
            }
            if (task.kind === "control" && !controlProjects.has(task.project ?? "")) {
              return yield* progress(task.taskId, {
                status: "failed",
                result: `control of ${task.project ?? "(none)"} is not enabled on this machine`,
              });
            }
            yield* progress(task.taskId, { status: "running" });

            // The agent's output callback is synchronous, so events cross to the poster through a queue.
            const chunks = yield* Queue.unbounded<string | null>();
            const poster = yield* Effect.forkChild(
              Effect.gen(function* () {
                for (
                  let chunk = yield* Queue.take(chunks);
                  chunk !== null;
                  chunk = yield* Queue.take(chunks)
                ) {
                  yield* progress(task.taskId, { chunk }).pipe(Effect.ignore);
                }
              }),
            );
            const resume = task.session ? agentSessions.get(task.session) : undefined;
            const outcome = yield* runTask({
              task,
              repoDir,
              ...(resume === undefined ? {} : { resume }),
              onEvent: (event: AgentEvent) => {
                if (event.type === "text") Queue.offerUnsafe(chunks, event.text);
                else if (event.type === "tool") Queue.offerUnsafe(chunks, `[tool: ${event.name}]`);
              },
            });
            Queue.offerUnsafe(chunks, null);
            yield* Fiber.join(poster);
            if (task.session && outcome.sessionId)
              agentSessions.set(task.session, outcome.sessionId);
            const { sessionId: _sessionId, ...report } = outcome;
            yield* progress(task.taskId, report);
          });

          const session = Effect.gen(function* () {
            const frames = yield* Queue.unbounded<Frame | null>();
            yield* loadOffers.pipe(Effect.forkIn(scope));
            if (org) yield* reportExpertise.pipe(Effect.forkIn(scope));
            const ws = new WebSocket(`${base.replace(/^http/, "ws")}/v1/ws`);
            ws.onopen = () => sendJson(ws, { auth: token });
            ws.onmessage = (message) => Queue.offerUnsafe(frames, JSON.parse(String(message.data)));
            ws.onclose = () => Queue.offerUnsafe(frames, null);
            ws.onerror = () => Queue.offerUnsafe(frames, null);
            yield* Effect.addFinalizer(() => Effect.sync(() => ws.close()));

            for (
              let frame = yield* Queue.take(frames);
              frame !== null;
              frame = yield* Queue.take(frames)
            ) {
              if (frame.event === "task.run") {
                const task = frame.payload as HubTask;
                yield* offers.markRunning({
                  taskId: task.taskId,
                  kind: task.kind,
                  project: task.project,
                  from: frame.payload.from,
                });
                yield* offers.remove(task.taskId);
                const fiber = yield* execute(task).pipe(
                  Effect.catchCause((cause) =>
                    Cause.hasInterruptsOnly(cause)
                      ? Effect.void
                      : Effect.logWarning("hub task failed", { cause: Cause.pretty(cause) }),
                  ),
                  Effect.ensuring(
                    Effect.andThen(
                      Effect.sync(() => running.delete(task.taskId)),
                      offers.unmarkRunning(task.taskId),
                    ),
                  ),
                  Effect.forkIn(scope),
                );
                running.set(task.taskId, fiber);
              } else if (frame.event === "task.cancel") {
                // Stopping the fiber closes the agent's process with it.
                const fiber = running.get(frame.payload.taskId);
                if (fiber !== undefined) yield* Fiber.interrupt(fiber);
              } else if (frame.event === "review.request") {
                const request = frame.payload as ReviewRequest;
                yield* review(request).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("hub review failed", { cause: Cause.pretty(cause) }),
                  ),
                  Effect.forkIn(scope),
                );
              } else if (frame.event === "task.update") {
                yield* offers.updateSent(frame.payload.taskId, frame.payload);
              } else if (frame.event === "task.chunk") {
                yield* offers.appendSentOutput(frame.payload.taskId, frame.payload.chunk);
              } else if (frame.event === "link.request") {
                yield* teamLinks.answer(frame.payload).pipe(Effect.forkIn(scope));
              } else if (frame.event === "task.offered") {
                yield* offers.add({
                  taskId: frame.payload.taskId,
                  from: frame.payload.from,
                  kind: frame.payload.kind,
                  project: frame.payload.project ?? null,
                  prompt: frame.payload.prompt,
                });
              }
              // Acked once handed off, so a replay after reconnect cannot start the same run twice.
              if (frame.id !== null) sendJson(ws, { ack: frame.id });
            }
          }).pipe(Effect.scoped);

          // A dropped connection reconnects with backoff; the Hub replays whatever was not acked.
          return yield* Effect.gen(function* () {
            let delay = Duration.seconds(1);
            while (true) {
              yield* session.pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("hub relay error", { cause: Cause.pretty(cause) }),
                ),
              );
              yield* Effect.sleep(delay);
              delay = Duration.min(Duration.times(delay, 2), MAX_BACKOFF);
            }
          });
        }),
      );

    const sameConfig = (a: HubConfig, b: HubConfig | undefined) =>
      b !== undefined && JSON.stringify(a) === JSON.stringify(b);
    yield* Effect.gen(function* () {
      while (true) {
        const config = yield* offers.hubConfig;
        if (config === undefined) {
          yield* Effect.sleep(CONFIG_POLL);
          continue;
        }
        const changed = Effect.gen(function* () {
          while (true) {
            yield* Effect.sleep(CONFIG_POLL);
            if (!sameConfig(config, yield* offers.hubConfig)) return;
          }
        });
        yield* Effect.race(runRelay(config), changed);
      }
    }).pipe(Effect.forkIn(outer));
  }),
);
