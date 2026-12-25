import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

export function useMissingProviderInstall(
  environmentId: EnvironmentId,
  provider: ServerProvider | undefined,
  editable: boolean,
  name: string,
) {
  const gt = useGT();
  const m = useMessages();
  const canInstall = useAtomValue(
    serverEnvironment.startProviderInstall.permissionAtom(environmentId),
  );
  const target =
    editable && canInstall && provider?.enabled && !provider.installed && provider.setup?.canInstall
      ? { environmentId, input: { instanceId: provider.instanceId } }
      : null;
  const installation = useEnvironmentQuery(
    target ? serverEnvironment.providerInstallState(target) : null,
    m,
  );
  const start = useAtomCommand(serverEnvironment.startProviderInstall, { reportFailure: false });
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  if (!target) return null;

  const phase = installation.data?.phase;
  const busy =
    starting || phase === "downloading" || phase === "extracting" || phase === "verifying";
  const label = busy ? gt`Installing ${{ name }}` : gt`Install ${{ name }}`;
  const status = busy
    ? phase === "verifying"
      ? gt`Checking the downloaded runtime.`
      : label
    : (startError ??
      (phase === "failed"
        ? (installation.data?.message ?? gt`Provider setup failed.`)
        : installation.error));

  async function onInstall() {
    if (busy || !target) return;
    setStarting(true);
    setStartError(null);
    const result = await start(target);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      setStartError(
        error instanceof Error
          ? (errorDisplayMessage(error, m) ?? error.message)
          : gt`Provider setup failed.`,
      );
    }
    setStarting(false);
  }

  return { busy, label, status, onInstall };
}
