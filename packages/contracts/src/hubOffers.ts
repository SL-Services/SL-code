import * as Schema from "effect/Schema";

import { EnvironmentId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** A colleague in the linked org. `online` means their node is connected to the Hub right now. */
export const HubMember = Schema.Struct({
  login: TrimmedNonEmptyString,
  name: Schema.NullOr(Schema.String),
  role: Schema.String,
  online: Schema.Boolean,
  /** The member this machine signs in as. Absent from older Hubs. */
  self: Schema.optional(Schema.Boolean),
});
export type HubMember = typeof HubMember.Type;

export const HubMembersResult = Schema.Struct({
  configured: Schema.Boolean,
  members: Schema.Array(HubMember),
});
export type HubMembersResult = typeof HubMembersResult.Type;

export const HubMemberLinkInput = Schema.Struct({ login: TrimmedNonEmptyString });
export type HubMemberLinkInput = typeof HubMemberLinkInput.Type;

/** A task for a teammate's machine: their project of that name, from `origin/<baseBranch>`. */
export const HubMemberLaunchInput = Schema.Struct({
  login: TrimmedNonEmptyString,
  project: TrimmedNonEmptyString,
  prompt: TrimmedNonEmptyString,
  baseBranch: Schema.optional(TrimmedNonEmptyString),
});
export type HubMemberLaunchInput = typeof HubMemberLaunchInput.Type;

export const HubMemberLaunchResult = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: Schema.String,
});
export type HubMemberLaunchResult = typeof HubMemberLaunchResult.Type;

const HubGrant = Schema.Literals(["deny", "ask", "auto"]);

/**
 * Whether a member lets a teammate link to their machine; any grant but `deny` links supervised.
 * `peer` null is the rule for everyone else.
 */
export const HubPolicy = Schema.Struct({
  peer: Schema.NullOr(Schema.String),
  delegation: HubGrant,
});
export type HubPolicy = typeof HubPolicy.Type;

export const HubPoliciesResult = Schema.Struct({
  configured: Schema.Boolean,
  policies: Schema.Array(HubPolicy),
});
export type HubPoliciesResult = typeof HubPoliciesResult.Type;

export const HubPolicyInput = Schema.Struct({
  peer: Schema.optional(TrimmedNonEmptyString),
  delegation: HubGrant,
});
export type HubPolicyInput = typeof HubPolicyInput.Type;

/** How this machine reaches the team Hub. Tokens are never sent back, only whether one is saved. */
export const HubStatus = Schema.Struct({
  configured: Schema.Boolean,
  source: Schema.Literals(["app", "environment", "none"]),
  url: Schema.String,
  org: Schema.String,
  tokenSet: Schema.Boolean,
  /** The GitHub account the Hub session belongs to; empty when unknown. */
  login: Schema.String,
  /** Hub project name to the local checkout reviews and expertise use. */
  repos: Schema.Record(Schema.String, Schema.String),
});
export type HubStatus = typeof HubStatus.Type;

export const HubConfigInput = Schema.Struct({
  url: Schema.String,
  org: Schema.String,
  repos: Schema.Record(Schema.String, Schema.String),
  /** A Hub session token. Left out, the server signs in with this machine's GitHub account. */
  token: Schema.optional(Schema.String),
});
export type HubConfigInput = typeof HubConfigInput.Type;

export class HubOfferError extends Schema.TaggedError<HubOfferError>()("HubOfferError", {
  reason: Schema.Literals([
    "not_configured",
    "hub_unreachable",
    "hub_refused",
    "invalid_config",
    "login_failed",
    "link_failed",
    "launch_failed",
    "share_failed",
  ]),
  /** The Hub's own explanation when it refused, e.g. the recipient's policy. */
  detail: Schema.optional(Schema.String),
}) {}

/** A skill on this machine, by its SKILL.md, for the team plugin. */
export const HubShareSkillInput = Schema.Struct({ path: TrimmedNonEmptyString });
export type HubShareSkillInput = typeof HubShareSkillInput.Type;

export const HubShareSkillResult = Schema.Struct({ url: Schema.String });
export type HubShareSkillResult = typeof HubShareSkillResult.Type;

/** The org's shared plugins live in the git marketplace github.com/<org>/sl-plugins, plugin `sl`. */
export const TEAM_MARKETPLACE = "sl-plugins";
export const TEAM_PLUGIN = "sl";
