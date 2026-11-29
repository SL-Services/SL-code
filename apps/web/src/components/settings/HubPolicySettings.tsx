import { type EnvironmentId, type HubPolicy } from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { hubOffersEnvironment } from "~/state/hubOffers";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { ITEM_ROW_CLASSNAME } from "./itemRows";
import { SettingsSection } from "./settingsLayout";

type Grant = "deny" | "ask" | "auto";
const asGrant = (value: unknown): Grant => (value === "ask" || value === "auto" ? value : "deny");
const EVERYONE = "";

/**
 * What teammates may do with this machine's agent: ask questions, delegate isolated tasks, or take
 * the agent over inside projects named here. Hidden when this environment has no Hub org.
 */
export function HubPolicySettings({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const messages = useMessages();
  const policies = useEnvironmentQuery(
    hubOffersEnvironment.policies({ environmentId, input: {} }),
    messages,
  );
  const members = useEnvironmentQuery(
    hubOffersEnvironment.members({ environmentId, input: {} }),
    messages,
  );
  const canSet = useAtomValue(hubOffersEnvironment.setPolicy.permissionAtom(environmentId));
  const setPolicy = useAtomCommand(hubOffersEnvironment.setPolicy);
  const [peer, setPeer] = useState(EVERYONE);
  const [qa, setQa] = useState(false);
  const [delegation, setDelegation] = useState<Grant>("deny");
  const [control, setControl] = useState<Grant>("deny");
  const [projects, setProjects] = useState("");
  const [busy, setBusy] = useState(false);
  if (!policies.data?.configured) return null;

  const grantItems = [
    { value: "deny", label: gt("Never") },
    { value: "ask", label: gt("Ask me each time") },
    { value: "auto", label: gt("Automatically") },
  ];
  const peerItems = [
    { value: EVERYONE, label: gt("Everyone else") },
    ...(members.data?.members ?? []).map((member) => ({
      value: member.login,
      label: member.name ?? member.login,
    })),
  ];
  const projectList = projects
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  const load = (policy: HubPolicy) => {
    setPeer(policy.peer ?? EVERYONE);
    setQa(policy.qa);
    setDelegation(policy.delegation);
    setControl(policy.control);
    setProjects(policy.controlProjects.join(", "));
  };

  const save = async () => {
    setBusy(true);
    const result = await setPolicy({
      environmentId,
      input: {
        ...(peer === EVERYONE ? {} : { peer }),
        qa,
        delegation,
        control,
        controlProjects: projectList,
      },
    });
    setBusy(false);
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt("Could not save the rule"),
        description:
          typeof failure === "object" && failure !== null && "detail" in failure
            ? String(failure.detail)
            : String(failure),
      });
    }
  };

  return (
    <SettingsSection title={gt("Teammate access")}>
      {policies.data.policies.map((policy) => (
        <div key={policy.peer ?? EVERYONE} className={ITEM_ROW_CLASSNAME}>
          <div className="flex items-center justify-between gap-3">
            <p className="min-w-0 text-xs text-muted-foreground">
              <span className="font-medium text-foreground">
                {policy.peer ?? gt("Everyone else")}
              </span>
              {" · "}
              {gt("Tasks: {delegation} · Control: {control}", {
                delegation:
                  grantItems.find((item) => item.value === policy.delegation)?.label ?? "",
                control: grantItems.find((item) => item.value === policy.control)?.label ?? "",
              })}
              {policy.controlProjects.length > 0 ? ` · ${policy.controlProjects.join(", ")}` : ""}
            </p>
            <Button size="xs" variant="outline" onClick={() => load(policy)}>
              {gt("Edit")}
            </Button>
          </div>
        </div>
      ))}
      <div className={`${ITEM_ROW_CLASSNAME} space-y-2`}>
        <Select
          items={peerItems}
          value={peer}
          onValueChange={(value) => setPeer(value ?? EVERYONE)}
        >
          <SelectTrigger size="xs" className="w-full" aria-label={gt("Teammate")}>
            <SelectValue />
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            {peerItems.map(({ value, label }) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <label className="flex items-center gap-2 text-xs">
          <Checkbox checked={qa} onCheckedChange={(checked) => setQa(checked === true)} />
          {gt("They may ask my agent questions")}
        </label>
        <GrantSelect
          label={gt("They may delegate tasks")}
          value={delegation}
          items={grantItems}
          onChange={setDelegation}
        />
        <GrantSelect
          label={gt("They may take over my agent")}
          value={control}
          items={grantItems}
          onChange={setControl}
        />
        {control !== "deny" ? (
          <>
            <Input
              size="sm"
              value={projects}
              onChange={(event) => setProjects(event.target.value)}
              placeholder={gt("Projects they may work in, comma separated")}
              aria-label={gt("Projects they may work in")}
            />
            <p className="text-xs text-muted-foreground">
              {gt(
                "Their agent works in your own checkout of these projects and keeps going while your screen is locked. Each project must also be listed in SL_HUB_CONTROL_PROJECTS on this machine.",
              )}
            </p>
          </>
        ) : null}
        <div className="flex justify-end">
          <Button
            size="xs"
            disabled={busy || !canSet || (control !== "deny" && projectList.length === 0)}
            onClick={() => void save()}
          >
            {gt("Save rule")}
          </Button>
        </div>
      </div>
    </SettingsSection>
  );
}

function GrantSelect({
  label,
  value,
  items,
  onChange,
}: {
  readonly label: string;
  readonly value: Grant;
  readonly items: ReadonlyArray<{ value: string; label: string }>;
  readonly onChange: (value: Grant) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-3 text-xs">
      <span>{label}</span>
      <Select items={items} value={value} onValueChange={(next) => onChange(asGrant(next))}>
        <SelectTrigger size="xs" className="w-44" aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectPopup alignItemWithTrigger={false}>
          {items.map((item) => (
            <SelectItem key={item.value} value={item.value}>
              {item.label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}
