import {
  environmentRenameLock,
  resolveEnvironmentNameEdit,
} from "@t3tools/client-runtime/environment-identity";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ENVIRONMENT_NAME_MAX_LENGTH } from "@t3tools/contracts/environment";
import type { ServerConfig } from "@t3tools/contracts/server";
import { useRef, useState } from "react";
import { T, useGT, useMessages } from "gt-react";

import { environmentCatalog } from "~/connection/catalog";
import { useAtomCommand } from "~/state/use-atom-command";
import { useUpdateEnvironmentSettings } from "~/hooks/useSettings";
import { useEnvironmentScope } from "~/state/session";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";

interface RenameEnvironmentTarget {
  readonly localAlias: string | null;
  readonly environmentId: EnvironmentId;
  /** The last name reported by this server. */
  readonly label: string;
  /** Null while this device is not connected to the environment. */
  readonly serverConfig: Pick<ServerConfig, "environment"> | null;
}

// The popup unmounts when closed, so each open starts from the current name.
function RenameEnvironmentForm({
  target,
  onSaveStart,
}: {
  readonly target: RenameEnvironmentTarget;
  readonly onSaveStart: () => () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, serverConfig } = target;
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const blocked = environmentRenameLock(
    { environment: serverConfig?.environment ?? null, canWriteSettings },
    m,
  );
  // Follows the live name until edited, so a rename from another device is not undone here.
  const [draft, setDraft] = useState<string | null>(null);
  const name = draft ?? target.label;
  const [aliasDraft, setAliasDraft] = useState<string | null>(null);
  const alias = aliasDraft ?? target.localAlias ?? "";
  const saveAlias = useAtomCommand(environmentCatalog.setLabel);
  const changedAlias = target.localAlias !== null && alias.trim() !== target.localAlias;
  const [saving, setSaving] = useState(false);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const trimmed = name.trim();
  const changedServerName =
    blocked === null && trimmed !== target.label && trimmed.length <= ENVIRONMENT_NAME_MAX_LENGTH;
  const canSave = !saving && (changedServerName || changedAlias);

  // An input method's text is provisional until its composition ends, so the limit waits for that.
  const textBeforeComposition = useRef<string | null>(null);
  const changeName = (next: string) => setDraft(next === target.label ? null : next);
  const acceptEdit = (input: HTMLInputElement, text: string) => {
    const proposedText = input.value;
    const afterCaret = proposedText.length - (input.selectionEnd ?? proposedText.length);
    const next = resolveEnvironmentNameEdit({ text, proposedText, afterCaret });
    if (next !== proposedText) {
      const caret = Math.max(0, next.length - afterCaret);
      // Written here because React moves the caret to the end when it corrects the value itself.
      input.value = next;
      input.setSelectionRange(caret, caret);
    }
    changeName(next);
  };

  const save = async () => {
    if (!canSave) return;
    const onDone = onSaveStart();
    setSaving(true);
    // An empty name gives the environment its machine's name. A failure shows its own toast.
    const saved =
      !changedServerName ||
      (await new Promise<boolean>((resolve) =>
        updateSettings(
          { environmentName: trimmed },
          { onSaved: () => resolve(true), onFailed: () => resolve(false) },
        ),
      ));
    const aliasSaved =
      saved &&
      (!changedAlias ||
        (await saveAlias({ environmentId, label: alias.trim() || null }))._tag === "Success");
    setSaving(false);
    if (aliasSaved) onDone();
  };

  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <DialogHeader>
        <DialogTitle>
          <T>Rename environment</T>
        </DialogTitle>
      </DialogHeader>
      <DialogPanel>
        <div className="grid gap-1.5">
          <Label htmlFor="environment-label">
            <T>Server name</T>
          </Label>
          <Input
            id="environment-label"
            value={name}
            onChange={(event) => {
              if (textBeforeComposition.current === null) acceptEdit(event.currentTarget, name);
              else changeName(event.currentTarget.value);
            }}
            onCompositionStart={(event) => {
              textBeforeComposition.current = event.currentTarget.value;
            }}
            onCompositionEnd={(event) => {
              const text = textBeforeComposition.current ?? name;
              textBeforeComposition.current = null;
              acceptEdit(event.currentTarget, text);
            }}
            placeholder={gt`Machine name`}
            disabled={saving || blocked !== null}
            autoFocus
          />
          {blocked !== null ? <p className="text-sm text-muted-foreground">{blocked}</p> : null}
        </div>
        {target.localAlias !== null && (
          <div className="mt-4 grid gap-1.5">
            <Label htmlFor="environment-local-alias">
              <T>Name on this device</T>
            </Label>
            <Input
              id="environment-local-alias"
              value={alias}
              onChange={(event) => setAliasDraft(event.target.value)}
              disabled={saving}
              placeholder={gt`Use the server name`}
            />
          </div>
        )}
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button type="button" variant="outline" />}>
          <T>Cancel</T>
        </DialogClose>
        <Button type="submit" disabled={!canSave}>
          {saving ? gt`Saving…` : gt`Save`}
        </Button>
      </DialogFooter>
    </form>
  );
}

/** Renames an environment on its server, and saves an optional name on this device. */
export function RenameEnvironmentDialog({
  open,
  onOpenChange,
  target,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly target: RenameEnvironmentTarget;
}) {
  const openingRef = useRef(0);
  const handleOpenChange = (nextOpen: boolean) => {
    openingRef.current += 1;
    onOpenChange(nextOpen);
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogPopup className="max-w-md">
        <RenameEnvironmentForm
          target={target}
          onSaveStart={() => {
            const opening = openingRef.current;
            return () => {
              if (openingRef.current === opening) handleOpenChange(false);
            };
          }}
        />
      </DialogPopup>
    </Dialog>
  );
}
