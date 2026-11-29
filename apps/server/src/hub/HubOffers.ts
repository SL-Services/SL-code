import { HubOfferError, type HubOffer, type HubOffersListResult } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import { HttpClient, HttpClientRequest } from "effect/http";

/**
 * Delegated tasks colleagues offered this machine, until their owner answers. Held in memory:
 * the Hub keeps the offer itself, and the relay reloads it from there after a restart.
 */
export class HubOffers extends Context.Service<
  HubOffers,
  {
    readonly list: Effect.Effect<HubOffersListResult>;
    readonly add: (offer: HubOffer) => Effect.Effect<void>;
    readonly replaceAll: (offers: ReadonlyArray<HubOffer>) => Effect.Effect<void>;
    readonly remove: (taskId: string) => Effect.Effect<void>;
    readonly respond: (input: {
      readonly taskId: string;
      readonly accept: boolean;
    }) => Effect.Effect<"accepted" | "refused", HubOfferError>;
  }
>()("t3/hub/HubOffers") {}

export const layer = Layer.effect(
  HubOffers,
  Effect.gen(function* () {
    const { SL_HUB_URL: hubUrl, SL_HUB_TOKEN: token } = process.env;
    const configured = Boolean(hubUrl && token);
    const http = yield* HttpClient.HttpClient;
    const offers = yield* Ref.make(new Map<string, HubOffer>());

    const remove = (taskId: string) =>
      Ref.update(offers, (current) => {
        const next = new Map(current);
        next.delete(taskId);
        return next;
      });

    return HubOffers.of({
      list: Ref.get(offers).pipe(
        Effect.map((current) => ({ configured, offers: [...current.values()] })),
      ),
      add: Effect.fn("HubOffers.add")(function* (offer) {
        yield* Ref.update(offers, (current) => new Map(current).set(offer.taskId, offer));
      }),
      replaceAll: Effect.fn("HubOffers.replaceAll")(function* (all) {
        yield* Ref.set(offers, new Map(all.map((offer) => [offer.taskId, offer])));
      }),
      remove,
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
