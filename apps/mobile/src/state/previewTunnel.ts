import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { createPreviewTunnelUrlReader } from "@t3tools/client-runtime/state/previewTunnel";

import { presentationTunnelUrl } from "../connection/tailnet-presentation";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "./atom-registry";
import { environmentSession } from "./session";

const readTunnelUrl = createPreviewTunnelUrlReader({
  runtime: connectionAtomRuntime,
  registry: appAtomRegistry,
  preparedConnectionAtom: environmentSession.preparedConnectionValueAtom,
});

export async function readPreviewTunnelUrl(environmentId: EnvironmentId) {
  return presentationTunnelUrl(await readTunnelUrl(environmentId));
}
