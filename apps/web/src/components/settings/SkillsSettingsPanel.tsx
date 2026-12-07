import { useAtomValue } from "@effect/atom-react";
import { resolveProviderSkillsForCwd } from "@t3tools/client-runtime/providerSkills";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProviderInstanceId, ServerProviderSkill } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { readLocalApi } from "../../localApi";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { hubOffersEnvironment } from "../../state/hubOffers";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useProviderWorkspaceSnapshotRefresh } from "../chat/useProviderWorkspaceSnapshotRefresh";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { type SkillOrigin, skillOrigin, sortSkills } from "./skillsSettings.logic";

/** Every skill the environment's agents load, with the scope it comes from and its file. */
export function SkillsSettingsPanel(props: {
  readonly environmentId: EnvironmentId;
  /** The project's root: agents find skills from there. */
  readonly cwd: string | null;
}) {
  const gt = useGT();
  const { environmentId, cwd } = props;
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const hub = useEnvironmentQuery(
    hubOffersEnvironment.members({ environmentId, input: {} }),
    useMessages(),
  );
  const canShare =
    useAtomValue(hubOffersEnvironment.shareSkill.permissionAtom(environmentId)) &&
    hub.data?.configured === true;
  const entries = deriveProviderInstanceEntries(providers ?? []).filter(
    (entry) => entry.enabled && entry.installed,
  );
  if (cwd === null) {
    return (
      <SettingsPageContainer>
        {/* Agents look for skills from a project's folder, so there is no list without one. */}
        <p className="px-4 text-sm text-muted-foreground">
          <T>Choose a project above to see the skills its agents load.</T>
        </p>
      </SettingsPageContainer>
    );
  }
  const sections = entries
    .map((entry) => ({
      entry,
      skills: sortSkills(resolveProviderSkillsForCwd(entry.snapshot, cwd)),
    }))
    .filter((section) => section.skills.length > 0);
  return (
    <SettingsPageContainer>
      {entries.map((entry) => (
        <WorkspaceSnapshotRefresh
          key={entry.instanceId}
          environmentId={environmentId}
          cwd={cwd}
          instanceId={entry.instanceId}
        />
      ))}
      {sections.length === 0 ? (
        <p className="px-4 text-sm text-muted-foreground">
          <T>No skills found for this project.</T>
        </p>
      ) : null}
      {sections.map(({ entry, skills }) => (
        <SettingsSection key={entry.instanceId} title={entry.displayName}>
          {skills.map((skill) => (
            <SettingsRow
              key={skill.path}
              title={
                <span className="flex min-w-0 items-center gap-2">
                  <span className="truncate">{skill.name}</span>
                  <OriginBadge origin={skillOrigin(skill)} />
                  {skill.enabled ? null : (
                    <Badge variant="outline" size="sm">
                      {gt("Off")}
                    </Badge>
                  )}
                </span>
              }
              description={
                <>
                  {skill.shortDescription ?? skill.description}
                  <span className="block break-all font-mono text-xs">{skill.path}</span>
                </>
              }
              control={
                canShare && ["project", "global"].includes(skillOrigin(skill).kind) ? (
                  <ShareButton environmentId={environmentId} skill={skill} />
                ) : undefined
              }
            />
          ))}
        </SettingsSection>
      ))}
    </SettingsPageContainer>
  );
}

/** Keeps the provider's skills for the project fresh while the page is open. */
function WorkspaceSnapshotRefresh(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly instanceId: ProviderInstanceId;
}) {
  useProviderWorkspaceSnapshotRefresh({
    environmentId: props.environmentId,
    gitCwd: props.cwd,
    instanceId: props.instanceId,
  });
  return null;
}

/** Opens a pull request that adds the skill to the team plugin, so teammates get it once merged. */
function ShareButton(props: {
  readonly environmentId: EnvironmentId;
  readonly skill: ServerProviderSkill;
}) {
  const gt = useGT();
  const shareSkill = useAtomCommand(hubOffersEnvironment.shareSkill);
  const [busy, setBusy] = useState(false);
  const share = async () => {
    setBusy(true);
    const result = await shareSkill({
      environmentId: props.environmentId,
      input: { path: props.skill.path },
    });
    setBusy(false);
    if (result._tag === "Success") {
      const { url } = result.value;
      toastManager.add({
        type: "success",
        title: gt("Pull request opened for {name}", { name: props.skill.name }),
        description: gt("Teammates get the skill once it is merged."),
        // Browsers block a new tab once the click that started the share is old.
        actionProps: {
          children: gt("Open pull request"),
          onClick: () => void readLocalApi()?.shell.openExternal(url),
        },
      });
    } else if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt("Could not share {name}", { name: props.skill.name }),
        description:
          typeof failure === "object" && failure !== null && "detail" in failure
            ? String(failure.detail)
            : String(failure),
      });
    }
  };
  return (
    <Button size="xs" variant="outline" disabled={busy} onClick={() => void share()}>
      {gt("Share with team")}
    </Button>
  );
}

function OriginBadge({ origin }: { readonly origin: SkillOrigin }) {
  const gt = useGT();
  const label =
    origin.kind === "team"
      ? gt("Team")
      : origin.kind === "project"
        ? gt("Project")
        : origin.kind === "global"
          ? gt("Global")
          : origin.kind === "built-in"
            ? gt("Built-in")
            : origin.plugin;
  return (
    <Badge variant={origin.kind === "team" ? "default" : "outline"} size="sm">
      {label}
    </Badge>
  );
}
