import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { Trash2Icon } from "lucide-react";
import { useState } from "react";
import { usePersistEnvironmentProviderInstanceMutation } from "../../hooks/useSettings";
import { readThreadShells } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { toastManager } from "../ui/toast";

export function DeleteProviderButton({
  environmentId,
  instanceId,
  name,
  readOnly,
  explicitRegistration,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly name: string;
  readonly readOnly: boolean;
  readonly explicitRegistration: boolean;
}) {
  const gt = useGT();
  const getActivity = useAtomCommand(serverEnvironment.getProviderInstanceActivity, {
    reportFailure: false,
  });
  const persist = usePersistEnvironmentProviderInstanceMutation(environmentId);
  const [hasActiveTasks, setHasActiveTasks] = useState<boolean | null>(null);
  const [pending, setPending] = useState(false);

  const readActivity = async () => {
    if (!explicitRegistration) {
      return readThreadShells().some(
        (thread) =>
          thread.environmentId === environmentId &&
          thread.providerInstanceId === instanceId &&
          (threadRuntimeIsActive(thread.runtime) || thread.pendingBackgroundTasks.length > 0),
      );
    }
    const result = await getActivity({ environmentId, input: { instanceId } });
    if (result._tag === "Success") return result.value.hasActiveTasks;
    if (!isAtomCommandInterrupted(result))
      toastManager.add({ type: "error", title: gt("Could not check running tasks") });
    return null;
  };
  const open = async () => {
    setPending(true);
    setHasActiveTasks(await readActivity());
    setPending(false);
  };
  const remove = async () => {
    setPending(true);
    if (!hasActiveTasks) {
      const active = await readActivity();
      if (active !== false) {
        if (active === true) setHasActiveTasks(true);
        setPending(false);
        return;
      }
    }
    const result = await persist({ operation: "remove", instanceId });
    setPending(false);
    if (result._tag === "Success") setHasActiveTasks(null);
    else if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt("Could not delete provider instance"),
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    }
  };
  return (
    <>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost-destructive"
              disabled={readOnly || pending}
              aria-label={gt("Delete Provider")}
              onClick={() => void open()}
            >
              <Trash2Icon className="text-destructive" />
            </Button>
          }
        />
        <TooltipPopup side="top">{gt("Delete Provider")}</TooltipPopup>
      </Tooltip>
      <AlertDialog
        open={hasActiveTasks !== null}
        onOpenChange={(next) => {
          if (!next && !pending) setHasActiveTasks(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {gt("Delete {provider} from Sunbringer?", { provider: name })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {gt(
                "This removes the provider configuration from this server. Your installed agent and chat history are kept.",
              )}
              {hasActiveTasks && (
                <span role="alert" className="mt-2 block text-destructive">
                  {gt("This provider has running tasks. Deleting the provider will stop them.")}
                </span>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" disabled={pending} />}>
              {gt("Cancel")}
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={readOnly || pending}
              onClick={() => void remove()}
            >
              {gt("Delete Provider")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
