import * as Schema from "effect/Schema";

import { EnvironmentId, IsoDateTime, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** A task a team member asked this machine's agent to do, waiting for its owner's answer. */
export const HubTaskKind = Schema.Literals(["qa", "delegate", "control"]);

export const HubOffer = Schema.Struct({
  taskId: TrimmedNonEmptyString,
  from: TrimmedNonEmptyString,
  /** Absent from older Hubs, which only offered delegated tasks. */
  kind: Schema.optional(HubTaskKind),
  project: Schema.NullOr(TrimmedNonEmptyString),
  prompt: Schema.String,
});
export type HubOffer = typeof HubOffer.Type;

/** A task a teammate's agent is running on this machine right now. */
export const HubRunningTask = Schema.Struct({
  taskId: TrimmedNonEmptyString,
  from: Schema.String,
  kind: HubTaskKind,
  project: Schema.NullOr(Schema.String),
});
export type HubRunningTask = typeof HubRunningTask.Type;

/** `configured` is false when this environment is not connected to a Hub. */
export const HubOffersListResult = Schema.Struct({
  configured: Schema.Boolean,
  offers: Schema.Array(HubOffer),
  running: Schema.Array(HubRunningTask),
});
export type HubOffersListResult = typeof HubOffersListResult.Type;

export const HubOfferRespondInput = Schema.Struct({
  taskId: TrimmedNonEmptyString,
  accept: Schema.Boolean,
});
export type HubOfferRespondInput = typeof HubOfferRespondInput.Type;

/** A colleague in the linked org. `online` means their node is connected to the Hub right now. */
export const HubMember = Schema.Struct({
  login: TrimmedNonEmptyString,
  name: Schema.NullOr(Schema.String),
  role: Schema.String,
  online: Schema.Boolean,
  /** Tasks their agent is working on now. Absent from older Hubs. */
  running: Schema.optional(Schema.Number),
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

export const HubTaskCreateInput = Schema.Struct({
  to: TrimmedNonEmptyString,
  kind: HubTaskKind,
  prompt: TrimmedNonEmptyString,
  project: Schema.optional(TrimmedNonEmptyString),
  /** A control session's id: its instructions share one agent conversation. */
  session: Schema.optional(TrimmedNonEmptyString),
});
export type HubTaskCreateInput = typeof HubTaskCreateInput.Type;

/** A task this machine sent to a colleague. `output` is the tail of what their agent streamed. */
export const HubSentTask = Schema.Struct({
  taskId: TrimmedNonEmptyString,
  to: TrimmedNonEmptyString,
  kind: HubTaskKind,
  project: Schema.NullOr(Schema.String),
  prompt: Schema.String,
  status: Schema.String,
  result: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  output: Schema.String,
});
export type HubSentTask = typeof HubSentTask.Type;

export const HubSentTasksResult = Schema.Struct({
  configured: Schema.Boolean,
  tasks: Schema.Array(HubSentTask),
});
export type HubSentTasksResult = typeof HubSentTasksResult.Type;

const HubGrant = Schema.Literals(["deny", "ask", "auto"]);

/** What a member lets teammates do. `peer` null is the rule for everyone else. */
export const HubPolicy = Schema.Struct({
  peer: Schema.NullOr(Schema.String),
  qa: Schema.Boolean,
  delegation: HubGrant,
  control: HubGrant,
  /** The only projects control reaches. */
  controlProjects: Schema.Array(Schema.String),
});
export type HubPolicy = typeof HubPolicy.Type;

export const HubPoliciesResult = Schema.Struct({
  configured: Schema.Boolean,
  policies: Schema.Array(HubPolicy),
});
export type HubPoliciesResult = typeof HubPoliciesResult.Type;

export const HubPolicyInput = Schema.Struct({
  peer: Schema.optional(TrimmedNonEmptyString),
  qa: Schema.Boolean,
  delegation: HubGrant,
  control: HubGrant,
  controlProjects: Schema.Array(Schema.String),
});
export type HubPolicyInput = typeof HubPolicyInput.Type;

export const HubTaskCancelInput = Schema.Struct({ taskId: TrimmedNonEmptyString });
export type HubTaskCancelInput = typeof HubTaskCancelInput.Type;

/** One row of the Hub's record of tasks this member sent or that ran for or on them. */
export const HubHistoryEntry = Schema.Struct({
  id: TrimmedNonEmptyString,
  kind: HubTaskKind,
  project: Schema.NullOr(Schema.String),
  status: Schema.String,
  from: Schema.String,
  to: Schema.String,
  prompt: Schema.String,
  createdAt: IsoDateTime,
});
export type HubHistoryEntry = typeof HubHistoryEntry.Type;

export const HubHistoryResult = Schema.Struct({
  configured: Schema.Boolean,
  tasks: Schema.Array(HubHistoryEntry),
});
export type HubHistoryResult = typeof HubHistoryResult.Type;

/** How this machine reaches the team Hub. Tokens are never sent back, only whether one is saved. */
export const HubStatus = Schema.Struct({
  configured: Schema.Boolean,
  source: Schema.Literals(["app", "environment", "none"]),
  url: Schema.String,
  org: Schema.String,
  project: Schema.String,
  tokenSet: Schema.Boolean,
  /** The GitHub account the Hub session belongs to; empty when unknown. */
  login: Schema.String,
  /** Hub project name to the local checkout agents work in. */
  repos: Schema.Record(Schema.String, Schema.String),
  /** Projects a teammate may take over here, on top of the Hub's own policy. */
  controlProjects: Schema.Array(Schema.String),
});
export type HubStatus = typeof HubStatus.Type;

export const HubConfigInput = Schema.Struct({
  url: Schema.String,
  org: Schema.String,
  project: Schema.String,
  repos: Schema.Record(Schema.String, Schema.String),
  controlProjects: Schema.Array(Schema.String),
  /** A Hub session token. Left out, the server signs in with this machine's GitHub account. */
  token: Schema.optional(Schema.String),
});
export type HubConfigInput = typeof HubConfigInput.Type;

export const DiscordConnection = Schema.Literals(["off", "connecting", "connected"]);

/** The Discord bot's setup. The token is never sent back, only whether one is saved. */
export const DiscordStatus = Schema.Struct({
  configured: Schema.Boolean,
  /** Where the settings come from: saved in the app, or the server's environment variables. */
  source: Schema.Literals(["app", "environment", "none"]),
  connection: DiscordConnection,
  tokenSet: Schema.Boolean,
  allowed: Schema.Array(Schema.String),
  channel: Schema.String,
  guild: Schema.String,
});
export type DiscordStatus = typeof DiscordStatus.Type;

export const DiscordConfigInput = Schema.Struct({
  /** Left out to keep the saved token. */
  token: Schema.optional(Schema.String),
  allowed: Schema.Array(Schema.String),
  channel: Schema.String,
  guild: Schema.String,
});
export type DiscordConfigInput = typeof DiscordConfigInput.Type;

/** A shared `SKILL.md`. `project` is null for an org-wide skill. */
export const HubSkill = Schema.Struct({
  name: TrimmedNonEmptyString,
  content: Schema.String,
  project: Schema.NullOr(Schema.String),
});
export type HubSkill = typeof HubSkill.Type;

export const HubSkillsResult = Schema.Struct({
  configured: Schema.Boolean,
  skills: Schema.Array(HubSkill),
});
export type HubSkillsResult = typeof HubSkillsResult.Type;

export const HubSkillPublishInput = Schema.Struct({
  name: TrimmedNonEmptyString,
  content: TrimmedNonEmptyString,
  project: Schema.optional(TrimmedNonEmptyString),
});
export type HubSkillPublishInput = typeof HubSkillPublishInput.Type;

export class HubOfferError extends Schema.TaggedError<HubOfferError>()("HubOfferError", {
  reason: Schema.Literals([
    "not_configured",
    "unknown_offer",
    "hub_unreachable",
    "hub_refused",
    "invalid_config",
    "login_failed",
    "link_failed",
    "launch_failed",
  ]),
  /** The Hub's own explanation when it refused, e.g. the recipient's policy. */
  detail: Schema.optional(Schema.String),
}) {}
