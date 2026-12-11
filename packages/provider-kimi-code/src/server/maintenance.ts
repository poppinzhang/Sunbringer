import {
  makePackageManagedProviderMaintenanceResolver,
  normalizeCommandPath,
} from "@t3tools/provider-core/server/maintenanceResolver";
import { KIMI_CODE_DRIVER_KIND } from "../settings.ts";

export const kimiCodeMaintenance = (
  nativeBinaries: ReadonlyArray<string>,
  platform: NodeJS.Platform,
) =>
  makePackageManagedProviderMaintenanceResolver({
    provider: KIMI_CODE_DRIVER_KIND,
    npmPackageName: "@moonshot-ai/kimi-code",
    nativeUpdate: {
      args: ["upgrade", "--yes"],
      requiresCommandPath: true,
      isCommandPath: (candidate) =>
        nativeBinaries.some((nativeBinary) =>
          platform === "win32"
            ? normalizeCommandPath(candidate) === normalizeCommandPath(nativeBinary)
            : candidate === nativeBinary,
        ),
    },
  });
