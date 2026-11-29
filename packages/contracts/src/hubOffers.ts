import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/** A task a team member asked this machine's agent to do, waiting for its owner's answer. */
export const HubOffer = Schema.Struct({
  taskId: TrimmedNonEmptyString,
  from: TrimmedNonEmptyString,
  project: Schema.NullOr(TrimmedNonEmptyString),
  prompt: Schema.String,
});
export type HubOffer = typeof HubOffer.Type;

/** `configured` is false when this environment is not connected to a Hub. */
export const HubOffersListResult = Schema.Struct({
  configured: Schema.Boolean,
  offers: Schema.Array(HubOffer),
});
export type HubOffersListResult = typeof HubOffersListResult.Type;

export const HubOfferRespondInput = Schema.Struct({
  taskId: TrimmedNonEmptyString,
  accept: Schema.Boolean,
});
export type HubOfferRespondInput = typeof HubOfferRespondInput.Type;

export class HubOfferError extends Schema.TaggedError<HubOfferError>()("HubOfferError", {
  reason: Schema.Literals(["not_configured", "unknown_offer", "hub_unreachable", "hub_refused"]),
}) {}
