import { type EnvironmentId } from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useLiveRefresh } from "~/hooks/useLiveRefresh";
import { hubOffersEnvironment } from "~/state/hubOffers";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";
import { ITEM_ROW_CLASSNAME } from "./itemRows";
import { SecretInput } from "./SecretInput";
import { SettingsSection } from "./settingsLayout";

const STATUS_REFRESH_MS = 3_000;

/**
 * Connects a Discord bot so this machine's team features can be driven from Discord: slash commands
 * to delegate, take over an agent or stop work, and Accept or Refuse buttons for requests.
 */
export function DiscordSettings({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const status = useEnvironmentQuery(
    hubOffersEnvironment.discord({ environmentId, input: {} }),
    useMessages(),
  );
  useLiveRefresh(
    () => {
      if (!status.isPending) status.refresh();
    },
    { key: `discord:${environmentId}`, intervalMs: STATUS_REFRESH_MS, refreshOnShow: true },
  );
  const canSet = useAtomValue(hubOffersEnvironment.setDiscord.permissionAtom(environmentId));
  const save = useAtomCommand(hubOffersEnvironment.setDiscord);
  const clear = useAtomCommand(hubOffersEnvironment.clearDiscord);
  // Drafts start empty: a saved value shows as the field's placeholder until it is replaced.
  const [token, setToken] = useState("");
  const [allowed, setAllowed] = useState<string | null>(null);
  const [channel, setChannel] = useState<string | null>(null);
  const [guild, setGuild] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (status.data == null) return null;
  const current = status.data;

  const allowedText = allowed ?? current.allowed.join(", ");
  const channelText = channel ?? current.channel;
  const guildText = guild ?? current.guild;
  const ready = (token.trim() !== "" || current.tokenSet) && allowedText.trim() !== "";
  const fromEnvironment = current.source === "environment";

  const run = async (action: () => Promise<{ readonly _tag: string }>, failure: string) => {
    setBusy(true);
    const result = (await action()) as Awaited<ReturnType<typeof save>>;
    setBusy(false);
    if (result._tag === "Success") {
      setToken("");
      setAllowed(null);
      setChannel(null);
      setGuild(null);
    } else if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: failure,
        description:
          typeof error === "object" &&
          error !== null &&
          "reason" in error &&
          error.reason === "invalid_config"
            ? gt("Check the token and that every id is a number.")
            : String(error),
      });
    }
  };

  const connectionLabel =
    current.connection === "connected"
      ? gt("Connected")
      : current.connection === "connecting"
        ? gt("Connecting")
        : gt("Not connected");

  return (
    <SettingsSection title={gt("Discord")}>
      <div className={`${ITEM_ROW_CLASSNAME} space-y-2`}>
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">
            {gt(
              "Drive your agents from Discord: slash commands send tasks and take over teammates' agents, and requests arrive with Accept and Refuse buttons.",
            )}
          </p>
          <Badge variant={current.connection === "connected" ? "success" : "outline"}>
            {connectionLabel}
          </Badge>
        </div>
        {fromEnvironment ? (
          <p className="text-xs text-muted-foreground">
            {gt(
              "This setup comes from the server's environment variables. Saving here replaces it.",
            )}
          </p>
        ) : null}
        <SecretInput
          size="sm"
          value={token}
          configured={current.tokenSet}
          onChange={(event) => setToken(event.target.value)}
          placeholder={gt("Bot token")}
          aria-label={gt("Bot token")}
        />
        <Input
          size="sm"
          value={allowedText}
          onChange={(event) => setAllowed(event.target.value)}
          placeholder={gt("Your Discord user id (several: comma separated)")}
          aria-label={gt("Allowed Discord user ids")}
        />
        <Input
          size="sm"
          value={channelText}
          onChange={(event) => setChannel(event.target.value)}
          placeholder={gt("Channel id for updates (empty: direct message)")}
          aria-label={gt("Discord channel id")}
        />
        <Input
          size="sm"
          value={guildText}
          onChange={(event) => setGuild(event.target.value)}
          placeholder={gt("Server id (optional, makes commands appear at once)")}
          aria-label={gt("Discord server id")}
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
                  gt("Could not disconnect Discord"),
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
                      ...(token.trim() === "" ? {} : { token: token.trim() }),
                      allowed: allowedText
                        .split(",")
                        .map((id) => id.trim())
                        .filter(Boolean),
                      channel: channelText.trim(),
                      guild: guildText.trim(),
                    },
                  }),
                gt("Could not save the Discord setup"),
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
