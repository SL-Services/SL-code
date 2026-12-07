import { createFileRoute } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { useSettingsScope } from "../components/settings/SettingsScopeContext";
import { SkillsSettingsPanel } from "../components/settings/SkillsSettingsPanel";

function SettingsSkillsRoute() {
  const { environment, scope } = useSettingsScope();
  const gt = useGT();
  if (!environment) {
    return (
      <p className="p-8 text-sm text-muted-foreground">
        {gt("Connect an environment to see its skills.")}
      </p>
    );
  }
  const project =
    scope.kind === "project" || scope.kind === "checkout"
      ? scope.members.find((member) => member.environmentId === environment.environmentId)
      : undefined;
  return (
    <SkillsSettingsPanel
      environmentId={environment.environmentId}
      cwd={project?.workspaceRoot ?? null}
    />
  );
}

export const Route = createFileRoute("/_chat/settings/skills")({
  component: SettingsSkillsRoute,
});
