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
import { HubOffers } from "./HubOffers.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { PullRequestService } from "../pullRequest/PullRequestService.ts";
import { reviewPullRequest, type ReviewRequest } from "./ReviewRunner.ts";
import { runTask, type AgentEvent, type HubTask } from "./TaskRunner.ts";

interface Frame {
  readonly id: number | null;
  readonly event: string;
  readonly payload: any;
}

/** Maps a Hub project name to this machine's checkout. */
const parseRepoMap = (raw: string | undefined): Readonly<Record<string, string>> => {
  try {
    const parsed = JSON.parse(raw ?? "{}");
    return typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
};

const sendJson = (ws: WebSocket, value: unknown) => ws.send(JSON.stringify(value));

const MAX_BACKOFF = Duration.seconds(30);

/**
 * The local agent's side of the Hub relay. Opt-in via SL_HUB_URL, SL_HUB_TOKEN and SL_HUB_REPOS
 * (JSON: project name to local checkout). Offers needing a human go to HubOffers, which
 * the web client shows in Settings and as a toast.
 */
export const layerHubRelay = Layer.effectDiscard(
  Effect.gen(function* () {
    const {
      SL_HUB_URL: hubUrl,
      SL_HUB_TOKEN: token,
      SL_HUB_REPOS: repoMapRaw,
      SL_HUB_ORG: org,
    } = process.env;
    if (!hubUrl || !token) return;

    const http = yield* HttpClient.HttpClient;
    const scope = yield* Scope.Scope;
    const base = hubUrl.replace(/\/$/, "");
    const repos = parseRepoMap(repoMapRaw);
    const offers = yield* HubOffers;
    const projects = yield* ProjectService;
    const pullRequests = yield* PullRequestService;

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
          HttpClientResponse.schemaBodyJson(Schema.Struct({ offers: Schema.Array(HubOffer) })),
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
            send("PUT", `/v1/orgs/${encodeURIComponent(org ?? "")}/projects/${project}/expertise`, {
              dirs,
            }),
          ),
          Effect.catchCause((cause) =>
            Effect.logDebug("expertise report skipped", { project, cause: Cause.pretty(cause) }),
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
      const outcome = yield* runTask({
        task,
        repoDir,
        onEvent: (event: AgentEvent) => {
          if (event.type === "text") Queue.offerUnsafe(chunks, event.text);
          else if (event.type === "tool") Queue.offerUnsafe(chunks, `[tool: ${event.name}]`);
        },
      });
      Queue.offerUnsafe(chunks, null);
      yield* Fiber.join(poster);
      yield* progress(task.taskId, outcome);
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
          yield* offers.remove((frame.payload as HubTask).taskId);
          yield* execute(frame.payload as HubTask).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("hub task failed", { cause: Cause.pretty(cause) }),
            ),
            Effect.forkIn(scope),
          );
        } else if (frame.event === "review.request") {
          const request = frame.payload as ReviewRequest;
          yield* review(request).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("hub review failed", { cause: Cause.pretty(cause) }),
            ),
            Effect.forkIn(scope),
          );
        } else if (frame.event === "task.offered") {
          yield* offers.add({
            taskId: frame.payload.taskId,
            from: frame.payload.from,
            project: frame.payload.project ?? null,
            prompt: frame.payload.prompt,
          });
        }
        // Acked once handed off, so a replay after reconnect cannot start the same run twice.
        if (frame.id !== null) sendJson(ws, { ack: frame.id });
      }
    }).pipe(Effect.scoped);

    // A dropped connection reconnects with backoff; the Hub replays whatever was not acked.
    yield* Effect.gen(function* () {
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
    }).pipe(Effect.forkIn(scope));
  }),
);
