import { useAtomSet, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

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
