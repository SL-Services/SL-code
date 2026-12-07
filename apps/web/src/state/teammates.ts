import { useAtomSet, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";

import { useLocalStorage, writeLocalStorageValue } from "~/hooks/useLocalStorage";
import { hubOffersEnvironment } from "./hubOffers";
import { useEnvironmentQuery } from "./query";

export interface Teammate {
  readonly login: string;
  readonly name: string;
}

/** The Hub login a draft goes to instead of a machine here; null runs it here. */
export const draftTeammateAtom = Atom.family((_draftId: string) =>
  Atom.make<string | null>(null).pipe(Atom.keepAlive),
);
const noDraftAtom = Atom.make<string | null>(null);

/**
 * The teammates online on `environmentId`'s Hub, and the one the draft goes to. Asks the Hub
 * only for a draft, the only place a target can still change.
 */
export function useDraftTeammate(environmentId: EnvironmentId, draftId: string | null) {
  const members = useEnvironmentQuery(
    draftId === null ? null : hubOffersEnvironment.members({ environmentId, input: {} }),
  );
  const atom = draftId === null ? noDraftAtom : draftTeammateAtom(draftId);
  const login = useAtomValue(atom);
  const setTeammate = useAtomSet(atom);
  const teammates: ReadonlyArray<Teammate> = (members.data?.configured ? members.data.members : [])
    .filter((member) => member.online && !member.self)
    .map((member) => ({ login: member.login, name: member.name ?? member.login }));
  const teammate =
    login === null
      ? null
      : (teammates.find((candidate) => candidate.login === login) ?? { login, name: login });
  return { teammates, teammate, setTeammate };
}

const SentTask = Schema.Struct({
  via: Schema.String,
  environmentId: Schema.String,
  threadId: Schema.String,
  title: Schema.String,
  login: Schema.String,
});
export type SentTask = typeof SentTask.Type;
const SentTasks = Schema.Array(SentTask);
const SENT_KEY = "sl:sent-to-teammates";
const SENT_MAX = 20;
const NONE: ReadonlyArray<SentTask> = [];

/** Tasks sent to teammates from this browser, newest first: their threads live on the teammate's machine. */
export const useSentTasks = () => useLocalStorage(SENT_KEY, NONE, SentTasks);

export const rememberSentTask = (task: SentTask) =>
  writeLocalStorageValue(SENT_KEY, (tasks) => [task, ...tasks].slice(0, SENT_MAX), NONE, SentTasks);
