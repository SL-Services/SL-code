import { TEAM_PLUGIN, type ServerProviderSkill } from "@t3tools/contracts";

type SkillSource = Pick<ServerProviderSkill, "name" | "scope">;

export type SkillOrigin =
  | { readonly kind: "team" }
  | { readonly kind: "project" }
  | { readonly kind: "global" }
  | { readonly kind: "plugin"; readonly plugin: string }
  | { readonly kind: "built-in" };

const ORDER: ReadonlyArray<SkillOrigin["kind"]> = [
  "team",
  "project",
  "global",
  "plugin",
  "built-in",
];

/** Where a skill comes from. Agents name a plugin's skills `<plugin>:<skill>`. */
export function skillOrigin(skill: SkillSource): SkillOrigin {
  const colon = skill.name.indexOf(":");
  if (colon > 0) {
    const plugin = skill.name.slice(0, colon);
    return plugin === TEAM_PLUGIN ? { kind: "team" } : { kind: "plugin", plugin };
  }
  if (skill.scope === "project" || skill.scope === "repo") return { kind: "project" };
  if (skill.scope === "system") return { kind: "built-in" };
  return { kind: "global" };
}

export function sortSkills<S extends SkillSource>(skills: ReadonlyArray<S>): S[] {
  const rank = (skill: S) => ORDER.indexOf(skillOrigin(skill).kind);
  return skills.toSorted(
    (left, right) => rank(left) - rank(right) || left.name.localeCompare(right.name),
  );
}
