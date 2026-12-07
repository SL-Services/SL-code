import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import { HttpClient, HttpClientRequest } from "effect/http";

import { collectExpertise } from "../context/ExpertIndex.ts";
import { type HubConfig, HubOffers } from "./HubOffers.ts";
import { TeamLinks } from "./TeamLinks.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { PullRequestService } from "../pullRequest/PullRequestService.ts";
import { reviewPullRequest, type ReviewRequest } from "./ReviewRunner.ts";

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
 * SL_HUB_* environment variables). A changed setup restarts it; clearing it stops it. It answers
 * teammates' link requests and runs the Hub's pull request reviews.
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

          const put = (path: string, body: unknown) =>
            http
              .execute(
                HttpClientRequest.put(`${base}${path}`).pipe(
                  HttpClientRequest.bearerToken(token),
                  HttpClientRequest.bodyJsonUnsafe(body),
                ),
              )
              .pipe(Effect.asVoid);

          // Tells the Hub who here knows which directories, so colleagues can be pointed to the right agent.
          const reportExpertise = Effect.forEach(
            Object.entries(repos),
            ([project, repoDir]) =>
              collectExpertise(repoDir).pipe(
                Effect.flatMap((dirs) =>
                  put(`/v1/orgs/${encodeURIComponent(org ?? "")}/projects/${project}/expertise`, {
                    dirs,
                  }),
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

          const session = Effect.gen(function* () {
            const frames = yield* Queue.unbounded<Frame | null>();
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
              if (frame.event === "review.request") {
                const request = frame.payload as ReviewRequest;
                yield* review(request).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("hub review failed", { cause: Cause.pretty(cause) }),
                  ),
                  Effect.forkIn(scope),
                );
              } else if (frame.event === "link.request") {
                yield* teamLinks.answer(frame.payload).pipe(Effect.forkIn(scope));
              }
              // Acked once handed off, so a replay after reconnect cannot start the same review twice.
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
