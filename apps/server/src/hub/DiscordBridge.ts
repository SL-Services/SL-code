import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { HttpClient, type HttpClientError, HttpClientRequest } from "effect/http";

import type { HubOfferError } from "@t3tools/contracts";
import {
  type Action,
  COMMANDS,
  type Interaction,
  interactionUserId,
  isFinished,
  offerMessage,
  parseInteraction,
  resolveTaskId,
  statusText,
  tasksText,
  updateText,
  uuidV4,
} from "./discordActions.ts";
import { type DiscordConfig, HubOffers } from "./HubOffers.ts";

const API = "https://discord.com/api/v10";
const GATEWAY = "wss://gateway.discord.gg/?v=10&encoding=json";
const MAX_BACKOFF = Duration.seconds(30);
const POLL = Duration.seconds(4);
const CONFIG_POLL = Duration.seconds(3);
const EPHEMERAL = 64;
const DEFERRED_MESSAGE = 5;
const DEFERRED_UPDATE = 6;

interface Frame {
  readonly op: number;
  readonly t?: string | null;
  readonly s?: number | null;
  readonly d: any;
}

class DiscordApiError extends Schema.TaggedError<DiscordApiError>()("DiscordApiError", {
  method: Schema.String,
  path: Schema.String,
  status: Schema.Number,
}) {}

const failureText = (error: HubOfferError) =>
  error.detail ??
  (error.reason === "not_configured"
    ? "The Hub is not configured on this machine."
    : error.reason === "hub_unreachable"
      ? "The Hub could not be reached."
      : error.reason === "unknown_offer"
        ? "That request is not waiting for an answer anymore."
        : "The Hub refused it.");

/**
 * Pilots this machine's team features from Discord. The bot's token and allowed users are set in
 * the app (or, for a headless server, SL_DISCORD_TOKEN and SL_DISCORD_ALLOWED). Changing them
 * restarts the bot; clearing them stops it. The Hub's policies still decide what teammates accept.
 */
