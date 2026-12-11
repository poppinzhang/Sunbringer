import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { GLM_ZCODE_DRIVER_KIND } from "../settings.ts";

export const glmZcodeMaintenance = (installPath?: string) =>
  makeManualOnlyProviderMaintenanceCapabilities({
    provider: GLM_ZCODE_DRIVER_KIND,
    packageName: null,
    ...(installPath ? { installPath } : {}),
    manualCommand: "Update ZCode Desktop using its built-in updater.",
  });
