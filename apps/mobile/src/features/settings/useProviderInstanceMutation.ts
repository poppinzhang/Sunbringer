import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ProviderInstanceId, ProviderInstanceMutation } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { m } from "../../i18n/messages";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { SettingsTarget } from "./settings-environment-filter";

export function useProviderInstanceMutation(environment: SettingsTarget) {
  const gt = useGT();
  const mutate = useAtomCommand(serverEnvironment.mutateProviderInstance, {
    reportFailure: false,
    reportDefect: false,
  });
  const pendingRef = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function save(input: Parameters<typeof mutate>[0]["input"]) {
    if (pendingRef.current) return false;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    const result = await mutate({
      environmentId: environment.environmentId,
      input,
    });
    pendingRef.current = false;
    setPending(false);
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : gt("Could not update provider settings."),
      );
    }
    return false;
  }
  function run(providerInstanceMutation: ProviderInstanceMutation) {
    return save({
      patch: {},
      providerInstanceMutation:
        providerInstanceMutation.operation === "upsert" &&
        environment.serverConfig.settings.explicitProviderRegistration
          ? { ...providerInstanceMutation, requireExisting: true }
          : providerInstanceMutation,
    });
  }
  function saveOrder(providerInstanceOrder: ReadonlyArray<ProviderInstanceId>) {
    return save({ patch: { providerInstanceOrder } });
  }
  return { run, saveOrder, pending, error, setError };
}