export const layerDiscordBridge = Layer.effectDiscard(
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    const outer = yield* Scope.Scope;
    const hub = yield* HubOffers;

    const runBridge = (config: DiscordConfig) =>
      Effect.scoped(
        Effect.gen(function* () {
          // Each run owns its scope, so reconfiguring closes the old socket, poller and handlers.
          const scope = yield* Scope.Scope;
          const token = config.token;
          const guild = config.guild;
          const authorized = new Set(config.allowed);
          // One agent conversation per teammate and project, so /control instructions build on each other.
          const sessions = new Map<string, string>();
          let applicationId = "";
          let notifier = false;
          let channelId = config.channel;

          const call = (method: "GET" | "POST" | "PUT" | "PATCH", path: string, body?: unknown) =>
            http
              .execute(
                HttpClientRequest.make(method)(`${API}${path}`).pipe(
                  HttpClientRequest.setHeader("authorization", `Bot ${token}`),
                  body === undefined
                    ? (request) => request
                    : HttpClientRequest.bodyJsonUnsafe(body),
                ),
              )
              .pipe(
                Effect.flatMap(
                  (
                    response,
                  ): Effect.Effect<unknown, DiscordApiError | HttpClientError.HttpClientError> =>
                    response.status >= 200 && response.status < 300
                      ? response.json
                      : Effect.fail(new DiscordApiError({ method, path, status: response.status })),
                ),
              );
          const quietly = <A, E, R>(effect: Effect.Effect<A, E, R>, what: string) =>
            effect.pipe(
              Effect.catchCause((cause) =>
                Effect.logDebug(`discord: ${what}`, { cause: Cause.pretty(cause) }),
              ),
            );

          const targetChannel = Effect.gen(function* () {
            if (channelId !== "") return channelId;
            const dm: any = yield* call("POST", "/users/@me/channels", {
              recipient_id: config.allowed[0],
            });
            channelId = String(dm.id);
            return channelId;
          });
          const post = (message: { content: string; components?: unknown }) =>
            Effect.flatMap(targetChannel, (channel) =>
              call("POST", `/channels/${channel}/messages`, message),
            );

          const run = Effect.fnUntraced(function* (action: Action) {
            switch (action.type) {
              case "create": {
                const { input } = action;
                const key = `${input.to}/${input.project ?? ""}`;
                const session =
                  input.kind === "control" ? (sessions.get(key) ?? uuidV4()) : undefined;
                if (session !== undefined) sessions.set(key, session);
                const task = yield* hub.create({
                  ...input,
                  ...(session === undefined ? {} : { session }),
                });
                return `Sent to **${input.to}**${input.project === undefined ? "" : ` · ${input.project}`} (${input.kind}). Task \`${task.taskId.slice(0, 8)}\`: ${statusText(task.status)}.`;
              }
              case "stop": {
                const [sent, state] = yield* Effect.all([hub.listSent, hub.list]);
                const ids = [
                  ...sent.tasks.map((task) => task.taskId),
                  ...state.running.map((task) => task.taskId),
                  ...state.offers.map((offer) => offer.taskId),
                ];
                const taskId = resolveTaskId(action.task, ids);
                if (taskId === undefined) return "No single task starts with that.";
                yield* hub.cancel(taskId);
                return `Stopped task \`${taskId.slice(0, 8)}\`.`;
              }
              case "tasks": {
                const [sent, state] = yield* Effect.all([hub.listSent, hub.list]);
                return tasksText({
                  sent: sent.tasks,
                  running: state.running,
                  offers: state.offers,
                });
              }
              case "respond": {
                const answer = yield* hub.respond({ taskId: action.taskId, accept: action.accept });
                return answer === "accepted" ? "✅ Accepted. The agent is working." : "🚫 Refused.";
              }
              case "invalid":
                return "I did not understand that.";
            }
          });

          const handleInteraction = Effect.fnUntraced(function* (interaction: Interaction) {
            const user = interactionUserId(interaction);
            const button = interaction.type === 3;
            const callback = (body: unknown) =>
              call("POST", `/interactions/${interaction.id}/${interaction.token}/callback`, body);
            if (user === undefined || !authorized.has(user)) {
              return yield* callback({
                type: 4,
                data: { content: "You are not allowed to command this agent.", flags: EPHEMERAL },
              });
            }
            // Hub calls can outlast Discord's three-second window, so acknowledge first and edit after.
            yield* callback(
              button
                ? { type: DEFERRED_UPDATE }
                : { type: DEFERRED_MESSAGE, data: { flags: EPHEMERAL } },
            );
            const text = yield* run(parseInteraction(interaction)).pipe(
              Effect.catchTags({ HubOfferError: (error) => Effect.succeed(failureText(error)) }),
              Effect.catchCause(() => Effect.succeed("Something went wrong.")),
            );
            yield* call(
              "PATCH",
              `/webhooks/${applicationId}/${interaction.token}/messages/@original`,
              {
                content: text,
                components: [],
              },
            );
          });

          // Every few seconds: offers newly waiting, and sent tasks whose status moved.
          const notify = Effect.gen(function* () {
            const announcedOffers = new Set<string>();
            const lastStatus = new Map<string, string>();
            while (true) {
              yield* quietly(
                Effect.gen(function* () {
                  const state = yield* hub.list;
                  for (const offer of state.offers) {
                    if (announcedOffers.has(offer.taskId)) continue;
                    announcedOffers.add(offer.taskId);
                    yield* post(offerMessage(offer));
                  }
                  for (const task of (yield* hub.listSent).tasks) {
                    const before = lastStatus.get(task.taskId);
                    lastStatus.set(task.taskId, task.status);
                    // A task is announced when it changes, and once more when it ends with its result.
                    if (
                      before !== undefined &&
                      before !== task.status &&
                      task.status !== "offered"
                    ) {
                      yield* post({ content: updateText(task) });
                    } else if (before === undefined && isFinished(task.status)) {
                      yield* post({ content: updateText(task) });
                    }
                  }
                }),
                "notify",
              );
              yield* Effect.sleep(POLL);
            }
          });

          const register = Effect.gen(function* () {
            const path = guild
              ? `/applications/${applicationId}/guilds/${guild}/commands`
              : `/applications/${applicationId}/commands`;
            yield* call("PUT", path, COMMANDS);
          });

          const session = Effect.gen(function* () {
            const frames = yield* Queue.unbounded<Frame | null>();
            const ws = new WebSocket(GATEWAY);
            let sequence: number | null = null;
            const send = (value: unknown) => ws.send(JSON.stringify(value));
            ws.onmessage = (message) => Queue.offerUnsafe(frames, JSON.parse(String(message.data)));
            ws.onclose = () => Queue.offerUnsafe(frames, null);
            ws.onerror = () => Queue.offerUnsafe(frames, null);
            yield* Effect.addFinalizer(() => Effect.sync(() => ws.close()));

            for (
              let frame = yield* Queue.take(frames);
              frame !== null;
              frame = yield* Queue.take(frames)
            ) {
              if (frame.s != null) sequence = frame.s;
              if (frame.op === 10) {
                const interval = Duration.millis(Number(frame.d.heartbeat_interval));
                yield* Effect.sync(() => send({ op: 1, d: sequence })).pipe(
                  Effect.delay(Duration.times(interval, 0.5)),
                  Effect.andThen(
                    Effect.forever(
                      Effect.sleep(interval).pipe(
                        Effect.andThen(Effect.sync(() => send({ op: 1, d: sequence }))),
                      ),
                    ),
                  ),
                  Effect.forkScoped,
                );
                send({
                  op: 2,
                  d: {
                    token,
                    // Interactions need no intent, so nothing privileged is requested.
                    intents: 0,
                    properties: { os: "node", browser: "sl-code", device: "sl-code" },
                  },
                });
              } else if (frame.op === 1) {
                send({ op: 1, d: sequence });
              } else if (frame.op === 7 || frame.op === 9) {
                return;
              } else if (frame.op === 0 && frame.t === "READY") {
                applicationId = String(frame.d.application.id);
                yield* hub.setDiscordConnection("connected");
                yield* quietly(register, "register commands");
                if (!notifier) {
                  notifier = true;
                  yield* notify.pipe(Effect.forkIn(scope));
                }
              } else if (frame.op === 0 && frame.t === "INTERACTION_CREATE") {
                yield* quietly(handleInteraction(frame.d as Interaction), "interaction").pipe(
                  Effect.forkIn(scope),
                );
              }
            }
          }).pipe(Effect.scoped);

          return yield* Effect.gen(function* () {
            let delay = Duration.seconds(1);
            while (true) {
              yield* hub.setDiscordConnection("connecting");
              yield* session.pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("discord gateway error", { cause: Cause.pretty(cause) }),
                ),
              );
              yield* Effect.sleep(delay);
              delay = Duration.min(Duration.times(delay, 2), MAX_BACKOFF);
            }
          });
        }),
      );

    // The saved configuration is the only switch: a change restarts the bot, removal stops it.
    const sameConfig = (a: DiscordConfig, b: DiscordConfig | undefined) =>
      b !== undefined && JSON.stringify(a) === JSON.stringify(b);
    yield* Effect.gen(function* () {
      while (true) {
        const config = yield* hub.discordConfig;
        if (config === undefined) {
          yield* hub.setDiscordConnection("off");
          yield* Effect.sleep(CONFIG_POLL);
          continue;
        }
        const changed = Effect.gen(function* () {
          while (true) {
            yield* Effect.sleep(CONFIG_POLL);
            if (!sameConfig(config, yield* hub.discordConfig)) return;
          }
        });
        yield* Effect.race(runBridge(config), changed);
      }
    }).pipe(Effect.forkIn(outer));
  }),
);
