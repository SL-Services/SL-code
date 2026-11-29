import * as Schema from "effect/Schema";

import { IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** What the vault list shows. The value itself only travels through `vault.reveal`. */
export const VaultEntry = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: Schema.String,
  note: Schema.NullOr(Schema.String),
  /** The thread whose agent shared it, when it came from one. */
  threadId: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
});
export type VaultEntry = typeof VaultEntry.Type;

export const VaultListResult = Schema.Struct({ entries: Schema.Array(VaultEntry) });
export type VaultListResult = typeof VaultListResult.Type;

export const VaultEntryInput = Schema.Struct({ id: TrimmedNonEmptyString });
export type VaultEntryInput = typeof VaultEntryInput.Type;

export const VaultRevealResult = Schema.Struct({ value: Schema.String });
export type VaultRevealResult = typeof VaultRevealResult.Type;

export class VaultError extends Schema.TaggedError<VaultError>()("VaultError", {
  reason: Schema.Literals(["not_found", "store_failed", "source_unreadable", "source_too_large"]),
}) {}
