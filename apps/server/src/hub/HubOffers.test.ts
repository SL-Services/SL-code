// @effect-diagnostics processEnvInEffect:off -- the service reads its Hub settings from the environment.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";

import { HubOffers, layer } from "./HubOffers.ts";

const offer = { taskId: "t-1", from: "ada", project: "web", prompt: "fix the build" };

function setup(status: number, configured = true) {
  const requests: Array<{ url: string; auth: string | undefined; body: unknown }> = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      requests.push({
        url: request.url,
        auth: request.headers.authorization,
        body:
          request.body._tag === "Uint8Array"
            ? JSON.parse(new TextDecoder().decode(request.body.body))
            : null,
      });
      return HttpClientResponse.fromWeb(request, new Response("{}", { status }));
    }),
  );
  if (configured) {
    process.env.SL_HUB_URL = "http://hub.test/";
    process.env.SL_HUB_TOKEN = "secret";
  } else {
    delete process.env.SL_HUB_URL;
    delete process.env.SL_HUB_TOKEN;
  }
  return {
    requests,
    layer: layer.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, client))),
  };
}

describe("HubOffers", () => {
  it.effect("reports an unconfigured environment and refuses to answer", () => {
    const { layer: testLayer } = setup(200, false);
    return Effect.gen(function* () {
      const offers = yield* HubOffers;
      expect((yield* offers.list).configured).toBe(false);
      const failure = yield* offers.respond({ taskId: "t-1", accept: true }).pipe(Effect.flip);
      expect(failure.reason).toBe("not_configured");
    }).pipe(Effect.provide(testLayer));
  });

  it.effect("lists offers and answers one through the Hub, then forgets it", () => {
    const { requests, layer: testLayer } = setup(200);
    return Effect.gen(function* () {
      const offers = yield* HubOffers;
      yield* offers.add(offer);
      expect(yield* offers.list).toEqual({ configured: true, offers: [offer] });

      expect(yield* offers.respond({ taskId: "t-1", accept: true })).toBe("accepted");
      expect(requests).toEqual([
        {
          url: "http://hub.test/v1/tasks/t-1/respond",
          auth: "Bearer secret",
          body: { accept: true },
        },
      ]);
      expect((yield* offers.list).offers).toEqual([]);
      const again = yield* offers.respond({ taskId: "t-1", accept: true }).pipe(Effect.flip);
      expect(again.reason).toBe("unknown_offer");
    }).pipe(Effect.provide(testLayer));
  });

  it.effect("drops an offer the Hub already settled", () => {
    const stale = setup(409);
    return Effect.gen(function* () {
      const offers = yield* HubOffers;
      yield* offers.add(offer);
      const failure = yield* offers.respond({ taskId: "t-1", accept: false }).pipe(Effect.flip);
      expect(failure.reason).toBe("hub_refused");
      expect((yield* offers.list).offers).toEqual([]);
    }).pipe(Effect.provide(stale.layer));
  });

  it.effect("replaceAll swaps the whole list", () => {
    const { layer: testLayer } = setup(200);
    return Effect.gen(function* () {
      const offers = yield* HubOffers;
      yield* offers.add(offer);
      yield* offers.replaceAll([{ ...offer, taskId: "t-2" }]);
      expect((yield* offers.list).offers.map((o) => o.taskId)).toEqual(["t-2"]);
    }).pipe(Effect.provide(testLayer));
  });
});
