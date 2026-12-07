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
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { ITEM_ROW_CLASSNAME } from "./itemRows";
import { SettingsSection } from "./settingsLayout";

type Grant = "deny" | "ask";
// Links are always supervised, so an older "auto" rule allows the same as "ask".
const asGrant = (value: unknown): Grant => (value === "ask" || value === "auto" ? "ask" : "deny");
const EVERYONE = "";

/**
 * Which teammates may send tasks to this machine. A task runs supervised: their agent asks here
 * before commands and file changes. Hidden when this environment has no Hub org.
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
  const [delegation, setDelegation] = useState<Grant>("deny");
  const [busy, setBusy] = useState(false);
  if (!policies.data?.configured) return null;

  const grantItems = [
    { value: "deny", label: gt("Never") },
    { value: "ask", label: gt("Yes, supervised") },
  ];
  const grantLabel = (grant: unknown) =>
    grantItems.find((item) => item.value === asGrant(grant))?.label ?? "";
  const peerItems = [
    { value: EVERYONE, label: gt("Everyone else") },
    ...(members.data?.members ?? []).map((member) => ({
      value: member.login,
      label: member.name ?? member.login,
    })),
  ];
  const load = (policy: HubPolicy) => {
    setPeer(policy.peer ?? EVERYONE);
    setDelegation(asGrant(policy.delegation));
  };

  const save = async () => {
    setBusy(true);
    const result = await setPolicy({
      environmentId,
      input: { ...(peer === EVERYONE ? {} : { peer }), delegation },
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
              {gt("Tasks: {delegation}", { delegation: grantLabel(policy.delegation) })}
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
        <div className="flex items-center justify-between gap-3 text-xs">
          <span>{gt("They may send tasks to this machine")}</span>
          <Select
            items={grantItems}
            value={delegation}
            onValueChange={(next) => setDelegation(asGrant(next))}
          >
            <SelectTrigger
              size="xs"
              className="w-44"
              aria-label={gt("They may send tasks to this machine")}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              {grantItems.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
        <p className="text-xs text-muted-foreground">
          {gt(
            "Their agent works in a new worktree here and asks you before commands and file changes.",
          )}
        </p>
        <div className="flex justify-end">
          <Button size="xs" disabled={busy || !canSet} onClick={() => void save()}>
            {gt("Save rule")}
          </Button>
        </div>
      </div>
    </SettingsSection>
  );
}
