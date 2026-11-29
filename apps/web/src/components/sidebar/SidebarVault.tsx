import { useAtomValue } from "@effect/atom-react";
import { type EnvironmentId, type VaultEntry } from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useGT, useMessages } from "gt-react";
import { KeyRoundIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useLiveRefresh } from "~/hooks/useLiveRefresh";
import { useHubOfferHosts } from "~/state/hubOffers";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { vaultEnvironment } from "~/state/vault";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { toastManager } from "../ui/toast";

const REFRESH_MS = 5_000;
/** A revealed value hides itself, so it does not sit on screen behind the user. */
const REVEAL_MS = 30_000;

/** Opens the private Vault: values agents set aside for the user, outside every thread. */
export function SidebarVault() {
  const [host] = useHubOfferHosts();
  return host === undefined ? null : <VaultButton environmentId={host.environmentId} />;
}

function VaultButton({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        variant="ghost"
        size="xs"
        className="w-full justify-start"
        onClick={() => setOpen(true)}
      >
        <KeyRoundIcon className="me-2 size-3.5" aria-hidden />
        {gt("Vault")}
      </Button>
      {open ? <VaultDialog environmentId={environmentId} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function VaultDialog({
  environmentId,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const entries = useEnvironmentQuery(
    vaultEnvironment.list({ environmentId, input: {} }),
    useMessages(),
  );
  useLiveRefresh(
    () => {
      if (!entries.isPending) entries.refresh();
    },
    { key: `vault:${environmentId}`, intervalMs: REFRESH_MS, refreshOnShow: true },
  );
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{gt("Vault")}</DialogTitle>
          <DialogDescription>
            {gt(
              "Values your agents set aside for you. They never appear in a conversation or in an agent's context.",
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {entries.data?.entries.length === 0 ? (
            <p className="text-sm text-muted-foreground" role="status">
              {gt("Nothing here yet. When an agent sets a value aside for you, it appears here.")}
            </p>
          ) : (
            <ul className="divide-y divide-border/60">
              {(entries.data?.entries ?? []).map((entry) => (
                <VaultRow key={entry.id} environmentId={environmentId} entry={entry} />
              ))}
            </ul>
          )}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

function VaultRow({
  environmentId,
  entry,
}: {
  readonly environmentId: EnvironmentId;
  readonly entry: VaultEntry;
}) {
  const gt = useGT();
  const canReveal = useAtomValue(vaultEnvironment.reveal.permissionAtom(environmentId));
  const reveal = useAtomCommand(vaultEnvironment.reveal);
  const remove = useAtomCommand(vaultEnvironment.remove);
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const [value, setValue] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer that hides the revealed value after a while
  useEffect(() => {
    if (value === null) return;
    const timer = setTimeout(() => setValue(null), REVEAL_MS);
    return () => clearTimeout(timer);
  }, [value]);

  const fetchValue = async () => {
    setBusy(true);
    const result = await reveal({ environmentId, input: { id: entry.id } });
    setBusy(false);
    if (result._tag === "Success") return result.value.value;
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt("Could not open this entry"),
        description: String(squashAtomCommandFailure(result)),
      });
    }
    return null;
  };

  const onDelete = async () => {
    const confirmed = await (requestConfirmDialog(
      gt("Delete “{label}” from the Vault? This cannot be undone.", { label: entry.label }),
    ) ?? Promise.resolve(false));
    if (!confirmed) return;
    setBusy(true);
    await remove({ environmentId, input: { id: entry.id } });
    setBusy(false);
  };

  return (
    <li className="space-y-1.5 py-2.5 first:pt-0 last:pb-0">
      <div className="min-w-0">
        <h3 className="truncate text-sm font-medium text-foreground">{entry.label}</h3>
        {entry.note ? (
          <p className="whitespace-pre-wrap text-xs text-muted-foreground">{entry.note}</p>
        ) : null}
      </div>
      {value !== null ? (
        <code className="block break-all rounded-md bg-muted/40 p-2 text-xs select-all">
          {value}
        </code>
      ) : null}
      {canReveal ? (
        <div className="flex items-center gap-2">
          <Button
            size="xs"
            variant="outline"
            disabled={busy}
            onClick={async () => setValue(value === null ? await fetchValue() : null)}
          >
            {value === null ? gt("Reveal") : gt("Hide")}
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={busy}
            onClick={async () => {
              const text = value ?? (await fetchValue());
              if (text !== null) copyToClipboard(text, undefined);
            }}
          >
            {isCopied ? gt("Copied") : gt("Copy")}
          </Button>
          <Button size="xs" variant="outline" disabled={busy} onClick={() => void onDelete()}>
            {gt("Delete")}
          </Button>
        </div>
      ) : null}
    </li>
  );
}
