import { HubOfferError, type PeerLink } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { EnvironmentAuth } from "../auth/EnvironmentAuth.ts";
import { DirectEndpoints } from "../environment/DirectEndpoints.ts";
import { LINKED_ENVIRONMENTS_OFF, PeerLinks } from "../peer/PeerLinks.ts";
import { HubOffers } from "./HubOffers.ts";

// A teammate's agent changes nothing here without the owner's approval.
const ACCESS = "approval-required";

const LinkOffer = Schema.Struct({
  urls: Schema.NonEmptyArray(Schema.String),
  code: Schema.String,
});
const decodeOffer = HttpClientResponse.schemaBodyJson(LinkOffer);

/** Links this server to a teammate's through the Hub, and answers teammates who ask the same. */
export class TeamLinks extends Context.Service<
  TeamLinks,
  {
    readonly link: (login: string) => Effect.Effect<PeerLink, HubOfferError>;
    /** Mints a capped link code for a teammate's request and hands it to the Hub, or says why not. */
    readonly answer: (request: {
      readonly requestId: string;
      readonly from: string;
    }) => Effect.Effect<void>;
  }
>()("t3/hub/TeamLinks") {}

export const layer = Layer.effect(
  TeamLinks,
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    const offers = yield* HubOffers;
    const peerLinks = yield* PeerLinks;
    const auth = yield* EnvironmentAuth;
    const endpoints = yield* DirectEndpoints;

    const hub = Effect.gen(function* () {
      const config = yield* offers.hubConfig;
      if (config === undefined || config.org === "") {
        return yield* new HubOfferError({ reason: "not_configured" });
      }
      return { ...config, base: config.url.replace(/\/$/, "") };
    });

    const offer = Effect.gen(function* () {
      if (!(yield* peerLinks.enabled)) return { error: LINKED_ENVIRONMENTS_OFF };
      const urls = (yield* endpoints.resolveAvailable()).map((endpoint) => endpoint.httpBaseUrl);
      if (urls.length === 0) {
        return { error: "This machine has no LAN or tailnet address a teammate can reach." };
      }
      return { urls };
    });

    return TeamLinks.of({
      link: Effect.fn("TeamLinks.link")(function* (login) {
        const config = yield* hub;
        const response = yield* http
          .execute(
            HttpClientRequest.post(
              `${config.base}/v1/orgs/${encodeURIComponent(config.org)}/links`,
            ).pipe(
              HttpClientRequest.bearerToken(config.token),
              HttpClientRequest.bodyJsonUnsafe({ to: login }),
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
        const { urls, code } = yield* decodeOffer(response).pipe(
          Effect.mapError(() => new HubOfferError({ reason: "hub_refused" })),
        );
        const [url, ...alternateUrls] = urls;
        const linked = yield* peerLinks
          .linkUnlessLinked({ url, alternateUrls, pairingCode: code, access: ACCESS })
          .pipe(
            Effect.mapError(
              (error) => new HubOfferError({ reason: "link_failed", detail: error.message }),
            ),
          );
        return linked.link;
      }),

      answer: Effect.fn("TeamLinks.answer")(
        function* ({ requestId, from }) {
          const config = yield* hub;
          const reply = yield* offer;
          const body =
            "error" in reply
              ? reply
              : {
                  urls: reply.urls,
                  code: (yield* auth.issuePairingCredential({
                    purpose: "peer-link",
                    access: ACCESS,
                    label: `Hub · ${from}`,
                  })).credential,
                };
          yield* http
            .execute(
              HttpClientRequest.post(
                `${config.base}/v1/links/${encodeURIComponent(requestId)}`,
              ).pipe(
                HttpClientRequest.bearerToken(config.token),
                HttpClientRequest.bodyJsonUnsafe(body),
              ),
            )
            .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
        },
        Effect.catchCause((cause) =>
          Effect.logWarning("teammate link request not answered", { cause: Cause.pretty(cause) }),
        ),
      ),
    });
  }),
);
