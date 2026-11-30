import { type EnvironmentId } from "@t3tools/contracts";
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
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { ITEM_ROW_CLASSNAME } from "./itemRows";
import { SecretInput } from "./SecretInput";
import { SettingsSection } from "./settingsLayout";

/** The team's Hub on the tailnet: prefilled until a Hub is saved. */
const DEFAULT_HUB_URL = "http://drs-mbp-m1.clouded-nase.ts.net:8787";

/** `name=/path` lines to the map the Hub setup keeps, and back. */
function parseCheckouts(text: string): Record<string, string> {
  return Object.fromEntries(
    text
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const at = line.indexOf("=");
        return at < 0
          ? ([line, ""] as const)
          : ([line.slice(0, at).trim(), line.slice(at + 1).trim()] as const);
      }),
  );
}
const checkoutsText = (repos: Readonly<Record<string, string>>) =>
  Object.entries(repos)
    .map(([name, dir]) => `${name}=${dir}`)
    .join("\n");

/**
 * Connects this machine to the team's Hub, which turns on delegation, control, shared skills and
 * the Vault's team features. Saving applies at once: no restart, no environment variables.
 */
export function HubConnectionSettings({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const status = useEnvironmentQuery(
    hubOffersEnvironment.hub({ environmentId, input: {} }),
    useMessages(),
  );
  const canSet = useAtomValue(hubOffersEnvironment.setHub.permissionAtom(environmentId));
  const save = useAtomCommand(hubOffersEnvironment.setHub);
  const clear = useAtomCommand(hubOffersEnvironment.clearHub);
  const [url, setUrl] = useState<string | null>(null);
  const [org, setOrg] = useState<string | null>(null);
  const [project, setProject] = useState<string | null>(null);
  const [checkouts, setCheckouts] = useState<string | null>(null);
  const [control, setControl] = useState<string | null>(null);
  const [githubToken, setGithubToken] = useState("");
  const [linkOrganization, setLinkOrganization] = useState(false);
  const [busy, setBusy] = useState(false);
  if (status.data == null) return null;
  const current = status.data;

  const urlText = url ?? (current.url === "" ? DEFAULT_HUB_URL : current.url);
  const orgText = org ?? current.org;
  const projectText = project ?? current.project;
  const checkoutsValue = checkouts ?? checkoutsText(current.repos);
  const controlText = control ?? current.controlProjects.join(", ");
  const needsSignIn = githubToken.trim() === "" && !current.tokenSet;
  const ready =
    urlText.trim() !== "" &&
    orgText.trim() !== "" &&
    !needsSignIn &&
    (!linkOrganization || githubToken.trim() !== "");

  const run = async (action: () => Promise<{ readonly _tag: string }>, failure: string) => {
    setBusy(true);
    const result = (await action()) as Awaited<ReturnType<typeof save>>;
    setBusy(false);
    if (result._tag === "Success") {
      setGithubToken("");
      setLinkOrganization(false);
      setUrl(null);
      setOrg(null);
      setProject(null);
      setCheckouts(null);
      setControl(null);
    } else if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      const reason =
        typeof error === "object" && error !== null && "reason" in error ? error.reason : null;
      toastManager.add({
        type: "error",
        title: failure,
        description:
          typeof error === "object" &&
          error !== null &&
          "detail" in error &&
          typeof error.detail === "string"
            ? error.detail
            : reason === "invalid_config"
              ? gt(
                  "Check the address, the organization and the project names, and sign in with a GitHub token.",
                )
              : reason === "hub_unreachable"
                ? gt("The Hub could not be reached.")
                : reason === "login_failed"
                  ? gt("The Hub refused this GitHub token.")
                  : String(error),
      });
    }
  };

  return (
    <SettingsSection title={gt("Team Hub")}>
      <div className={`${ITEM_ROW_CLASSNAME} space-y-2`}>
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">
            {gt(
              "Connect to your team's Hub to delegate tasks, take over teammates' agents, share skills and answer requests.",
            )}
          </p>
          <Badge variant={current.configured ? "success" : "outline"}>
            {current.configured ? gt("Connected") : gt("Not set up")}
          </Badge>
        </div>
        {current.configured ? null : (
          <p className="text-xs text-muted-foreground">
            {gt(
              "To reach the team Hub, join the team's Tailscale network (VPN), then enter your GitHub organization and a GitHub token (scope read:org, for example from gh auth token) and press Save and connect.",
            )}
          </p>
        )}
        {current.source === "environment" ? (
          <p className="text-xs text-muted-foreground">
            {gt(
              "This setup comes from the server's environment variables. Saving here replaces it.",
            )}
          </p>
        ) : null}
        <Input
          size="sm"
          value={urlText}
          onChange={(event) => setUrl(event.target.value)}
          placeholder={gt("Hub address, for example https://hub.example.com")}
          aria-label={gt("Hub address")}
        />
        <Input
          size="sm"
          value={orgText}
          onChange={(event) => setOrg(event.target.value)}
          placeholder={gt("GitHub organization")}
          aria-label={gt("GitHub organization")}
        />
        <SecretInput
          size="sm"
          value={githubToken}
          configured={current.tokenSet}
          onChange={(event) => setGithubToken(event.target.value)}
          placeholder={gt("GitHub token, used once to sign in and never stored")}
          aria-label={gt("GitHub token")}
        />
        <label className="flex items-center gap-2 text-xs">
          <Checkbox
            checked={linkOrganization}
            onCheckedChange={(checked) => setLinkOrganization(checked === true)}
          />
          {gt(
            "Also link this organization to the Hub (first time only, GitHub organization admins)",
          )}
        </label>
        <Input
          size="sm"
          value={projectText}
          onChange={(event) => setProject(event.target.value)}
          placeholder={gt("Project whose skills you also get (optional)")}
          aria-label={gt("Project for skills")}
        />
        <Textarea
          value={checkoutsValue}
          onChange={(event) => setCheckouts(event.target.value)}
          placeholder={gt("Your checkouts, one per line: project=/path/to/checkout")}
          aria-label={gt("Local checkouts")}
          rows={3}
        />
        <Input
          size="sm"
          value={controlText}
          onChange={(event) => setControl(event.target.value)}
          placeholder={gt("Projects teammates may take over here (optional)")}
          aria-label={gt("Projects open to control")}
        />
        <div className="flex justify-end gap-2">
          {current.source === "app" ? (
            <Button
              size="xs"
              variant="outline"
              disabled={busy || !canSet}
              onClick={() =>
                void run(
                  () => clear({ environmentId, input: {} }),
                  gt("Could not disconnect the Hub"),
                )
              }
            >
              {gt("Disconnect")}
            </Button>
          ) : null}
          <Button
            size="xs"
            disabled={busy || !canSet || !ready}
            onClick={() =>
              void run(
                () =>
                  save({
                    environmentId,
                    input: {
                      url: urlText.trim(),
                      org: orgText.trim(),
                      project: projectText.trim(),
                      repos: parseCheckouts(checkoutsValue),
                      controlProjects: controlText
                        .split(",")
                        .map((name) => name.trim())
                        .filter(Boolean),
                      ...(githubToken.trim() === "" ? {} : { githubToken: githubToken.trim() }),
                      ...(linkOrganization ? { linkOrganization: true } : {}),
                    },
                  }),
                gt("Could not connect to the Hub"),
              )
            }
          >
            {gt("Save and connect")}
          </Button>
        </div>
      </div>
    </SettingsSection>
  );
}
