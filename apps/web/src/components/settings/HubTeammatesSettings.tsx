import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { type EnvironmentId } from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useGT, useMessages } from "gt-react";
import { useContext, useState } from "react";

import { hubOffersEnvironment } from "~/state/hubOffers";
import { peerLinkEnvironment } from "~/state/peerLinks";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { ITEM_ROW_CLASSNAME } from "./itemRows";
import { SettingsSection } from "./settingsLayout";

/** The Hub's own explanation (a teammate's policy, say) when it refused. */
function failureDetail(failure: unknown): string {
  if (typeof failure === "object" && failure !== null && "detail" in failure) {
    const { detail } = failure;
    if (typeof detail === "string" && detail !== "") return detail;
  }
  return String(failure);
}

/** Teammates on the Hub, each a click away from a supervised link. Hidden without a Hub org. */
export function HubTeammatesSettings({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const members = useEnvironmentQuery(
    hubOffersEnvironment.members({ environmentId, input: {} }),
    useMessages(),
  );
  const canLink = useAtomValue(hubOffersEnvironment.linkMember.permissionAtom(environmentId));
  const linkMember = useAtomCommand(hubOffersEnvironment.linkMember);
  const [busy, setBusy] = useState<string | null>(null);
  const [linked, setLinked] = useState<ReadonlySet<string>>(new Set());
  const teammates = (members.data?.members ?? []).filter((member) => !member.self);
  if (!members.data?.configured || teammates.length === 0) return null;

  const link = async (login: string, name: string) => {
    setBusy(login);
    const result = await linkMember({ environmentId, input: { login } });
    setBusy(null);
    if (result._tag === "Success") {
      setLinked((logins) => new Set(logins).add(login));
      registry.refresh(peerLinkEnvironment.list({ environmentId, input: {} }));
      registry.refresh(peerLinkEnvironment.names({ environmentId, input: {} }));
      toastManager.add({ type: "success", title: gt("Linked to {name}", { name }) });
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt("Could not link to {name}", { name }),
        description: failureDetail(squashAtomCommandFailure(result)),
      });
    }
  };

  return (
    <SettingsSection title={gt("Teammates")}>
      <p className={`${ITEM_ROW_CLASSNAME} text-xs text-muted-foreground`}>
        {gt(
          "Link a teammate's machine so your agents can hand it tasks. They approve each action.",
        )}
      </p>
      {teammates.map((member) => {
        const name = member.name ?? member.login;
        return (
          <div
            key={member.login}
            className={`${ITEM_ROW_CLASSNAME} flex items-center justify-between gap-3`}
          >
            <p className="min-w-0 truncate text-xs">
              <span className="font-medium">{name}</span>
              <span className="text-muted-foreground">
                {" · "}
                {member.online
                  ? gt("Online", { $context: "teammate presence" })
                  : gt("Offline", { $context: "teammate presence" })}
              </span>
            </p>
            <Button
              size="xs"
              variant="outline"
              disabled={!canLink || !member.online || busy !== null || linked.has(member.login)}
              onClick={() => void link(member.login, name)}
            >
              {linked.has(member.login)
                ? gt("Linked", { $context: "a teammate's machine, after linking" })
                : gt("Link", { $context: "verb, links to a teammate's machine" })}
            </Button>
          </div>
        );
      })}
    </SettingsSection>
  );
}
